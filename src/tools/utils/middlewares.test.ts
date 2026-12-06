import { test, describe } from "node:test";
import assert from "node:assert/strict";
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

  /** The message a handler throwing `message` ends up with. */
  const scrubbed = async (message: string, options?: { fileRoot?: string }) => {
    const handler = withErrorHandling(async () => {
      throw new Error(message);
    }, options);
    return handler({} as any, {} as any).then(
      () => assert.fail("expected a rejection"),
      (err: Error) => err.message
    );
  };

  test("tokens in error text are replaced", async () => {
    assert.equal(await scrubbed("Request failed: Token abc123 was refused"), "Request failed: Token *** was refused");
    assert.equal(await scrubbed("header Authorization: Bearer x.y-z_1"), "header Authorization: Token ***");
    assert.equal(await scrubbed("Paperless did not accept this token."), "Paperless did not accept this token.");
  });

  test("absolute local paths are replaced", async () => {
    assert.equal(
      await scrubbed("Could not read '/Users/x/secret file.pdf' (ENOENT: no such file or directory, open '/Users/x/secret file.pdf')."),
      "Could not read '<path>' (ENOENT: no such file or directory, open '<path>')."
    );
    assert.equal(await scrubbed("EACCES at C:\\Users\\x\\a.pdf"), "EACCES at <path>");
    assert.equal(await scrubbed("missing: /etc/passwd"), "missing: <path>");
  });

  test("API paths, URLs and prose with slashes survive", async () => {
    for (const message of [
      "Paperless did not finish responding within 90s (GET /tags/). Retry later.",
      "Not found (POST /documents/bulk_edit/)",
      "see https://paperless.example/documents/1/ for details",
      "use create/update instead",
    ]) {
      assert.equal(await scrubbed(message), message);
    }
  });

  test("paths inside the file root stay; paths outside it are replaced", async () => {
    const message = await scrubbed("'/srv/inbox/scan.pdf' is fine, '/srv/inbox-evil/x.pdf' and '/etc/hosts' are not", {
      fileRoot: "/srv/inbox",
    });
    assert.equal(message, "'/srv/inbox/scan.pdf' is fine, '<path>' and '<path>' are not");
  });

  test("the scrubbed error is still the same instance", async () => {
    const original = new Error("Token abc");
    const handler = withErrorHandling(async () => {
      throw original;
    });
    await assert.rejects(
      async () => handler({} as any, {} as any),
      (err: Error) => err === original && err.message === "Token ***"
    );
  });
});
