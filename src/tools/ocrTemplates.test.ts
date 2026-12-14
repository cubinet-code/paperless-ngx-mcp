import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { z, type ZodRawShape } from "zod";
import { registerOcrTemplateTools } from "./ocrTemplates";
import { createMockApi, createMockServer, getTextContent } from "./test-helpers";

interface Call {
  path: string;
  method: string;
  body?: Record<string, unknown>;
}

const page = (results: unknown[]) => ({ count: results.length, next: null, previous: null, results });
const doneTask = { task_id: "t-1", status: "success" };

function setup(responses: Record<string, unknown>, raw?: { data: Uint8Array; contentType: string }) {
  const calls: Call[] = [];
  const rawPaths: string[] = [];
  const api = createMockApi({
    request: async (path: string, init: { method?: string; body?: string } = {}) => {
      const method = init.method ?? "GET";
      calls.push({ path, method, body: init.body ? JSON.parse(init.body) : undefined });
      const key = `${method} ${path.split("?")[0]}`;
      if (!(key in responses)) throw new Error(`unexpected ${key}`);
      return responses[key];
    },
    getDocuments: async (query: string) => {
      calls.push({ path: `/documents/${query}`, method: "GET" });
      return responses["GET /documents/"];
    },
    requestRaw: async (path: string) => {
      rawPaths.push(path);
      return { data: raw!.data, headers: { "content-type": raw!.contentType } };
    },
  });
  const { server, tools } = createMockServer();
  registerOcrTemplateTools(server, api);
  const call = (name: string, args: Record<string, unknown>) => {
    const tool = tools.get(name)!;
    const parsed = z.object(tool.schema as ZodRawShape).parse(args);
    return tool.callback(parsed);
  };
  return { calls, rawPaths, tools, call };
}

/** A PNG header (signature + IHDR) for an image of the given size; enough for the size to be read. */
function pngHeader(width: number, height: number): Uint8Array {
  const bytes = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
  bytes.writeUInt32BE(13, 8);
  bytes.write("IHDR", 12, "ascii");
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

describe("OCR template CRUD", () => {
  test("list_ocr_templates passes paging and ordering", async () => {
    const { calls, call } = setup({ "GET /ocr_templates/": page([{ id: 1, name: "Invoice" }]) });
    const result = await call("list_ocr_templates", { page: 2, ordering: "-name" });
    assert.equal(calls[0].path, "/ocr_templates/?page=2&ordering=-name");
    assert.deepEqual((getTextContent(result) as { results: unknown[] }).results, [{ id: 1, name: "Invoice" }]);
  });

  test("create_ocr_template sends the template with its zones", async () => {
    const { calls, call } = setup({ "POST /ocr_templates/": { id: 4 } });
    await call("create_ocr_template", {
      name: "Invoice",
      source_width: 1275,
      source_height: 1650,
      zones: [{ name: "Total", x: 900, y: 1400, width: 300, height: 60, target: "custom_field", custom_field: 2, transform: "numeric" }],
      combine_formats: { "2": "{Total}" },
    });
    assert.equal(calls[0].method, "POST");
    assert.deepEqual(calls[0].body, {
      name: "Invoice",
      source_width: 1275,
      source_height: 1650,
      zones: [{ name: "Total", x: 900, y: 1400, width: 300, height: 60, target: "custom_field", custom_field: 2, transform: "numeric" }],
      combine_formats: { "2": "{Total}" },
    });
  });

  test("update_ocr_template PATCHes only the given fields", async () => {
    const { calls, call } = setup({ "PATCH /ocr_templates/4/": { id: 4 } });
    await call("update_ocr_template", { id: 4, enabled: false });
    assert.deepEqual(calls[0], { path: "/ocr_templates/4/", method: "PATCH", body: { enabled: false } });
  });

  test("delete_ocr_template needs confirm", async () => {
    const { calls, call } = setup({ "DELETE /ocr_templates/4/": undefined });
    await assert.rejects(() => call("delete_ocr_template", { id: 4, confirm: false }), /confirm/i);
    assert.equal(calls.length, 0);
    await call("delete_ocr_template", { id: 4, confirm: true });
    assert.equal(calls[0].method, "DELETE");
  });

  test("update_ocr_template says that zones replace the whole list", async () => {
    const { tools } = setup({});
    assert.match(tools.get("update_ocr_template")!.description, /zones.*replaces/i);
  });
});

describe("test_ocr_template_zone", () => {
  test("posts the document and the zone, with the version as a query parameter", async () => {
    const { calls, call } = setup({
      "POST /ocr_templates/test-zone/": { raw_text: "12,50", value: "12.50", regex: null, regex_match: null },
    });
    const result = await call("test_ocr_template_zone", {
      document: 9,
      version: 11,
      zone: { x: 10, y: 20, width: 100, height: 40, zone_source_width: 1275, zone_source_height: 1650, transform: "numeric" },
    });
    assert.equal(calls[0].path, "/ocr_templates/test-zone/?version=11");
    assert.deepEqual(calls[0].body, {
      document: 9,
      zone: { x: 10, y: 20, width: 100, height: 40, zone_source_width: 1275, zone_source_height: 1650, transform: "numeric" },
    });
    assert.equal((getTextContent(result) as { value: string }).value, "12.50");
  });

  test("the zone must say which image size its coordinates refer to", () => {
    const { tools } = setup({});
    const schema = z.object(tools.get("test_ocr_template_zone")!.schema as ZodRawShape);
    assert.throws(() => schema.parse({ document: 9, zone: { x: 0, y: 0, width: 10, height: 10 } }), /zone_source_width/);
  });

  test("its description says the document is not changed and the text is data", async () => {
    const { tools } = setup({});
    const description = tools.get("test_ocr_template_zone")!.description;
    assert.match(description, /not change/i);
    assert.match(description, /untrusted/i);
  });
});

describe("get_document_page_image", () => {
  test("returns the page as an image with its pixel size", async () => {
    const { rawPaths, call } = setup({}, { data: pngHeader(1275, 1650), contentType: "image/png" });
    const result = await call("get_document_page_image", { id: 9, page: 2, version: 11 });
    assert.equal(rawPaths[0], "/ocr_templates/document-page-image/9/2/?version=11");
    const image = result.content.find((c) => c.type === "image") as { data: string; mimeType: string };
    assert.equal(image.mimeType, "image/png");
    assert.deepEqual(getTextContent(result), { document: 9, page: 2, width: 1275, height: 1650 });
  });

  test("leaves the size out for an image it can't read it from", async () => {
    const { call } = setup({}, { data: new Uint8Array([0xff, 0xd8, 0xff]), contentType: "image/jpeg" });
    const result = await call("get_document_page_image", { id: 9, page: 1 });
    const image = result.content.find((c) => c.type === "image") as { mimeType: string };
    assert.equal(image.mimeType, "image/jpeg");
    assert.deepEqual(getTextContent(result), { document: 9, page: 1 });
  });

  test("pages start at 1", () => {
    const { tools } = setup({});
    assert.throws(() => z.object(tools.get("get_document_page_image")!.schema as ZodRawShape).parse({ id: 9, page: 0 }));
  });
});

describe("run_zone_ocr", () => {
  test("one document runs through its own endpoint and waits for the task", async () => {
    const { calls, call } = setup({
      "POST /documents/9/run-zone-ocr/": { result: "OK", task_id: "t-1" },
      "GET /tasks/": page([doneTask]),
    });
    const result = await call("run_zone_ocr", { documents: [9], template: 4, version: 11 });
    assert.equal(calls[0].path, "/documents/9/run-zone-ocr/?version=11");
    assert.deepEqual(calls[0].body, { template: 4 });
    assert.deepEqual(getTextContent(result), { result: "OK", task_id: "t-1", status: "success" });
  });

  test("a document no template matches is reported as skipped", async () => {
    const { call } = setup({ "POST /documents/9/run-zone-ocr/": { result: "skipped", reason: "no_template" } });
    const result = await call("run_zone_ocr", { documents: [9] });
    const outcome = getTextContent(result) as { result: string; reason: string; note: string };
    assert.equal(outcome.result, "skipped");
    assert.equal(outcome.reason, "no_template");
    assert.match(outcome.note, /no enabled OCR template matches/i);
  });

  test("several documents run through the bulk endpoint", async () => {
    const { calls, call } = setup({
      "POST /documents/run_zone_ocr/": { result: "OK", task_id: "t-1" },
      "GET /tasks/": page([doneTask]),
    });
    await call("run_zone_ocr", { documents: [9, 10] });
    assert.deepEqual(calls[0], { path: "/documents/run_zone_ocr/", method: "POST", body: { documents: [9, 10] } });
  });

  test("all + filters sends string filters after counting the match", async () => {
    const { calls, call } = setup({
      "GET /documents/": { count: 3, next: null, previous: null, results: [{ id: 1 }] },
      "POST /documents/run_zone_ocr/": { result: "OK", task_id: "t-1" },
      "GET /tasks/": page([doneTask]),
    });
    const result = await call("run_zone_ocr", { all: true, filters: { document_type__id: 5 }, excluded_documents: [2], template: 4 });
    assert.deepEqual(calls[1].body, {
      documents: [],
      all: true,
      filters: { document_type__id: "5" },
      excluded_documents: [2],
      template: 4,
    });
    assert.equal((getTextContent(result) as { matched_documents: number }).matched_documents, 3);
  });

  test("all + filters with no match changes nothing", async () => {
    const { calls, call } = setup({ "GET /documents/": { count: 0, next: null, previous: null, results: [] } });
    const result = await call("run_zone_ocr", { all: true, filters: { document_type__id: 5 } });
    assert.equal(calls.length, 1);
    assert.equal((getTextContent(result) as { matched_documents: number }).matched_documents, 0);
  });

  test("an unknown filter key is refused, as in edit_documents_bulk", async () => {
    const { calls, call } = setup({});
    await assert.rejects(() => call("run_zone_ocr", { all: true, filters: { doctype: 5 } }), /Unsupported filter key/);
    await assert.rejects(() => call("run_zone_ocr", {}), /Pass `documents`/);
    assert.equal(calls.length, 0);
  });

  test("version needs exactly one document", async () => {
    const { calls, call } = setup({});
    await assert.rejects(() => call("run_zone_ocr", { documents: [9, 10], version: 11 }), /one document/);
    assert.equal(calls.length, 0);
  });
});

describe("get_release_notes", () => {
  test("passes since and until", async () => {
    const { calls, call } = setup({ "GET /release_notes/": { version: "3.6.0", releases: [], stars: null } });
    await call("get_release_notes", { since: "3.5.0", until: "3.6.0" });
    assert.equal(calls[0].path, "/release_notes/?since=3.5.0&until=3.6.0");
  });
});
