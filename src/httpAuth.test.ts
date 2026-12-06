import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { Server } from "node:http";
import express from "express";
import { createTokenAuth, type TokenVerdict } from "./httpAuth";

async function serve(verify: (token: string) => Promise<TokenVerdict>) {
  const calls: string[] = [];
  const app = express();
  app.use(
    createTokenAuth({
      verify: async (token) => {
        calls.push(token);
        return verify(token);
      },
      maxCacheEntries: 2,
    })
  );
  app.all("/mcp", (req, res) => {
    const auth = (
      req as express.Request & { auth?: { token: string; clientId: string; extra?: { tokenHash?: string } } }
    ).auth;
    res.json({ token: auth?.token, clientId: auth?.clientId, tokenHash: auth?.extra?.tokenHash });
  });
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const { port } = server.address() as { port: number };
  const call = (authorization?: string, body?: string) =>
    fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: authorization ? { Authorization: authorization } : {},
      body,
    });
  return { server, call, calls };
}

describe("createTokenAuth", () => {
  const servers: Server[] = [];
  after(async () => {
    await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
  });

  test("no, empty or non-token Authorization is a 401 with a Bearer challenge", async () => {
    const { server, call, calls } = await serve(async () => "valid");
    servers.push(server);
    for (const header of [undefined, "", "Bearer ", "Basic dXNlcjpwYXNz", "Token"]) {
      const res = await call(header);
      assert.equal(res.status, 401, String(header));
      assert.match(res.headers.get("www-authenticate") ?? "", /^Bearer/);
    }
    assert.equal(calls.length, 0, "nothing to verify without a token");
  });

  test("Bearer and Token schemes both carry the Paperless token", async () => {
    const { server, call } = await serve(async (t) => (t === "good" ? "valid" : "invalid"));
    servers.push(server);
    for (const header of ["Bearer good", "Token good", "bearer good"]) {
      const res = await call(header);
      assert.equal(res.status, 200, header);
      const body = (await res.json()) as { token: string; clientId: string };
      assert.equal(body.token, "good");
      assert.doesNotMatch(body.clientId, /good/, "clientId must not reveal the token");
    }
  });

  test("the full token hash rides along for binding approvals to the token", async () => {
    const { server, call } = await serve(async () => "valid");
    servers.push(server);
    const body = (await (await call("Bearer good")).json()) as { clientId: string; tokenHash: string };
    assert.equal(body.tokenHash, createHash("sha256").update("good").digest("hex"));
    assert.ok(body.tokenHash.startsWith(body.clientId));
  });

  test("a token Paperless refuses is a 401", async () => {
    const { server, call } = await serve(async () => "invalid");
    servers.push(server);
    const res = await call("Bearer wrong");
    assert.equal(res.status, 401);
    assert.match(res.headers.get("www-authenticate") ?? "", /invalid_token/);
  });

  test("an unreachable Paperless is a 503 and is not cached", async () => {
    let up = false;
    const { server, call, calls } = await serve(async () => {
      if (!up) throw new Error("connect ECONNREFUSED");
      return "valid";
    });
    servers.push(server);
    assert.equal((await call("Bearer t")).status, 503);
    up = true;
    assert.equal((await call("Bearer t")).status, 200);
    assert.equal(calls.length, 2, "the failed check must not be cached");
  });

  test("a valid token is checked once, then cached; refusals are never cached", async () => {
    const { server, call, calls } = await serve(async (t) => (t === "good" ? "valid" : "invalid"));
    servers.push(server);
    await call("Bearer good");
    await call("Bearer good");
    await call("Bearer bad");
    await call("Bearer bad");
    assert.deepEqual(calls, ["good", "bad", "bad"]);
  });

  test("the cache is bounded", async () => {
    const { server, call, calls } = await serve(async () => "valid");
    servers.push(server);
    for (const t of ["a", "b", "c", "a"]) await call(`Bearer ${t}`);
    // maxCacheEntries is 2: "a" was evicted by "c" and is checked again.
    assert.deepEqual(calls, ["a", "b", "c", "a"]);
  });

  test("an unauthenticated request is refused before its body is read", async () => {
    const { server, call } = await serve(async () => "valid");
    servers.push(server);
    const res = await call(undefined, "x".repeat(2 * 1024 * 1024));
    assert.equal(res.status, 401);
  });
});
