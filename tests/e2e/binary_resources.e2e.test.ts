import { before, test, describe } from "node:test";
import assert from "node:assert/strict";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { createHarness, type E2EHarness } from "./harness";
import { seed } from "./setup/seed";
import { seedDocument } from "./setup/document";

const BASE_URL = process.env.PAPERLESS_E2E_URL ?? "http://localhost:8001";

function embedded(result: CallToolResult) {
  const item = result.content.find((c) => c.type === "resource");
  assert.ok(item && "resource" in item, "tool returned no embedded resource");
  const resource = item.resource as { uri: string; blob: string; mimeType: string };
  // The MCP spec types `uri` as a URI; strict clients drop results with a bare file name.
  assert.equal(new URL(resource.uri).protocol, "paperless:", `not an absolute URI: ${resource.uri}`);
  return { ...resource, bytes: Buffer.from(resource.blob, "base64") };
}

describe("binary tool results (e2e)", () => {
  let harness: E2EHarness;
  let id: number;

  before(async () => {
    const { token } = await seed();
    harness = createHarness(BASE_URL, token);
    ({ id } = await seedDocument(token, "binary-e2e"));
  });

  test("download_document returns the PDF under paperless://files/documents/<id>/<name>", async () => {
    const res = embedded(await harness.callToolRaw("download_document", { id, original: true }));
    assert.match(res.uri, new RegExp(`^paperless://files/documents/${id}/[^/]+\\.pdf$`));
    assert.equal(res.bytes.subarray(0, 5).toString("latin1"), "%PDF-");
  });

  test("get_document_thumbnail and get_document_preview return images with absolute URIs", async () => {
    const thumb = embedded(await harness.callToolRaw("get_document_thumbnail", { id }));
    assert.equal(thumb.uri, `paperless://files/documents/${id}/thumbnail.webp`);
    assert.ok(thumb.bytes.length > 0);

    const preview = embedded(await harness.callToolRaw("get_document_preview", { id }));
    assert.equal(preview.uri, `paperless://files/documents/${id}/preview.webp`);
    assert.ok(preview.bytes.length > 0);
  });

  test("download_documents_bulk returns a ZIP under paperless://files/bulk-download.zip", async () => {
    const res = embedded(await harness.callToolRaw("download_documents_bulk", { documents: [id] }));
    assert.equal(res.uri, "paperless://files/bulk-download.zip");
    assert.equal(res.bytes.subarray(0, 2).toString("latin1"), "PK");
  });
});
