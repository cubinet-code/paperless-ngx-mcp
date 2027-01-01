import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import path from "node:path";

const INDEX = path.join(__dirname, "index.ts");
/** The refusal for an http:// URL that may be public; it names the host. */
const refusal = (host: string) => `PAPERLESS_URL uses http:// to ${host}, which may be a public host`;
const SETTINGS = 'set PAPERLESS_ALLOW_INSECURE_HTTP=true (or --allowInsecureHttp; in Claude Desktop the extension\'s "Allow insecure HTTP" setting)';
const WARNING = "travels unencrypted on that network";
const NO_TOKEN = "Set PAPERLESS_API_KEY";

/**
 * Starts the server with only `env` (no inherited PAPERLESS_* settings) and
 * no token, so a URL that passes the check stops at the missing token.
 */
const start = (env: Record<string, string>, args: string[] = []) =>
  new Promise<{ code: number | null; stderr: string }>((resolve) => {
    const child = execFile(
      process.execPath,
      ["--import", "tsx", INDEX, ...args],
      { env: { PATH: process.env.PATH ?? "", ...env }, timeout: 20_000 },
      (_err, _stdout, stderr) => resolve({ code: child.exitCode, stderr })
    );
  });

describe("startup: cleartext Paperless URLs", { concurrency: true }, () => {
  for (const [url, host] of [
    ["http://paperless.example.com:8000", "paperless.example.com"],
    ["http://8.8.8.8", "8.8.8.8"],
    ["HTTP://Paperless.Example.org", "paperless.example.org"],
    ["http://paperless.:8000", "paperless."],
    ["http://[2001:db8::1]:8000", "[2001:db8::1]"],
  ]) {
    test(`${url} may be public: refused, naming the host and the setting`, async () => {
      const { code, stderr } = await start({ PAPERLESS_URL: url });
      assert.equal(code, 1);
      assert.ok(stderr.includes(refusal(host)), stderr);
      assert.ok(stderr.includes(SETTINGS), stderr);
    });
  }

  test("refused in HTTP mode too", async () => {
    const { code, stderr } = await start({ PAPERLESS_URL: "http://paperless.example.com:8000" }, ["--http"]);
    assert.equal(code, 1);
    assert.ok(stderr.includes(refusal("paperless.example.com")), stderr);
  });

  for (const url of [
    "http://192.168.1.10:8000", "http://10.0.0.5", "http://172.16.0.1", "http://169.254.1.1", "http://[fd00::1]:8000",
    "http://[fe80::1]", "http://paperless:8000", "HTTP://paperless.lan", "http://nas.local", "http://paperless.internal",
    "http://paperless.home.arpa",
  ]) {
    test(`${url} is a private-network host: allowed, with one warning naming the setting`, async () => {
      const { code, stderr } = await start({ PAPERLESS_URL: url });
      assert.equal(code, 1);
      assert.ok(!stderr.includes("may be a public host"), stderr);
      assert.equal(stderr.split(WARNING).length - 1, 1, stderr);
      assert.ok(stderr.includes("PAPERLESS_ALLOW_INSECURE_HTTP"), stderr);
      assert.ok(stderr.includes(NO_TOKEN), stderr);
    });
  }

  for (const url of ["http://localhost:8000", "http://127.0.0.1:8000", "http://[::1]:8000", "https://paperless.example"]) {
    test(`${url} is allowed without a warning`, async () => {
      const { code, stderr } = await start({ PAPERLESS_URL: url });
      assert.equal(code, 1);
      assert.ok(!stderr.includes("may be a public host"), stderr);
      assert.ok(!stderr.includes(WARNING), stderr);
      assert.ok(stderr.includes(NO_TOKEN), stderr);
    });
  }

  test("PAPERLESS_ALLOW_INSECURE_HTTP=true allows a public host, and silences the warning", async () => {
    for (const url of ["http://paperless.example.com:8000", "http://paperless:8000"]) {
      const { stderr } = await start({ PAPERLESS_URL: url, PAPERLESS_ALLOW_INSECURE_HTTP: "true" });
      assert.ok(!stderr.includes("may be a public host"), stderr);
      assert.ok(!stderr.includes(WARNING), stderr);
      assert.ok(stderr.includes(NO_TOKEN), stderr);
    }
  });

  test("--allowInsecureHttp allows it", async () => {
    const { stderr } = await start({}, ["--baseUrl", "http://paperless.example.com:8000", "--allowInsecureHttp"]);
    assert.ok(!stderr.includes("may be a public host"), stderr);
    assert.ok(stderr.includes(NO_TOKEN), stderr);
  });

  test("any other PAPERLESS_ALLOW_INSECURE_HTTP value does not", async () => {
    const { code, stderr } = await start({ PAPERLESS_URL: "http://paperless.example.com:8000", PAPERLESS_ALLOW_INSECURE_HTTP: "yes" });
    assert.equal(code, 1);
    assert.ok(stderr.includes(refusal("paperless.example.com")), stderr);
  });
});

describe("startup: PAPERLESS_MCP_PUBLIC_URL", { concurrency: true }, () => {
  for (const url of ["mcp.example.com/mcp", "ftp://example.com/mcp", "https://user:pw@example.com/mcp", "https://example.com/mcp?x=1"]) {
    test(`${url} is refused`, async () => {
      const { code, stderr } = await start({ PAPERLESS_URL: "https://paperless.example", PAPERLESS_MCP_PUBLIC_URL: url }, ["--http"]);
      assert.equal(code, 1);
      assert.match(stderr, /PAPERLESS_MCP_PUBLIC_URL/);
    });
  }
});
