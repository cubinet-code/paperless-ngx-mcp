import { before, after, test, describe } from "node:test";
import assert from "node:assert/strict";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { createHarness, type E2EHarness } from "./harness";
import { seed } from "./setup/seed";
import { buildMinimalPdf, uploadDocument } from "./setup/document";

// buildMinimalPdf writes its text in 24 pt at (72 pt, 720 pt) on a 612 × 792 pt
// page. The page image is rendered at 150 dpi (1275 × 1650 px), which puts the
// text's baseline 150 px from the top, starting 150 px from the left.
const PAGE = { width: 1275, height: 1650 };
const TEXT_ZONE = { x: 100, y: 90, width: 1100, height: 90 };

interface Template {
  id: number;
  name: string;
  enabled: boolean;
  zones: Array<{ name: string; target: string }>;
}

interface Outcome {
  result: string;
  status?: string;
  reason?: string;
  note?: string;
  matched_documents?: number;
}

describe("OCR templates and zone OCR (e2e)", () => {
  let harness: E2EHarness;
  let token: string;
  const created: number[] = [];
  const marker = `ZONETEST ${Date.now()}`;
  let docA: number;
  let docB: number;

  before(async () => {
    ({ token } = await seed());
    harness = createHarness(process.env.PAPERLESS_E2E_URL ?? "http://localhost:8001", token);
    docA = await uploadDocument(token, buildMinimalPdf(`${marker} A`), "zone-a.pdf", "zone-a");
    docB = await uploadDocument(token, buildMinimalPdf(`${marker} B`), "zone-b.pdf", "zone-b");
  });

  after(async () => {
    for (const id of created) {
      await harness.callTool("delete_ocr_template", { id, confirm: true }).catch(() => undefined);
    }
  });

  /** A template that writes the text line to the title, and runs only when asked (matching 0). */
  const createTitleTemplate = async (name: string) => {
    const template = await harness.callTool<Template>("create_ocr_template", {
      name,
      matching_algorithm: 0,
      source_width: PAGE.width,
      source_height: PAGE.height,
      sample_document: docA,
      zones: [{ name: "Line", target: "title", page: 1, ...TEXT_ZONE }],
    });
    created.push(template.id);
    return template;
  };

  const titleOf = async (id: number) => (await harness.callTool<{ title: string }>("get_document", { id })).title;

  test("create, get, list, update (zones replace the list) and delete a template", async () => {
    const template = await createTitleTemplate(`e2e-crud-${Date.now()}`);
    assert.deepEqual(template.zones.map((z) => [z.name, z.target]), [["Line", "title"]]);

    const fetched = await harness.callTool<Template>("get_ocr_template", { id: template.id });
    assert.equal(fetched.name, template.name);

    const listed = await harness.callTool<{ results: Template[] }>("list_ocr_templates", { page_size: 100 });
    assert.ok(listed.results.some((t) => t.id === template.id));

    const disabled = await harness.callTool<Template>("update_ocr_template", { id: template.id, enabled: false });
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.zones.length, 1, "a PATCH without zones keeps them");

    const replaced = await harness.callTool<Template>("update_ocr_template", {
      id: template.id,
      zones: [{ name: "Number", target: "asn", ...TEXT_ZONE, transform: "numeric" }],
    });
    assert.deepEqual(replaced.zones.map((z) => [z.name, z.target]), [["Number", "asn"]]);

    await assert.rejects(() => harness.callTool("delete_ocr_template", { id: template.id, confirm: false }), /confirm/i);
    await harness.callTool("delete_ocr_template", { id: template.id, confirm: true });
    await assert.rejects(() => harness.callTool("get_ocr_template", { id: template.id }), /404|not found/i);
  });

  test("get_document_page_image returns the rendered page and its pixel size", async () => {
    const result: CallToolResult = await harness.callToolRaw("get_document_page_image", { id: docA, page: 1 });
    const image = result.content.find((c) => c.type === "image") as { data: string; mimeType: string };
    assert.equal(image.mimeType, "image/png");
    assert.ok(image.data.length > 1000);
    const text = result.content.find((c) => c.type === "text") as { text: string };
    assert.deepEqual(JSON.parse(text.text), { document: docA, page: 1, ...PAGE });

    await assert.rejects(() => harness.callTool("get_document_page_image", { id: docA, page: 2 }), /out of range|404/i);
  });

  test("test_ocr_template_zone reads the zone without changing the document", async () => {
    const before = await titleOf(docA);
    const preview = await harness.callTool<{ raw_text: string; value: string; regex_match: boolean | null }>(
      "test_ocr_template_zone",
      {
        document: docA,
        zone: { ...TEXT_ZONE, zone_source_width: PAGE.width, zone_source_height: PAGE.height, validation_regex: "ZONETEST.*" },
      }
    );
    assert.match(preview.raw_text, /ZONETEST/);
    assert.equal(preview.regex_match, true);
    assert.equal(await titleOf(docA), before);
  });

  test("run_zone_ocr on one document, on several, and on a filter selection", async () => {
    const template = await createTitleTemplate(`e2e-run-${Date.now()}`);

    // No template matches on its own (matching 0), so a run without one is skipped.
    const skipped = await harness.callTool<Outcome>("run_zone_ocr", { documents: [docA] });
    assert.equal(skipped.result, "skipped");
    assert.equal(skipped.reason, "no_template");

    const one = await harness.callTool<Outcome>("run_zone_ocr", { documents: [docA], template: template.id });
    assert.equal(one.status, "success");
    assert.match(await titleOf(docA), new RegExp(`${marker.split(" ")[1]}\\s*A`));

    await harness.callTool("update_document", { id: docA, title: "zone-a" });
    await harness.callTool("update_document", { id: docB, title: "zone-b" });
    const several = await harness.callTool<Outcome>("run_zone_ocr", { documents: [docA, docB], template: template.id });
    assert.equal(several.status, "success");
    assert.match(await titleOf(docA), /ZONETEST/);
    assert.match(await titleOf(docB), /ZONETEST/);

    await harness.callTool("update_document", { id: docA, title: "zone-a" });
    await harness.callTool("update_document", { id: docB, title: "zone-b" });
    const filtered = await harness.callTool<Outcome>("run_zone_ocr", {
      all: true,
      filters: { id__in: `${docA},${docB}` },
      excluded_documents: [docB],
      template: template.id,
    });
    assert.equal(filtered.status, "success");
    assert.equal(filtered.matched_documents, 2);
    assert.match(await titleOf(docA), /ZONETEST/);
    assert.equal(await titleOf(docB), "zone-b", "the excluded document is left alone");

    await assert.rejects(
      () => harness.callTool("run_zone_ocr", { all: true, filters: { doc_type: 1 } }),
      /Unsupported filter key/
    );
  });

  test("a zone fills a custom field, through combine_formats", async () => {
    const field = await harness.callTool<{ id: number }>("create_custom_field", {
      name: `e2e-zone-field-${Date.now()}`,
      data_type: "string",
    });
    const template = await harness.callTool<Template>("create_ocr_template", {
      name: `e2e-field-${Date.now()}`,
      matching_algorithm: 0,
      source_width: PAGE.width,
      source_height: PAGE.height,
      zones: [{ name: "Line", target: "custom_field", custom_field: field.id, ...TEXT_ZONE }],
      combine_formats: { [String(field.id)]: "[{Line}]" },
    });
    created.push(template.id);

    const run = await harness.callTool<Outcome>("run_zone_ocr", { documents: [docB], template: template.id });
    assert.equal(run.status, "success");
    const doc = await harness.callTool<{ custom_fields: Array<{ field: number; value: unknown }> }>("get_document", { id: docB });
    const value = doc.custom_fields.find((cf) => cf.field === field.id)?.value;
    assert.match(String(value), /^\[ZONETEST.*B\]$/);
  });

  test("version picks the file version a zone is read from", async () => {
    const upload = await harness.callTool<{ status: string }>("upload_document_version", {
      id: docA,
      file: buildMinimalPdf(`VERSIONTWO ${Date.now()}`).toString("base64"),
      filename: "zone-a-v2.pdf",
      poll: true,
      poll_timeout_seconds: 120,
    });
    assert.equal(upload.status, "success");
    const { versions } = await harness.callTool<{ versions: Array<{ id: number; is_root: boolean }> }>("get_document", { id: docA });
    const root = versions.find((v) => v.is_root)!.id;

    const zone = { ...TEXT_ZONE, zone_source_width: PAGE.width, zone_source_height: PAGE.height };
    const latest = await harness.callTool<{ raw_text: string }>("test_ocr_template_zone", { document: docA, zone });
    assert.match(latest.raw_text, /VERSIONTWO/);
    const first = await harness.callTool<{ raw_text: string }>("test_ocr_template_zone", { document: docA, version: root, zone });
    assert.match(first.raw_text, /ZONETEST/);

    const template = await createTitleTemplate(`e2e-version-${Date.now()}`);
    await harness.callTool("run_zone_ocr", { documents: [docA], template: template.id, version: root });
    assert.match(await titleOf(docA), /ZONETEST/);
    await harness.callTool("run_zone_ocr", { documents: [docA], template: template.id });
    assert.match(await titleOf(docA), /VERSIONTWO/);
  });

  test("get_release_notes reports the running version", async () => {
    const notes = await harness.callTool<{ version: string; releases: unknown[] }>("get_release_notes");
    assert.match(notes.version, /^3\.6\./);
    assert.ok(Array.isArray(notes.releases));
  });
});
