import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import express from "express";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { PaperlessAPI } from "./api/PaperlessAPI";
import { createHttpApp, type HttpApp } from "./httpApp";

const INIT_BODY = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test-client", version: "1" },
  },
};

const listen = (app: express.Express) =>
  new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
const close = (s: Server) => new Promise<void>((resolve) => s.close(() => resolve()));

/** A stand-in Paperless that records the Authorization header of each call. */
async function fakePaperless() {
  const seen: string[] = [];
  const app = express();
  app.use((req, res) => {
    seen.push(String(req.headers.authorization));
    res.json({ count: 0, next: null, previous: null, results: [] });
  });
  const server = await listen(app);
  const { port } = server.address() as { port: number };
  return { server, seen, baseUrl: `http://127.0.0.1:${port}` };
}

describe("createHttpApp — authenticated, stateless", () => {
  let paperless: Awaited<ReturnType<typeof fakePaperless>>;
  let httpApp: HttpApp;
  let server: Server;
  let url: string;
  const verified: string[] = [];

  before(async () => {
    paperless = await fakePaperless();
    httpApp = createHttpApp({
      baseUrl: paperless.baseUrl,
      publicUrl: undefined,
      allowedHosts: ["127.0.0.1", "localhost"],
      allowedOrigins: ["localhost"],
      auth: {
        verify: async (token) => {
          verified.push(token);
          return token.startsWith("good") ? "valid" : "invalid";
        },
      },
      maxRequestBodyBytes: 64 * 1024,
    });
    server = await listen(httpApp.app);
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  after(async () => {
    await httpApp.shutdown();
    await close(server);
    await close(paperless.server);
  });

  const post = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${url}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-06-18",
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  /** Reads a JSON-RPC result from a JSON or single-event SSE response. */
  const rpc = async (res: Response) => {
    const text = await res.text();
    const json = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data: "))!.slice(6);
    return JSON.parse(json);
  };

  test("a request without a token is refused with 401, before its body is read", async () => {
    const before = verified.length;
    const res = await post("x".repeat(1024 * 1024));
    assert.equal(res.status, 401);
    assert.match(res.headers.get("www-authenticate") ?? "", /^Bearer/);
    assert.equal(verified.length, before);
  });

  test("a token Paperless refuses gets 401", async () => {
    const res = await post(INIT_BODY, { Authorization: "Bearer bad" });
    assert.equal(res.status, 401);
  });

  test("a foreign Host header is refused (DNS rebinding)", async () => {
    // fetch won't let us set Host, so go through node:http.
    const { request } = await import("node:http");
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(`${url}/mcp`, { method: "POST", headers: { Host: "evil.example", Authorization: "Bearer good-1" } }, (res) => {
        res.resume();
        resolve(res.statusCode!);
      });
      req.on("error", reject);
      req.end("{}");
    });
    assert.equal(status, 403);
  });

  test("a foreign or null Origin is refused", async () => {
    for (const origin of ["https://evil.example", "null"]) {
      const res = await post(INIT_BODY, { Authorization: "Bearer good-1", Origin: origin });
      assert.equal(res.status, 403, origin);
    }
  });

  test("a valid token initializes and calls tools; Paperless sees that token", async () => {
    const init = await post(INIT_BODY, { Authorization: "Bearer good-alice" });
    assert.equal(init.status, 200);
    const initBody = await rpc(init);
    assert.equal(initBody.result.serverInfo.name, "paperless-ngx");
    assert.deepEqual(initBody.result.capabilities.tools, { listChanged: false });
    assert.equal(init.headers.get("mcp-session-id"), null, "stateless: no session");

    const call = await post(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_tags", arguments: { page_size: 1 } } },
      { Authorization: "Token good-bob" }
    );
    assert.equal(call.status, 200);
    const callBody = await rpc(call);
    assert.equal(callBody.result.isError, undefined, JSON.stringify(callBody));
    assert.equal(paperless.seen.at(-1), "Token good-bob", "each request acts as its own caller");
  });

  test("file paths are refused over HTTP", async () => {
    const res = await post(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "post_document", arguments: { file: "/etc/hosts", filename: "hosts.pdf" } },
      },
      { Authorization: "Bearer good-alice" }
    );
    const body = await rpc(res);
    assert.equal(body.result.isError, true);
    assert.match(body.result.content[0].text, /not accepted over HTTP/);
  });

  test("an oversized body is refused", async () => {
    const res = await post({ ...INIT_BODY, padding: "x".repeat(128 * 1024) }, { Authorization: "Bearer good-alice" });
    assert.equal(res.status, 413);
  });

  test("session operations and the removed SSE endpoints are not served", async () => {
    const get = await fetch(`${url}/mcp`, { headers: { Authorization: "Bearer good-alice", Accept: "text/event-stream" } });
    assert.equal(get.status, 405);
    for (const path of ["/sse", "/messages"]) {
      const res = await fetch(`${url}${path}`, { method: path === "/sse" ? "GET" : "POST" });
      assert.equal(res.status, 404, path);
    }
  });
});

/**
 * A 2026-era client over HTTP: the token on each request reaches the MCP
 * server factory as its hash, and an approval given under one token is no
 * good under another.
 */
describe("createHttpApp — approvals are bound to the caller's token", () => {
  async function run(tokenForRound: (round: number) => string) {
    const writes: string[] = [];
    const paperlessApp = express();
    paperlessApp.use((req, res) => {
      if (req.method !== "GET") writes.push(`${req.method} ${req.path} ${req.headers.authorization}`);
      res.json({ id: 7, title: "Tax return 2025" });
    });
    const paperless = await listen(paperlessApp);
    const httpApp = createHttpApp({
      baseUrl: `http://127.0.0.1:${(paperless.address() as { port: number }).port}`,
      publicUrl: undefined,
      allowedHosts: ["127.0.0.1"],
      allowedOrigins: ["localhost"],
      auth: { verify: async (token) => (token.startsWith("good") ? "valid" : "invalid") },
    });
    const server = await listen(httpApp.app);
    const prompts: string[] = [];
    let round = 0;
    const client = new Client(
      { name: "http-approval-test", version: "0" },
      { capabilities: { elicitation: { form: {} } }, versionNegotiation: { mode: { pin: "2026-07-28" } } }
    );
    client.setRequestHandler("elicitation/create", async (request) => {
      prompts.push((request.params as { message: string }).message);
      return { action: "accept", content: { approve: true } };
    });
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`),
      {
        fetch: (url, init) => {
          const isCall = typeof init?.body === "string" && init.body.includes('"tools/call"');
          const token = isCall ? tokenForRound(round++) : "good-alice";
          const headers = new Headers(init?.headers);
          headers.set("Authorization", `Bearer ${token}`);
          return fetch(url, { ...init, headers });
        },
      }
    );
    try {
      await client.connect(transport);
      assert.equal(client.getProtocolEra(), "modern");
      const result = (await client.callTool({ name: "create_share_link", arguments: { document: 7 } })) as CallToolResult;
      return { result, prompts, writes, rounds: round };
    } finally {
      await client.close();
      await httpApp.shutdown();
      await close(server);
      await close(paperless);
    }
  }

  test("same token: one prompt, then the call runs as that caller", async () => {
    const { result, prompts, writes } = await run(() => "good-alice");
    assert.equal(result.isError, undefined, JSON.stringify(result));
    assert.equal(prompts.length, 1);
    assert.deepEqual(writes, ["POST /api/share_links/ Token good-alice"]);
  });

  test("an approval sent back under another token prompts again instead of running", async () => {
    const { result, prompts, writes, rounds } = await run((n) => (n === 0 ? "good-alice" : "good-bob"));
    assert.equal(result.isError, undefined, JSON.stringify(result));
    assert.equal(prompts.length, 2, "alice's approval is not bob's");
    assert.equal(rounds, 3);
    assert.deepEqual(writes, ["POST /api/share_links/ Token good-bob"]);
  });
});

describe("createHttpApp — insecure mode", () => {
  test("serves without a token but still checks Host and Origin", async () => {
    const paperless = await fakePaperless();
    const httpApp = createHttpApp({
      baseUrl: paperless.baseUrl,
      publicUrl: undefined,
      allowedHosts: ["127.0.0.1"],
      allowedOrigins: ["localhost"],
      auth: { insecureApi: new PaperlessAPI(paperless.baseUrl, "server-token") },
    });
    const server = await listen(httpApp.app);
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
    try {
      const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
      const ok = await fetch(url, { method: "POST", headers, body: JSON.stringify(INIT_BODY) });
      assert.equal(ok.status, 200);
      const evil = await fetch(url, { method: "POST", headers: { ...headers, Origin: "https://evil.example" }, body: JSON.stringify(INIT_BODY) });
      assert.equal(evil.status, 403);
    } finally {
      await httpApp.shutdown();
      await close(server);
      await close(paperless.server);
    }
  });
});
