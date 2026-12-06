import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { request } from "node:http";
import axios from "axios";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHttpApp, type HttpApp } from "../../src/httpApp";
import { paperlessTokenVerifier } from "../../src/httpAuth";
import { seed } from "./setup/seed";

const BASE_URL = process.env.PAPERLESS_E2E_URL ?? "http://localhost:8001";
const NO_PERM_USER = "e2e-noperm";
const NO_PERM_PASSWORD = "e2e-noperm-pw-123";
const NO_PERM_TOKEN_CACHE = path.join(os.tmpdir(), `paperless-e2e-noperm-token-${new URL(BASE_URL).port || "80"}`);

/** A Paperless user with no permissions at all: the strictest agent account. */
async function noPermissionToken(adminToken: string): Promise<string> {
  const cached = (await fs.readFile(NO_PERM_TOKEN_CACHE, "utf8").catch(() => "")).trim();
  if (cached) {
    const probe = await axios.get(`${BASE_URL}/api/profile/`, {
      headers: { Authorization: `Token ${cached}` },
      validateStatus: () => true,
    });
    if (probe.status === 200) return cached;
  }
  await axios.post(
    `${BASE_URL}/api/users/`,
    { username: NO_PERM_USER, password: NO_PERM_PASSWORD, is_staff: false, is_superuser: false },
    { headers: { Authorization: `Token ${adminToken}` }, validateStatus: () => true }
  );
  const res = await axios.post(`${BASE_URL}/api/token/`, { username: NO_PERM_USER, password: NO_PERM_PASSWORD });
  await fs.writeFile(NO_PERM_TOKEN_CACHE, res.data.token);
  return res.data.token;
}

describe("HTTP mode (e2e) — per-client Paperless tokens", () => {
  let adminToken: string;
  let noPermToken: string;
  let httpApp: HttpApp;
  let server: Server;
  let url: string;

  before(async () => {
    ({ token: adminToken } = await seed());
    noPermToken = await noPermissionToken(adminToken);
    httpApp = createHttpApp({
      baseUrl: BASE_URL,
      publicUrl: undefined,
      allowedHosts: ["127.0.0.1"],
      allowedOrigins: ["localhost"],
      auth: { verify: paperlessTokenVerifier(BASE_URL) },
    });
    server = await new Promise<Server>((resolve) => {
      const s = httpApp.app.listen(0, "127.0.0.1", () => resolve(s));
    });
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
  });

  after(async () => {
    await httpApp.shutdown();
    await new Promise((r) => server.close(r));
  });

  const callTool = async (authorization: string, name: string, args: Record<string, unknown>) => {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: authorization,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    const text = await res.text();
    const json = text.startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data: ")) ?? "data: null").slice(6);
    return { status: res.status, body: JSON.parse(json) };
  };

  test("an admin token lists tags as that user", async () => {
    const { status, body } = await callTool(`Bearer ${adminToken}`, "list_tags", { page_size: 100 });
    assert.equal(status, 200);
    assert.equal(body.result.isError, undefined, JSON.stringify(body));
    const tags = JSON.parse(body.result.content[0].text);
    assert.ok(tags.count >= 1);
  });

  test("a token with no permissions authenticates, and Paperless itself refuses the read", async () => {
    const { status, body } = await callTool(`Token ${noPermToken}`, "list_tags", {});
    assert.equal(status, 200, "a restricted user must still get through authentication");
    assert.equal(body.result.isError, true);
    assert.match(body.result.content[0].text, /HTTP 403/);
  });

  test("a token Paperless doesn't know is refused with 401", async () => {
    const { status } = await callTool("Bearer not-a-real-token", "list_tags", {});
    assert.equal(status, 401);
  });

  test("a foreign Host header is refused", async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(url, { method: "POST", headers: { Host: "evil.example", Authorization: `Bearer ${adminToken}` } }, (res) => {
        res.resume();
        resolve(res.statusCode!);
      });
      req.on("error", reject);
      req.end("{}");
    });
    assert.equal(status, 403);
  });

  test("a 2025-era session serves its own token and nobody else's", async () => {
    const headers = (authorization: string, sessionId?: string) => ({
      Authorization: authorization,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
      ...(sessionId && { "Mcp-Session-Id": sessionId }),
    });
    const init = await fetch(url, {
      method: "POST",
      headers: headers(`Bearer ${adminToken}`),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "0" } },
      }),
    });
    await init.text();
    const sessionId = init.headers.get("mcp-session-id");
    assert.ok(sessionId);
    const listTags = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_tags", arguments: {} } });

    const own = await fetch(url, { method: "POST", headers: headers(`Bearer ${adminToken}`, sessionId), body: listTags });
    assert.equal(own.status, 200);
    const text = await own.text();
    const body = JSON.parse(text.split("\n").find((l) => l.startsWith("data: "))!.slice(6));
    assert.equal(body.result.isError, undefined, JSON.stringify(body));

    const other = await fetch(url, { method: "POST", headers: headers(`Token ${noPermToken}`, sessionId), body: listTags });
    assert.equal(other.status, 404);
    assert.deepEqual(await other.json(), { error: "Unknown session" });
  });

  test("a server file path is refused even for an admin", async () => {
    const { body } = await callTool(`Bearer ${adminToken}`, "post_document", { file: "/etc/hosts", filename: "hosts.pdf" });
    assert.equal(body.result.isError, true);
    assert.match(body.result.content[0].text, /not accepted over HTTP/);
  });
});
