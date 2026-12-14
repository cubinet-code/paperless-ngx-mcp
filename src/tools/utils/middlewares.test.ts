import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { scrubCredentials } from "../../api/utils";
import { FileInputError } from "./fileInput";
import { withErrorHandling } from "./middlewares";

describe("withErrorHandling", () => {
  test("preserves Error instances (keeps stack trace)", async () => {
    const originalError = new Error("something broke");
    const handler = withErrorHandling(async () => {
      throw originalError;
    });

    await assert.rejects(
      async () => handler({} as any, {} as any),
      (err: Error) => {
        // Should be the exact same Error instance, not a new wrapper
        assert.equal(err, originalError);
        assert.equal(err.message, "something broke");
        return true;
      }
    );
  });

  test("wraps non-Error throws into Error objects", async () => {
    const handler = withErrorHandling(async () => {
      throw "string error";
    });

    await assert.rejects(
      async () => handler({} as any, {} as any),
      (err: Error) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message, "string error");
        return true;
      }
    );
  });

  /** The message a handler throwing `error` (or an Error with that text) ends up with. */
  const scrubbed = async (error: string | Error, options?: { fileRoot?: string }) => {
    const handler = withErrorHandling(async () => {
      throw typeof error === "string" ? new Error(error) : error;
    }, options);
    return handler({} as any, {} as any).then(
      () => assert.fail("expected a rejection"),
      (err: Error) => err.message
    );
  };
  /** An error our own file handling raised. */
  const local = (message: string) => new FileInputError(message);
  const TOKEN = "0123456789abcdef0123456789abcdef01234567";

  test("tokens in error text are replaced, whatever the case or shape", async () => {
    assert.equal(await scrubbed("Request failed: Token abc123 was refused"), "Request failed: Token *** was refused");
    for (const [input, expected] of [
      [`header Authorization: Bearer ${TOKEN}`, "header Authorization: Bearer ***"],
      [`bearer ${TOKEN}`, "bearer ***"],
      [`TOKEN ${TOKEN}`, "TOKEN ***"],
      [`authorization: token ${TOKEN}`, "authorization: token ***"],
      [`GET /api/x/?token=${TOKEN}&a=1`, "GET /api/x/?token=***&a=1"],
      [`token=${TOKEN}`, "token=***"],
      [`{"token": "${TOKEN}", "user": 1}`, `{"token": "***", "user": 1}`],
    ]) {
      assert.equal(await scrubbed(input), expected, input);
    }
  });

  test("tokens in compound keys and URL-encoded text are replaced", async () => {
    for (const [input, expected] of [
      [`GET /x/?access_token=${TOKEN}&a=1`, "GET /x/?access_token=***&a=1"],
      [`{"api_token":"${TOKEN}"}`, `{"api_token":"***"}`],
      [`auth_token: ${TOKEN}`, "auth_token: ***"],
      [`Authorization=Token%20${TOKEN}`, "Authorization=Token%20***"],
      [`Authorization=Bearer%20${TOKEN}`, "Authorization=Bearer%20***"],
    ]) {
      assert.equal(await scrubbed(input), expected, input);
    }
  });

  test("prose about tokens is left alone", async () => {
    for (const message of [
      "Paperless did not accept this token.",
      "Token check failed: Paperless is down",
      "the token expired; get a new one",
    ]) {
      assert.equal(await scrubbed(message), message);
    }
  });

  test("the client's own token is replaced wherever it appears", () => {
    assert.equal(scrubCredentials(`echo ${TOKEN}x and ${TOKEN}`, TOKEN), "echo ***x and ***");
  });

  test("absolute local paths in our own file errors are replaced", async () => {
    assert.equal(
      await scrubbed(local("Could not read '/Users/x/secret file.pdf' (ENOENT: no such file or directory, open '/Users/x/secret file.pdf').")),
      "Could not read '<path>' (ENOENT: no such file or directory, open '<path>')."
    );
    assert.equal(await scrubbed(local("EACCES at C:\\Users\\x\\a.pdf")), "EACCES at <path>");
    const fsError = Object.assign(new Error("ENOENT: no such file or directory, open '/etc/x'"), { syscall: "open", code: "ENOENT" });
    assert.equal(await scrubbed(fsError), "ENOENT: no such file or directory, open '<path>'");
  });

  test("API paths and prose with slashes survive in our own file errors", async () => {
    for (const message of [
      "Paperless did not finish responding within 90s (GET /tags/). Retry later.",
      "see https://paperless.example/documents/1/ for details",
      "use create/update instead",
    ]) {
      assert.equal(await scrubbed(local(message)), message);
    }
  });

  test("paths in Paperless's own answers survive", async () => {
    for (const message of [
      "Invalid path: '/{created_year}/{title}' (HTTP 400)",
      "Not found: /api/documents/5/ (HTTP 404)",
      "missing: /etc/passwd",
    ]) {
      assert.equal(await scrubbed(message), message);
    }
  });

  test("paths inside the file root stay; paths outside it are replaced", async () => {
    const message = await scrubbed(local("'/srv/inbox/scan.pdf' is fine, '/srv/inbox-evil/x.pdf' and '/etc/hosts' are not"), {
      fileRoot: "/srv/inbox",
    });
    assert.equal(message, "'/srv/inbox/scan.pdf' is fine, '<path>' and '<path>' are not");
  });

  test("the scrubbed error is still the same instance", async () => {
    const original = new Error("Token abc123");
    const handler = withErrorHandling(async () => {
      throw original;
    });
    await assert.rejects(
      async () => handler({} as any, {} as any),
      (err: Error) => err === original && err.message === "Token ***"
    );
  });

  test("an error whose message can't be set is replaced by a scrubbed copy", async () => {
    class Frozen extends Error {
      get message() {
        return "Token abc123";
      }
    }
    assert.equal(await scrubbed(new Frozen()), "Token ***");
    const sealed = Object.freeze(new Error("Token abc123"));
    assert.equal(await scrubbed(sealed), "Token ***");
  });
});

describe("withErrorHandling keeps long calls alive with progress notifications", () => {
  type Notification = { method: string; params: { progressToken: unknown; progress: number } };

  const pending = () => {
    let finish!: () => void;
    const done = new Promise<{ content: [] }>((resolve) => (finish = () => resolve({ content: [] })));
    return { done, finish };
  };

  test("sends one every 10 s while the tool runs, and stops when it returns", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const sent: Notification[] = [];
    const call = pending();
    const handler = withErrorHandling(() => call.done);
    const ctx = { mcpReq: { _meta: { progressToken: 7 }, notify: async (n: Notification) => void sent.push(n) } };

    const result = handler({} as any, ctx as any);
    t.mock.timers.tick(25_000);
    assert.deepEqual(
      sent.map((n) => [n.method, n.params.progressToken, n.params.progress]),
      [
        ["notifications/progress", 7, 1],
        ["notifications/progress", 7, 2],
      ]
    );
    call.finish();
    await result;
    t.mock.timers.tick(30_000);
    assert.equal(sent.length, 2);
  });

  test("sends none when the client didn't ask for progress", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    let notified = 0;
    const call = pending();
    const result = withErrorHandling(() => call.done)({} as any, { mcpReq: { notify: async () => void notified++ } } as any);
    t.mock.timers.tick(30_000);
    call.finish();
    await result;
    assert.equal(notified, 0);
  });

  test("a notification that can't be sent doesn't fail the tool", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const call = pending();
    const ctx = { mcpReq: { _meta: { progressToken: "p" }, notify: async () => Promise.reject(new Error("stream closed")) } };
    const result = withErrorHandling(() => call.done)({} as any, ctx as any);
    t.mock.timers.tick(20_000);
    call.finish();
    assert.deepEqual(await result, { content: [] });
  });
});
