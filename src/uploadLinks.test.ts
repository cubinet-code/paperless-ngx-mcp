import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { request, type Server } from "node:http";
import express from "express";
import { createHttpApp, type HttpApp, type HttpAppOptions } from "./httpApp";
import { MAX_LINKS_PER_TOKEN } from "./uploadLinks";

const listen = (app: express.Express) =>
  new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
const close = (s: Server) =>
  new Promise<void>((resolve) => {
    s.close(() => resolve());
    s.closeAllConnections();
  });
const portOf = (s: Server) => (s.address() as { port: number }).port;

interface Upload {
  path: string;
  authorization: string | undefined;
  body: string;
}

describe("one-time upload links", () => {
  const uploads: Upload[] = [];
  /** Paperless's next answer to an upload. */
  let answer: { status: number; body: unknown };
  /** While set, Paperless holds its answer until it resolves. */
  let hold: Promise<void> | undefined;
  let paperless: Server;
  const running: { app: HttpApp; server: Server }[] = [];

  before(async () => {
    const app = express();
    app.post("/api/documents/{*rest}", async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      uploads.push({ path: req.path, authorization: req.headers.authorization, body: Buffer.concat(chunks).toString("latin1") });
      await hold;
      res.status(answer.status).json(answer.body);
    });
    paperless = await listen(app);
  });

  beforeEach(() => {
    uploads.length = 0;
    answer = { status: 200, body: "task-uuid" };
    hold = undefined;
  });

  after(async () => {
    for (const { app, server } of running) {
      await app.shutdown();
      await close(server);
    }
    await close(paperless);
  });

  const start = async (options: Partial<HttpAppOptions> = {}) => {
    const app = createHttpApp({
      baseUrl: `http://127.0.0.1:${portOf(paperless)}`,
      publicUrl: "https://paperless.example.com",
      allowedHosts: ["127.0.0.1", "mcp.example.com"],
      allowedOrigins: ["localhost"],
      auth: { verify: async (token) => (token.startsWith("good") ? "valid" : "invalid") },
      ...options,
    });
    const server = await listen(app.app);
    running.push({ app, server });
    return `http://127.0.0.1:${portOf(server)}`;
  };

  /** Calls a tool over node:http (fetch can't set Host) and returns its result. */
  const callTool = (origin: string, name: string, args: unknown, headers: Record<string, string> = {}) =>
    new Promise<{ isError?: boolean; text: string }>((resolve, reject) => {
      const req = request(
        `${origin}/mcp`,
        {
          method: "POST",
          headers: {
            Authorization: "Bearer good-alice",
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "MCP-Protocol-Version": "2025-06-18",
            ...headers,
          },
        },
        async (res) => {
          let raw = "";
          for await (const chunk of res) raw += chunk;
          const json = raw.startsWith("{") ? raw : raw.split("\n").find((l) => l.startsWith("data: "))!.slice(6);
          const { result } = JSON.parse(json);
          resolve({ isError: result.isError, text: result.content[0].text });
        }
      );
      req.on("error", reject);
      req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }));
    });

  const newLink = async (origin: string, args: Record<string, unknown> = {}, headers?: Record<string, string>) => {
    const { isError, text } = await callTool(origin, "post_document", { filename: "a.pdf", ...args }, headers);
    assert.equal(isError, undefined, text);
    return JSON.parse(text) as { upload_url: string; expires_at: string; command: string };
  };

  const put = (url: string, body: string | Buffer, headers: Record<string, string> = {}) =>
    fetch(url, { method: "PUT", body: body as string, headers });

  test("post_document without a file returns a link; the file sent there arrives with the metadata and the caller's token", async () => {
    const origin = await start();
    const link = await newLink(origin, { title: "Invoice 7", tags: [3, 4] });
    assert.match(link.upload_url, new RegExp(`^${origin}/mcp/uploads/[A-Za-z0-9_-]{22}$`));
    assert.ok(link.command.includes(link.upload_url));
    assert.ok(Date.parse(link.expires_at) > Date.now());
    assert.ok(!JSON.stringify(link).includes("good-alice"), "the link must not reveal the token");
    assert.equal(uploads.length, 0, "nothing reaches Paperless before the file does");

    const res = await put(link.upload_url, "%PDF-the-file");
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: "task-uuid" }, "the answer is post_document's own result");
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0].path, "/api/documents/post_document/");
    assert.equal(uploads[0].authorization, "Token good-alice");
    for (const part of ["%PDF-the-file", 'filename="a.pdf"', "Invoice 7"]) assert.ok(uploads[0].body.includes(part), part);
  });

  test("upload_document_version offers a link too", async () => {
    const origin = await start();
    const { text } = await callTool(origin, "upload_document_version", { id: 12, filename: "b.pdf", version_label: "signed" });
    const res = await put(JSON.parse(text).upload_url, "v2-bytes");
    assert.deepEqual(await res.json(), { task_id: "task-uuid" });
    assert.equal(uploads[0].path, "/api/documents/12/update_version/");
    assert.ok(uploads[0].body.includes("v2-bytes") && uploads[0].body.includes("signed"));
  });

  test("a link works once, even for two uploads at the same time", async () => {
    const origin = await start();
    const { upload_url } = await newLink(origin);
    const statuses = (await Promise.all([put(upload_url, "x"), put(upload_url, "x")])).map((r) => r.status).sort();
    assert.deepEqual(statuses, [200, 404]);
    assert.equal(uploads.length, 1);
  });

  test("an expired link and an unknown one get the same 404", async () => {
    const origin = await start({ uploadLinkTtlMs: 20 });
    const { upload_url } = await newLink(origin);
    await new Promise((r) => setTimeout(r, 60));
    const expired = await put(upload_url, "x");
    const unknown = await put(`${origin}/mcp/uploads/nope`, "x");
    assert.equal(expired.status, 404);
    assert.equal(unknown.status, 404);
    assert.equal(await expired.text(), await unknown.text());
    assert.equal(uploads.length, 0);
  });

  test("reading a link doesn't use it up", async () => {
    const origin = await start();
    const { upload_url } = await newLink(origin, { file: "" }); // an empty file argument counts as none
    assert.equal((await fetch(upload_url)).status, 404);
    assert.equal((await put(upload_url, "x")).status, 200);
  });

  test("an empty, too large or unsized upload is refused and keeps the link", async () => {
    const origin = await start({ maxUploadBytes: 1000 });
    const { upload_url } = await newLink(origin);
    assert.equal((await put(upload_url, "")).status, 400);
    assert.equal((await put(upload_url, "x".repeat(1001))).status, 413);
    const unsized = await new Promise<number>((resolve, reject) => {
      const req = request(upload_url, { method: "PUT", headers: { "Transfer-Encoding": "chunked" } }, (res) => {
        res.resume();
        resolve(res.statusCode!);
      });
      req.on("error", reject);
      req.end("x");
    });
    assert.equal(unsized, 411);
    assert.equal(uploads.length, 0);
    assert.equal((await put(upload_url, "x".repeat(1000))).status, 200);
  });

  test("uploads past the shared memory budget get 503 with Retry-After and keep their link", async () => {
    const origin = await start({ maxUploadBytes: 1000 });
    const [first, second] = [await newLink(origin), await newLink(origin)];
    let release!: () => void;
    hold = new Promise((r) => (release = r));
    const running = put(first.upload_url, "x".repeat(600));
    while (uploads.length === 0) await new Promise((r) => setTimeout(r, 5));
    const busy = await put(second.upload_url, "x".repeat(600));
    assert.equal(busy.status, 503);
    assert.ok(Number(busy.headers.get("retry-after")) > 0);
    release();
    assert.equal((await running).status, 200);
    assert.equal((await put(second.upload_url, "x".repeat(600))).status, 200);
  });

  test("an upload cut off halfway sends nothing to Paperless and frees its share of the budget", async () => {
    const origin = await start({ maxUploadBytes: 1000 });
    const { upload_url } = await newLink(origin);
    await new Promise<void>((resolve) => {
      const req = request(upload_url, { method: "PUT", headers: { "Content-Length": "1000" } });
      req.on("error", () => resolve());
      req.write("x".repeat(500), () => setTimeout(() => req.destroy(new Error("cut")), 20));
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(uploads.length, 0);
    assert.equal((await put((await newLink(origin)).upload_url, "x".repeat(1000))).status, 200);
  });

  test("Paperless's refusal reaches the uploader, with a status curl doesn't retry", async () => {
    const origin = await start();
    for (const [tool, args] of [["post_document", {}], ["upload_document_version", { id: 1 }]] as const) {
      answer = { status: 400, body: { document: ["File type not supported"] } };
      const { text } = await callTool(origin, tool, { filename: "a.exe", ...args });
      const res = await put(JSON.parse(text).upload_url, "MZ");
      assert.equal(res.status, 422, tool);
      assert.match((await res.json()).error, /File type not supported.*HTTP 400/, tool);
    }
  });

  test("Host and Origin are checked on the upload route", async () => {
    const origin = await start();
    const { upload_url } = await newLink(origin);
    assert.equal((await put(upload_url, "x", { Origin: "https://evil.example" })).status, 403);
    assert.equal((await put(upload_url, "x")).status, 200);
  });

  test("behind a proxy the link uses the name and scheme the client used", async () => {
    const origin = await start();
    const proxied = await newLink(origin, {}, { Host: "mcp.example.com", "X-Forwarded-Proto": "https" });
    assert.match(proxied.upload_url, /^https:\/\/mcp\.example\.com\/mcp\/uploads\//);
    const odd = await newLink(origin, {}, { Host: "mcp.example.com:8443", "X-Forwarded-Proto": "javascript" });
    assert.match(odd.upload_url, /^http:\/\/mcp\.example\.com:8443\/mcp\/uploads\//);
  });

  test("a configured MCP URL wins, for proxies that add a path", async () => {
    const origin = await start({ mcpPublicUrl: "https://example.com/paperless/mcp/" });
    assert.match((await newLink(origin)).upload_url, /^https:\/\/example\.com\/paperless\/mcp\/uploads\/[\w-]+$/);
  });

  test("one token can't pile up links, and another token is unaffected", async () => {
    const origin = await start();
    for (let i = 0; i < MAX_LINKS_PER_TOKEN; i++) await newLink(origin);
    const { isError, text } = await callTool(origin, "post_document", { filename: "a.pdf" });
    assert.equal(isError, true);
    assert.match(text, /unused upload links/);
    await newLink(origin, {}, { Authorization: "Bearer good-bob" });
  });

  test("the read profile can't get a link", async () => {
    const origin = await start({ profile: "read" });
    const res = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: {
        Authorization: "Bearer good-alice",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "post_document", arguments: { filename: "a.pdf" } } }),
    });
    assert.ok(!(await res.text()).includes("upload_url"));
  });

  test("a path is still refused over HTTP, and the error names the link", async () => {
    const origin = await start();
    const { isError, text } = await callTool(origin, "post_document", { file: "/home/me/a.pdf", filename: "a.pdf" });
    assert.equal(isError, true);
    assert.match(text, /not accepted over HTTP/);
    assert.match(text, /without `file`/);
  });
});
