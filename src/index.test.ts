import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import path from "node:path";

const INDEX = path.join(__dirname, "index.ts");
const INSECURE =
  "PAPERLESS_URL uses http://, so your Paperless token would travel unencrypted. Use https://, or if this is a trusted private link (e.g. a Kubernetes service), set PAPERLESS_ALLOW_INSECURE_HTTP=true. (Or --allowInsecureHttp; in Claude Desktop the extension's \"Allow insecure HTTP\" setting.)";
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
  for (const url of ["http://192.168.1.10:8000", "http://paperless:8000", "HTTP://paperless.lan"]) {
    test(`${url} is refused, naming the setting`, async () => {
      const { code, stderr } = await start({ PAPERLESS_URL: url });
      assert.equal(code, 1);
      assert.ok(stderr.includes(INSECURE), stderr);
    });
  }

  test("refused in HTTP mode too", async () => {
    const { code, stderr } = await start({ PAPERLESS_URL: "http://paperless:8000" }, ["--http"]);
    assert.equal(code, 1);
    assert.ok(stderr.includes(INSECURE), stderr);
  });

  for (const url of ["http://localhost:8000", "http://127.0.0.1:8000", "http://[::1]:8000", "https://paperless.example"]) {
    test(`${url} is allowed`, async () => {
      const { code, stderr } = await start({ PAPERLESS_URL: url });
      assert.equal(code, 1);
      assert.ok(!stderr.includes(INSECURE), stderr);
      assert.ok(stderr.includes(NO_TOKEN), stderr);
    });
  }

  test("PAPERLESS_ALLOW_INSECURE_HTTP=true allows it", async () => {
    const { stderr } = await start({ PAPERLESS_URL: "http://paperless:8000", PAPERLESS_ALLOW_INSECURE_HTTP: "true" });
    assert.ok(!stderr.includes(INSECURE), stderr);
    assert.ok(stderr.includes(NO_TOKEN), stderr);
  });

  test("--allowInsecureHttp allows it", async () => {
    const { stderr } = await start({}, ["--baseUrl", "http://paperless:8000", "--allowInsecureHttp"]);
    assert.ok(!stderr.includes(INSECURE), stderr);
    assert.ok(stderr.includes(NO_TOKEN), stderr);
  });

  test("any other PAPERLESS_ALLOW_INSECURE_HTTP value does not", async () => {
    const { code, stderr } = await start({ PAPERLESS_URL: "http://paperless:8000", PAPERLESS_ALLOW_INSECURE_HTTP: "yes" });
    assert.equal(code, 1);
    assert.ok(stderr.includes(INSECURE), stderr);
  });
});
