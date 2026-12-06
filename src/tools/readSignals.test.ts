import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { registerDocumentTools } from "./documents";
import { registerSystemTools } from "./system";
import { createMockApi, createMockServer, confirmOnly } from "./test-helpers";

// Binary reads stop when the client cancels the request; the SDK hands the
// request's signal to the tool as ctx.mcpReq.signal.
describe("binary read tools pass the request's abort signal", () => {
  const ctx = () => ({ mcpReq: { signal: new AbortController().signal } });

  test("download_document, get_document_thumbnail and get_document_preview", async () => {
    const seen: Record<string, unknown> = {};
    const { server, tools } = createMockServer();
    registerDocumentTools(
      server,
      createMockApi({
        downloadDocument: async (_id: number, _original: boolean | undefined, signal?: AbortSignal) => {
          seen.download = signal;
          return { data: Buffer.from("x"), headers: {} };
        },
        getThumbnail: async (_id: number, signal?: AbortSignal) => {
          seen.thumbnail = signal;
          return { data: Buffer.from("x") };
        },
        requestRaw: async (_path: string, options: { signal?: AbortSignal }) => {
          seen.preview = options.signal;
          return { data: Buffer.from("x") };
        },
      }),
      undefined,
      confirmOnly
    );
    for (const [tool, key] of [
      ["download_document", "download"],
      ["get_document_thumbnail", "thumbnail"],
      ["get_document_preview", "preview"],
    ] as const) {
      const c = ctx();
      await tools.get(tool)!.callback({ id: 1 }, c);
      assert.equal(seen[key], c.mcpReq.signal, tool);
    }
  });

  test("download_documents_bulk", async () => {
    let seen: unknown;
    const { server, tools } = createMockServer();
    registerSystemTools(
      server,
      createMockApi({
        requestRaw: async (_path: string, options: { signal?: AbortSignal }) => {
          seen = options.signal;
          return { data: Buffer.from("x") };
        },
      }),
      confirmOnly
    );
    const c = ctx();
    await tools.get("download_documents_bulk")!.callback({ documents: [1] }, c);
    assert.equal(seen, c.mcpReq.signal);
  });
});
