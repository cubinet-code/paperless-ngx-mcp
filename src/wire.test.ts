import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request, type Server } from "node:http";
import path from "node:path";
import express from "express";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createHttpApp, type HttpApp } from "./httpApp";

/**
 * Wire-level pins: everything goes through `createHttpApp`'s real handler and a real MCP
 * client, so the schema, the SDK's request handling and our middleware are all in the path.
 *
 * A request without a token is refused before its body is read: see
 * "a request without a token is refused with 401, before its body is read" in httpApp.test.ts.
 */

const SNAPSHOT = path.join(__dirname, "__snapshots__", "tools.json");
const REGENERATE = "UPDATE_SNAPSHOTS=1 npm test";

const listen = (app: express.Express) =>
  new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
const close = (s: Server) => new Promise<void>((resolve) => s.close(() => resolve()));

describe("wire", () => {
  let paperless: Server;
  let httpApp: HttpApp;
  let server: Server;
  let url: string;
  let client: Client;
  let paperlessCalls = 0;

  before(async () => {
    // Nothing here should reach Paperless: it answers every call with 500 so a stray call fails loudly.
    const paperlessApp = express();
    paperlessApp.use((_req, res) => {
      paperlessCalls++;
      res.status(500).json({ detail: "the fake Paperless was called" });
    });
    paperless = await listen(paperlessApp);
    httpApp = createHttpApp({
      baseUrl: `http://127.0.0.1:${(paperless.address() as { port: number }).port}`,
      publicUrl: undefined,
      allowedHosts: ["127.0.0.1"],
      allowedOrigins: ["localhost"],
      auth: { verify: async (token) => (token === "good-wire" ? "valid" : "invalid") },
    });
    server = await listen(httpApp.app);
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
    client = new Client({ name: "wire-test", version: "0" }, { capabilities: {} });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: "Bearer good-wire" } } })
    );
  });

  after(async () => {
    await client.close();
    await httpApp.shutdown();
    await close(server);
    await close(paperless);
  });

  test("tools/list matches the snapshot of tool names and annotations", async () => {
    const { tools, nextCursor } = await client.listTools();
    assert.equal(nextCursor, undefined, "the whole list arrives in one page");
    const actual = Object.fromEntries(
      tools.map((t) => [t.name, t.annotations ?? null] as const).sort(([a], [b]) => (a < b ? -1 : 1))
    );
    if (process.env.UPDATE_SNAPSHOTS === "1") {
      mkdirSync(path.dirname(SNAPSHOT), { recursive: true });
      writeFileSync(SNAPSHOT, `${JSON.stringify(actual, null, 2)}\n`);
      return;
    }
    let expected: unknown;
    try {
      expected = JSON.parse(readFileSync(SNAPSHOT, "utf8"));
    } catch {
      assert.fail(`No snapshot at ${SNAPSHOT}. Create it deliberately with: ${REGENERATE}`);
    }
    assert.deepEqual(
      actual,
      expected,
      `The tool list or its annotations changed. If that is intended, review the diff and regenerate the snapshot with: ${REGENERATE}`
    );
  });

  test("an invalid argument comes back as an error result, not a crash", async () => {
    const result = await client.callTool({ name: "get_document", arguments: { id: "not a number" } });
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.content), /id/, "the error names the argument");
    assert.equal(paperlessCalls, 0, "refused by the schema, before any Paperless call");
  });

  test("an unknown tool is a protocol error -32602", async () => {
    await assert.rejects(
      () => client.callTool({ name: "no_such_tool", arguments: {} }),
      (err: Error & { code?: number }) => {
        assert.equal(err.code, -32602);
        return true;
      }
    );
  });

  test("a foreign Host header gets 403", async () => {
    // fetch won't let us set Host, so go through node:http.
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(url, { method: "POST", headers: { Host: "evil.example", Authorization: "Bearer good-wire" } }, (res) => {
        res.resume();
        resolve(res.statusCode!);
      });
      req.on("error", reject);
      req.end("{}");
    });
    assert.equal(status, 403);
  });

  test("Origin: null gets 403", async () => {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: "Bearer good-wire",
        Origin: "null",
      },
      body: "{}",
    });
    assert.equal(res.status, 403);
  });
});
