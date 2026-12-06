import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { registerDocumentTools } from "./documents";
import { registerSystemTools } from "./system";
import { createMockApi, createMockServer, getResourceContent, confirmOnly } from "./test-helpers";

// The MCP spec types an embedded resource's `uri` as a URI, so a bare file
// name is invalid and strict clients drop the whole tool result.
const resource = (result: unknown) =>
  getResourceContent(result as Parameters<typeof getResourceContent>[0]) as {
    uri: string;
    blob: string;
    mimeType: string;
  };

const assertAbsolute = (uri: string) => {
  assert.equal(new URL(uri).protocol, "paperless:", `not an absolute paperless: URI: ${uri}`);
};

describe("binary tool results carry absolute resource URIs", () => {
  test("download_document escapes the Paperless file name into one path segment", async () => {
    const { server, tools } = createMockServer();
    registerDocumentTools(
      server,
      createMockApi({
        downloadDocument: async () => ({
          data: Buffer.from("%PDF-1.7"),
          headers: { "content-disposition": 'attachment; filename="Bericht 2026/../x?.pdf"' },
        }),
      }),
      undefined,
      confirmOnly
    );
    const res = resource(await tools.get("download_document")!.callback({ id: 42 }));
    assertAbsolute(res.uri);
    assert.equal(res.uri, "paperless://files/documents/42/Bericht%202026%2F..%2Fx%3F.pdf");
    assert.equal(res.blob, Buffer.from("%PDF-1.7").toString("base64"));
    assert.equal(res.mimeType, "application/pdf");
  });

  test("download_document without a Content-Disposition name still gets a URI", async () => {
    const { server, tools } = createMockServer();
    registerDocumentTools(
      server,
      createMockApi({ downloadDocument: async () => ({ data: Buffer.from("x"), headers: {} }) }),
      undefined,
      confirmOnly
    );
    const res = resource(await tools.get("download_document")!.callback({ id: 7 }));
    assert.equal(res.uri, "paperless://files/documents/7/document-7");
  });

  test("get_document_thumbnail and get_document_preview", async () => {
    const { server, tools } = createMockServer();
    registerDocumentTools(
      server,
      createMockApi({
        getThumbnail: async () => ({ data: Buffer.from([1]) }),
        requestRaw: async () => ({ data: Buffer.from([2]) }),
      }),
      undefined,
      confirmOnly
    );
    const thumb = resource(await tools.get("get_document_thumbnail")!.callback({ id: 42 }));
    assert.equal(thumb.uri, "paperless://files/documents/42/thumbnail.webp");
    const preview = resource(await tools.get("get_document_preview")!.callback({ id: 42 }));
    assert.equal(preview.uri, "paperless://files/documents/42/preview.webp");
  });

  test("download_documents_bulk", async () => {
    const { server, tools } = createMockServer();
    registerSystemTools(server, createMockApi({ requestRaw: async () => ({ data: Buffer.from([3]) }) }), confirmOnly);
    const res = resource(await tools.get("download_documents_bulk")!.callback({ documents: [1, 2] }));
    assert.equal(res.uri, "paperless://files/bulk-download.zip");
    assert.equal(res.mimeType, "application/zip");
  });
});
