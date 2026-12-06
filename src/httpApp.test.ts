import { test, describe, before, after } from "node:test";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import express from "express";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { McpServer, type AuthInfo, type CallToolResult } from "@modelcontextprotocol/server";
import { PaperlessAPI } from "./api/PaperlessAPI";
import { createHttpApp, type HttpApp } from "./httpApp";
import { createLegacySessions } from "./httpSessions";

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

describe("createHttpApp — authenticated", () => {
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
    assert.match(init.headers.get("mcp-session-id") ?? "", /^[0-9a-f-]{36}$/, "a 2025-era initialize opens a session");

    // A 2025-era call without a session id is still served statelessly.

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

  /** Opens a 2025-era session and returns its id. */
  const openSession = async (token: string) => {
    const res = await post(INIT_BODY, { Authorization: `Bearer ${token}` });
    assert.equal(res.status, 200);
    await res.text();
    const id = res.headers.get("mcp-session-id");
    assert.ok(id, "initialize answered with a session id");
    return id;
  };
  const PING = { jsonrpc: "2.0", id: 9, method: "ping" };
  const UNKNOWN = { error: "Unknown session" };

  test("unknown session id is 404", async () => {
    const res = await post(PING, { Authorization: "Bearer good-alice", "Mcp-Session-Id": randomUUID() });
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), UNKNOWN);
  });

  test("a session can't be used with another token", async () => {
    const id = await openSession("good-alice");
    for (const method of ["POST", "GET", "DELETE"]) {
      const res =
        method === "POST"
          ? await post(PING, { Authorization: "Bearer good-bob", "Mcp-Session-Id": id })
          : await fetch(`${url}/mcp`, {
              method,
              headers: { Authorization: "Bearer good-bob", "Mcp-Session-Id": id, Accept: "text/event-stream", "MCP-Protocol-Version": "2025-06-18" },
            });
      assert.equal(res.status, 404, method);
      assert.deepEqual(await res.json(), UNKNOWN, "same answer as an unknown id");
    }
    const own = await post(PING, { Authorization: "Bearer good-alice", "Mcp-Session-Id": id });
    assert.equal(own.status, 200, "the owner's session survives the probe");
    assert.deepEqual((await rpc(own)).result, {});
  });

  test("per-token session cap evicts the oldest", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 11; i++) ids.push(await openSession("good-carol"));
    const oldest = await post(PING, { Authorization: "Bearer good-carol", "Mcp-Session-Id": ids[0] });
    assert.equal(oldest.status, 404);
    assert.deepEqual(await oldest.json(), UNKNOWN);
    for (const id of [ids[1], ids[10]]) {
      const res = await post(PING, { Authorization: "Bearer good-carol", "Mcp-Session-Id": id });
      assert.equal(res.status, 200);
      await res.text();
    }
  });

  test("GET and DELETE work within a session", async () => {
    const id = await openSession("good-alice");
    const headers = { Authorization: "Bearer good-alice", "Mcp-Session-Id": id, "MCP-Protocol-Version": "2025-06-18" };
    const abort = new AbortController();
    const get = await fetch(`${url}/mcp`, { headers: { ...headers, Accept: "text/event-stream" }, signal: abort.signal });
    assert.equal(get.status, 200);
    assert.match(get.headers.get("content-type") ?? "", /text\/event-stream/);
    abort.abort();
    const del = await fetch(`${url}/mcp`, { method: "DELETE", headers });
    assert.equal(del.status, 200);
    const after = await post(PING, { Authorization: "Bearer good-alice", "Mcp-Session-Id": id });
    assert.equal(after.status, 404);
    assert.deepEqual(await after.json(), UNKNOWN, "DELETE removed the session");
  });

  test("the body limit applies within a session", async () => {
    const id = await openSession("good-alice");
    const res = await post({ ...PING, padding: "x".repeat(128 * 1024) }, { Authorization: "Bearer good-alice", "Mcp-Session-Id": id });
    assert.equal(res.status, 413);
  });

  test("session operations without a session and the removed SSE endpoints are not served", async () => {
    for (const method of ["GET", "DELETE"]) {
      const res = await fetch(`${url}/mcp`, { method, headers: { Authorization: "Bearer good-alice", Accept: "text/event-stream" } });
      assert.equal(res.status, 404, method);
      assert.deepEqual(await res.json(), UNKNOWN);
    }
    for (const path of ["/sse", "/messages"]) {
      const res = await fetch(`${url}${path}`, { method: path === "/sse" ? "GET" : "POST" });
      assert.equal(res.status, 404, path);
    }
  });
});

/**
 * A client over HTTP: the token on each request reaches the MCP server
 * factory as its hash, and an approval given under one token is no good under
 * another. 2026-era clients are served statelessly; 2025-era clients get a
 * session, which carries the approval prompt.
 */
describe("createHttpApp — approvals over HTTP", () => {
  async function run(
    tokenForRound: (round: number) => string,
    era: "modern" | "legacy" = "modern",
    { refuseGet = false } = {}
  ) {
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
      {
        capabilities: { elicitation: { form: {} } },
        ...(era === "modern" && { versionNegotiation: { mode: { pin: "2026-07-28" } } }),
      }
    );
    client.setRequestHandler("elicitation/create", async (request) => {
      prompts.push((request.params as { message: string }).message);
      return { action: "accept", content: { approve: true } };
    });
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`),
      {
        fetch: (url, init) => {
          // A server that offers no GET stream answers 405; the client then goes without.
          if (refuseGet && init?.method === "GET") return Promise.resolve(new Response(null, { status: 405 }));
          const isCall = typeof init?.body === "string" && init.body.includes('"tools/call"');
          const token = isCall ? tokenForRound(round++) : "good-alice";
          const headers = new Headers(init?.headers);
          headers.set("Authorization", `Bearer ${token}`);
          return fetch(url, { ...init, headers }).then((res) => {
            sessionIds.push(res.headers.get("mcp-session-id"));
            return res;
          });
        },
      }
    );
    const sessionIds: (string | null)[] = [];
    try {
      await client.connect(transport);
      assert.equal(client.getProtocolEra(), era);
      const result = (await client.callTool({ name: "create_share_link", arguments: { document: 7 } })) as CallToolResult;
      return { result, prompts, writes, rounds: round, sessionIds, transportSessionId: transport.sessionId };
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

  test("2026-era request is still served statelessly", async () => {
    const { sessionIds } = await run(() => "good-alice");
    assert.ok(sessionIds.length >= 2);
    assert.deepEqual(sessionIds.filter((id) => id !== null), [], "no Mcp-Session-Id in any answer");
  });

  test("2025 client gets an approval prompt over HTTP and the tool runs after accept", async () => {
    const { result, prompts, writes, transportSessionId } = await run(() => "good-alice", "legacy");
    assert.ok(transportSessionId, "the 2025-era client got a session");
    assert.equal(result.isError, undefined, JSON.stringify(result));
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /Tax return 2025/);
    assert.deepEqual(writes, ["POST /api/share_links/ Token good-alice"]);
  });

  test("the 2025 approval prompt rides the call's own response, not the GET stream", async () => {
    const { result, prompts, writes } = await run(() => "good-alice", "legacy", { refuseGet: true });
    assert.equal(result.isError, undefined, JSON.stringify(result));
    assert.equal(prompts.length, 1);
    assert.deepEqual(writes, ["POST /api/share_links/ Token good-alice"]);
  });
});

describe("createLegacySessions", () => {
  const auth = (hash: string): AuthInfo => ({ token: hash, clientId: hash, scopes: [], extra: { tokenHash: hash } });
  const send = async (
    sessions: ReturnType<typeof createLegacySessions>,
    body: unknown,
    who: AuthInfo,
    id?: string,
    accept = "application/json, text/event-stream"
  ) => {
    const res = await sessions.handle(
      new Request("http://127.0.0.1/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: accept,
          "MCP-Protocol-Version": "2025-06-18",
          ...(id && { "Mcp-Session-Id": id }),
        },
        body: JSON.stringify(body),
      }),
      who
    );
    await res.text();
    return res;
  };
  /** A factory whose servers record their name in `closed` when closed. */
  const spyFactory = (closed: string[], setup?: (server: McpServer) => void) => {
    let n = 0;
    return () => {
      const name = `s${n++}`;
      const server = new McpServer({ name, version: "0" });
      setup?.(server);
      const close = server.close.bind(server);
      server.close = async () => {
        closed.push(name);
        await close();
      };
      return server;
    };
  };

  test("concurrent initializes can't push a token past its cap", async () => {
    const closed: string[] = [];
    const sessions = createLegacySessions({ factory: spyFactory(closed), maxPerToken: 2 });
    try {
      const opened = await Promise.all(Array.from({ length: 12 }, () => send(sessions, INIT_BODY, auth("a"))));
      const ids = opened.map((res) => res.headers.get("mcp-session-id")!);
      const pings = await Promise.all(ids.map((id) => send(sessions, { jsonrpc: "2.0", id: 2, method: "ping" }, auth("a"), id)));
      assert.equal(pings.filter((res) => res.status === 200).length, 2, "at most maxPerToken sessions stay live");
      assert.equal(closed.length, 10, "every evicted session's server was closed");
    } finally {
      await sessions.close();
    }
  });

  test("a session's body limit is the one it was given, not the SDK default", async () => {
    const sessions = createLegacySessions({ factory: spyFactory([]), maxRequestBodySize: 1024 });
    try {
      const id = (await send(sessions, INIT_BODY, auth("a"))).headers.get("mcp-session-id")!;
      const small = await send(sessions, { jsonrpc: "2.0", id: 2, method: "ping" }, auth("a"), id);
      assert.equal(small.status, 200);
      const big = await send(sessions, { jsonrpc: "2.0", id: 3, method: "ping", padding: "x".repeat(2048) }, auth("a"), id);
      assert.equal(big.status, 413);
    } finally {
      await sessions.close();
    }
  });

  /** Opens a session's GET stream and leaves it open. */
  const openGetStream = async (sessions: ReturnType<typeof createLegacySessions>, id: string, who: AuthInfo) => {
    const stream = await sessions.handle(
      new Request("http://127.0.0.1/mcp", {
        headers: { Accept: "text/event-stream", "MCP-Protocol-Version": "2025-06-18", "Mcp-Session-Id": id },
      }),
      who
    );
    assert.equal(stream.status, 200);
    return stream;
  };
  const initFrom = (sessions: ReturnType<typeof createLegacySessions>, who: AuthInfo) =>
    sessions.handle(
      new Request("http://127.0.0.1/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify(INIT_BODY),
      }),
      who
    );

  test("a session with a call in flight is neither swept nor evicted for the total cap", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 0 });
    const closed: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    // `hold` stands in for a tools/call waiting on an approval prompt.
    const factory = spyFactory(closed, (server) =>
      server.registerTool("hold", { description: "waits" }, async () => {
        await held;
        return { content: [] };
      })
    );
    const sessions = createLegacySessions({ factory, maxSessions: 1, idleMs: 5 * 60_000 });
    const id = (await send(sessions, INIT_BODY, auth("a"))).headers.get("mcp-session-id")!;
    const call = await sessions.handle(
      new Request("http://127.0.0.1/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2025-06-18",
          "Mcp-Session-Id": id,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "hold", arguments: {} } }),
      }),
      auth("a")
    );
    assert.equal(call.status, 200);

    t.mock.timers.tick(10 * 60_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(closed, [], "the sweep skips a busy session");
    const full = await initFrom(sessions, auth("b"));
    assert.equal(full.status, 503, "no idle session to make room");
    assert.deepEqual(closed, ["s1"], "only the refused newcomer's server was closed");

    release();
    assert.match(await call.text(), /"result"/);
    t.mock.timers.tick(4 * 60_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(closed, ["s1"], "idle time counts from the end of the last request");
    t.mock.timers.tick(2 * 60_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(closed, ["s1", "s0"]);
    await sessions.close();
  });

  test("an open GET stream doesn't hold a session busy", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 0 });
    const closed: string[] = [];
    const sessions = createLegacySessions({ factory: spyFactory(closed), maxSessions: 1, idleMs: 5 * 60_000 });
    const s0 = (await send(sessions, INIT_BODY, auth("a"))).headers.get("mcp-session-id")!;
    await openGetStream(sessions, s0, auth("a"));

    const next = await initFrom(sessions, auth("b"));
    assert.equal(next.status, 200, "the total cap evicts it instead of answering 503");
    const s1 = next.headers.get("mcp-session-id")!;
    await next.text();
    assert.deepEqual(closed, ["s0"]);

    await openGetStream(sessions, s1, auth("b"));
    t.mock.timers.tick(6 * 60_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(closed, ["s0", "s1"], "swept after the idle time despite its GET stream");
    await sessions.close();
  });

  test("evicted, swept and shut-down sessions close their servers", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 0 });
    const closed: string[] = [];
    let n = 0;
    const sessions = createLegacySessions({
      factory: () => {
        const name = `s${n++}`;
        const server = new McpServer({ name, version: "0" });
        const close = server.close.bind(server);
        server.close = async () => {
          closed.push(name);
          await close();
        };
        return server;
      },
      maxSessions: 2,
      idleMs: 5 * 60_000,
    });
    const open = async (who: AuthInfo) => (await send(sessions, INIT_BODY, who)).headers.get("mcp-session-id")!;
    const ping = (id: string, who: AuthInfo) => send(sessions, { jsonrpc: "2.0", id: 2, method: "ping" }, who, id);

    const refused = await send(sessions, INIT_BODY, auth("a"), undefined, "application/json");
    assert.equal(refused.status, 406);
    assert.deepEqual(closed, ["s0"], "a refused initialize doesn't leave its server behind");
    closed.length = 0;
    n = 0;

    const s0 = await open(auth("a"));
    t.mock.timers.tick(1000);
    const s1 = await open(auth("b"));
    t.mock.timers.tick(1000);
    assert.equal((await ping(s0, auth("a"))).status, 200);
    t.mock.timers.tick(1000);
    await open(auth("c"));
    assert.deepEqual(closed, ["s1"], "over the cap, the idle-oldest session goes");
    assert.equal((await ping(s1, auth("b"))).status, 404);

    t.mock.timers.tick(4 * 60_000);
    await open(auth("d"));
    assert.deepEqual(closed, ["s1", "s0"], "s0 was idle-oldest again");
    t.mock.timers.tick(2 * 60_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(closed, ["s1", "s0", "s2"], "the sweep ends sessions idle past idleMs");

    await sessions.close();
    assert.deepEqual(closed, ["s1", "s0", "s2", "s3"]);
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
