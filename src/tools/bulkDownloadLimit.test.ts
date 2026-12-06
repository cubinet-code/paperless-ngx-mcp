import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { PaperlessAPI } from "../api/PaperlessAPI";
import { MAX_BULK_DOWNLOAD_BYTES, registerSystemTools } from "./system";
import { createMockServer, confirmOnly } from "./test-helpers";

describe("download_documents_bulk size ceiling", () => {
  // A Paperless that streams a ZIP without Content-Length and never stops.
  let server: Server;
  let port: number;
  let sent = 0;
  before(async () => {
    const chunk = Buffer.alloc(1024 * 1024);
    server = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/zip" });
      const pump = () => {
        while (!res.destroyed && res.write(chunk)) sent += chunk.length;
      };
      res.on("drain", pump);
      pump();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;
  });
  after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test("an answer past the ceiling is cut off and refused, naming the limit", { timeout: 30_000 }, async () => {
    const { server: mcp, tools } = createMockServer();
    registerSystemTools(mcp, new PaperlessAPI(`http://127.0.0.1:${port}`, "t"), confirmOnly);
    await assert.rejects(
      () => tools.get("download_documents_bulk")!.callback({ documents: [1, 2] }),
      (err: Error) => {
        assert.match(err.message, /larger than 100 MiB/);
        assert.match(err.message, /fewer documents/);
        return true;
      }
    );
    assert.equal(MAX_BULK_DOWNLOAD_BYTES, 100 * 1024 * 1024);
    assert.ok(sent < MAX_BULK_DOWNLOAD_BYTES + 64 * 1024 * 1024, `read stopped near the ceiling (server sent ${sent} bytes)`);
  });
});
