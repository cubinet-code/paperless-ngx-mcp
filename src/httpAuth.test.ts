import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { Server } from "node:http";
import express from "express";
import { createTokenAuth, paperlessTokenVerifier, type TokenAuthOptions, type TokenVerdict } from "./httpAuth";

async function serve(verify: (token: string) => Promise<TokenVerdict>, options: Partial<TokenAuthOptions> = {}) {
  const calls: string[] = [];
  /** Requests the server has received, and responses it has closed (answered or abandoned). */
  const counts = { arrived: 0, closed: 0 };
  const app = express();
  app.use((_req, res, next) => {
    counts.arrived++;
    res.on("close", () => counts.closed++);
    next();
  });
  app.use(
    createTokenAuth({
      verify: async (token) => {
        calls.push(token);
        return verify(token);
      },
      maxCacheEntries: 2,
      ...options,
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
  const call = (authorization?: string, body?: string, signal?: AbortSignal) =>
    fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: authorization ? { Authorization: authorization } : {},
      body,
      signal,
    });
  return { server, call, calls, counts };
}

describe("createTokenAuth", () => {
  const servers: Server[] = [];
  after(async () => {
    await Promise.all(
      servers.map((s) => {
        s.closeAllConnections();
        return new Promise((r) => s.close(r));
      })
    );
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

  test("a valid token is checked once, then cached; so is a bad one", async () => {
    const { server, call, calls } = await serve(async (t) => (t === "good" ? "valid" : "invalid"));
    servers.push(server);
    await call("Bearer good");
    await call("Bearer good");
    assert.equal((await call("Bearer bad")).status, 401);
    assert.equal((await call("Bearer bad")).status, 401);
    assert.deepEqual(calls, ["good", "bad"], "a repeated bad token costs no Paperless call");
  });

  test("a bad token is asked about again once its 30 s are up", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 0 });
    const { server, call, calls } = await serve(async () => "invalid");
    servers.push(server);
    await call("Bearer bad");
    t.mock.timers.tick(29_000);
    await call("Bearer bad");
    t.mock.timers.tick(2_000);
    await call("Bearer bad");
    assert.deepEqual(calls, ["bad", "bad"]);
  });

  test("bad tokens can't push good ones out of the cache", async () => {
    const { server, call, calls } = await serve(async (t) => (t.startsWith("good") ? "valid" : "invalid"), {
      maxCacheEntries: 2,
      maxBadCacheEntries: 2,
    });
    servers.push(server);
    await call("Bearer good");
    for (let i = 0; i < 5; i++) await call(`Bearer bad-${i}`);
    await call("Bearer bad-0");
    assert.equal((await call("Bearer good")).status, 200);
    assert.deepEqual(calls, ["good", "bad-0", "bad-1", "bad-2", "bad-3", "bad-4", "bad-0"], "the bad cache is bounded on its own");
  });

  test("the cache is bounded", async () => {
    const { server, call, calls } = await serve(async () => "valid");
    servers.push(server);
    for (const t of ["a", "b", "c", "a"]) await call(`Bearer ${t}`);
    // maxCacheEntries is 2: "a" was evicted by "c" and is checked again.
    assert.deepEqual(calls, ["a", "b", "c", "a"]);
  });

  /** A verifier that waits until `release()`; `running` counts checks under way. */
  const gated = () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const state = { running: 0, peak: 0 };
    const verify = async (): Promise<TokenVerdict> => {
      state.peak = Math.max(state.peak, ++state.running);
      await gate;
      state.running--;
      return "valid";
    };
    return { verify, release, state };
  };
  const waitFor = async (condition: () => boolean) => {
    for (let i = 0; i < 200 && !condition(); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(condition(), "condition not reached");
  };

  test("8 checks run at once and 64 more wait their turn; past that, 503", { timeout: 10_000 }, async () => {
    const { verify, release, state } = gated();
    const { server, call, calls, counts } = await serve(verify, { maxCacheEntries: 1000 });
    servers.push(server);
    // 8 + 64 fit; the 8 beyond are turned away at once.
    const responses = Array.from({ length: 80 }, (_, i) => call(`Bearer token-${i}`));
    try {
      await waitFor(() => counts.arrived === 80 && counts.closed === 8);
      assert.equal(calls.length, 8, "8 checks run");
      assert.equal(counts.closed, 8, "the waiting checks wait instead of failing");
    } finally {
      release();
    }
    const statuses = await Promise.all(responses.map(async (r) => (await r).status));
    assert.equal(statuses.filter((s) => s === 200).length, 72);
    assert.equal(statuses.filter((s) => s === 503).length, 8);
    assert.equal(state.peak, 8, "never more than 8 checks against Paperless at once");
    assert.equal(calls.length, 72);
  });

  test("a waiting check whose client left gives up its place", { timeout: 10_000 }, async () => {
    const { verify, release } = gated();
    const { server, call, calls, counts } = await serve(verify, { maxConcurrentChecks: 1, maxQueuedChecks: 1 });
    servers.push(server);
    const first = call("Bearer one");
    let fourth: Promise<Response>;
    try {
      await waitFor(() => calls.length === 1);
      const leaving = new AbortController();
      const second = call("Bearer two", undefined, leaving.signal).catch(() => "aborted");
      await waitFor(() => counts.arrived === 2);
      assert.equal((await call("Bearer three")).status, 503, "the queue is full");
      leaving.abort();
      assert.equal(await second, "aborted");
      // "three" was answered; "two" closed when its client left.
      await waitFor(() => counts.closed === 2);
      fourth = call("Bearer four");
      await waitFor(() => counts.arrived === 4);
    } finally {
      release();
    }
    assert.equal((await first).status, 200);
    assert.equal((await fourth).status, 200, "the place the left client held is free again");
    assert.deepEqual(calls, ["one", "four"], "the left client's token was never checked");
  });

  test("an upstream answer other than 2xx/401/403 is a generic 503, logged once per status without the token", async (t) => {
    const logged: string[] = [];
    t.mock.method(console, "error", (...args: unknown[]) => logged.push(args.map(String).join(" ")));
    let status = 400;
    const { server, call } = await serve(async () => {
      throw Object.assign(new Error(`Bad Request (HTTP ${status})`), { status });
    });
    servers.push(server);
    for (const token of ["secret-one", "secret-two"]) {
      const res = await call(`Bearer ${token}`);
      assert.equal(res.status, 503);
      assert.match(JSON.stringify(await res.json()), /Could not check the token with Paperless right now/);
    }
    assert.deepEqual(logged, [
      "Paperless answered 400 to the token check; if PAPERLESS_URL uses an internal host name, add it to Paperless's PAPERLESS_ALLOWED_HOSTS.",
    ]);
    status = 502;
    await call("Bearer secret-three");
    await call("Bearer secret-four");
    assert.equal(logged.length, 2);
    assert.match(logged[1], /\b502\b/);
    for (const line of logged) {
      for (const token of ["secret-one", "secret-two", "secret-three", "secret-four"]) {
        assert.ok(!line.includes(token), "no token in the log");
        assert.ok(!line.includes(createHash("sha256").update(token).digest("hex").slice(0, 12)), "no token hash in the log");
      }
    }
  });

  test("a failure kind is logged again once a token check has succeeded in between", async (t) => {
    const logged: string[] = [];
    t.mock.method(console, "error", (...args: unknown[]) => logged.push(args.map(String).join(" ")));
    let down = true;
    const { server, call } = await serve(async () => {
      if (down) throw Object.assign(new Error("Service Unavailable"), { status: 503 });
      return "valid";
    });
    servers.push(server);
    await call("Bearer one");
    await call("Bearer two");
    assert.equal(logged.length, 1, "an outage is logged once");
    down = false;
    assert.equal((await call("Bearer three")).status, 200);
    down = true;
    await call("Bearer four");
    await call("Bearer five");
    assert.equal(logged.length, 2, "a later outage is logged again, once");
  });

  test("a token verified good in the last 5 minutes is still let in while the checks are full", { timeout: 10_000 }, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 0 });
    const { verify: slow, release } = gated();
    const { server, call, calls, counts } = await serve(async (token) => (token === "good" ? "valid" : slow()), {
      maxConcurrentChecks: 1,
      maxQueuedChecks: 1,
    });
    servers.push(server);
    assert.equal((await call("Bearer good")).status, 200);
    t.mock.timers.tick(61_000); // past the 60 s good cache
    const flood = [call("Bearer flood-1"), call("Bearer flood-2")];
    try {
      await waitFor(() => counts.arrived === 3);
      assert.equal((await call("Bearer stranger")).status, 503, "the checks are full");
      assert.equal((await call("Bearer good")).status, 200, "a recently good token isn't locked out by the flood");
      t.mock.timers.tick(4 * 60_000); // now more than 5 minutes since it was verified
      assert.equal((await call("Bearer good")).status, 503);
    } finally {
      release();
    }
    await Promise.all(flood);
    assert.deepEqual(calls, ["good", "flood-1", "flood-2"], "the stale entry was used, Paperless wasn't asked again");
  });

  test("a stale good entry is dropped once Paperless refuses the token", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 0 });
    let valid = true;
    const { verify: slow, release } = gated();
    const { server, call, counts } = await serve(async (token) => (token === "good" ? (valid ? "valid" : "invalid") : slow()), {
      maxConcurrentChecks: 1,
      maxQueuedChecks: 1,
    });
    servers.push(server);
    await call("Bearer good");
    t.mock.timers.tick(61_000);
    valid = false;
    assert.equal((await call("Bearer good")).status, 401, "revoked");
    t.mock.timers.tick(31_000); // past the bad cache too
    const flood = [call("Bearer flood-1"), call("Bearer flood-2")];
    try {
      await waitFor(() => counts.arrived === 4);
      assert.equal((await call("Bearer good")).status, 503, "no stale entry left to fall back on");
    } finally {
      release();
    }
    await Promise.all(flood);
  });

  test("failures without a status are logged once per kind", async (t) => {
    const logged: string[] = [];
    t.mock.method(console, "error", (...args: unknown[]) => logged.push(args.map(String).join(" ")));
    let code = "ECONNREFUSED";
    const { server, call } = await serve(async () => {
      throw Object.assign(new Error(`connect ${code} 10.0.0.1:8000`), { code });
    });
    servers.push(server);
    for (const token of ["a", "b", "c"]) assert.equal((await call(`Bearer ${token}`)).status, 503);
    code = "ETIMEDOUT";
    for (const token of ["d", "e"]) assert.equal((await call(`Bearer ${token}`)).status, 503);
    assert.equal(logged.length, 2, logged.join("\n"));
    assert.match(logged[0], /ECONNREFUSED/);
    assert.match(logged[1], /ETIMEDOUT/);
  });

  test("an unauthenticated request is refused before its body is read", async () => {
    const { server, call } = await serve(async () => "valid");
    servers.push(server);
    const res = await call(undefined, "x".repeat(2 * 1024 * 1024));
    assert.equal(res.status, 401);
  });
});

describe("paperlessTokenVerifier", () => {
  test("only a 401 means the token is bad; a 403 (a proxy, a WAF) is an error", async () => {
    const app = express();
    app.use((req, res) => {
      const status = Number(String(req.headers.authorization).slice("Token ".length));
      res.status(status).json({ detail: "x" });
    });
    const server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    try {
      const verify = paperlessTokenVerifier(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
      assert.equal(await verify("200"), "valid");
      assert.equal(await verify("401"), "invalid");
      await assert.rejects(() => verify("403"), (err: Error & { status?: number }) => err.status === 403);
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });
});
