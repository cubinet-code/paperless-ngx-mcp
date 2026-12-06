import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { registerMailTools } from "./mail";
import type { ApprovalGate } from "../approval";
import { createMockApi, createMockServer, confirmOnly } from "./test-helpers";

describe("mail tools", () => {
  test("update_mail_account sends only the supplied fields", async () => {
    let sent: unknown;
    const { server, tools } = createMockServer();
    registerMailTools(server, createMockApi({
      request: async (_p: string, init: { method?: string; body?: string } = {}) => {
        // A new port asks for approval, which reads the stored account first.
        if ((init.method ?? "GET") === "GET") return { id: 3, imap_server: "imap.example.com", imap_port: 993, username: "u" };
        sent = JSON.parse(init.body!);
        return {};
      },
    }), confirmOnly);

    // With the default (prompts off) gate, approval means confirm: true; it isn't sent.
    await tools.get("update_mail_account")!.callback({ id: 3, imap_port: 143, password: "new-secret", confirm: true });

    assert.deepEqual(sent, { imap_port: 143, password: "new-secret" });
  });

  for (const name of ["delete_mail_account", "delete_mail_rule"]) {
    test(`${name} requires confirm`, async () => {
      const { server, tools } = createMockServer();
      registerMailTools(server, createMockApi({}), confirmOnly);
      await assert.rejects(() => tools.get(name)!.callback({ id: 1, confirm: false }), /Confirmation required/);
    });
  }

  test("password descriptions match Paperless 3.5's constant mask", () => {
    // Paperless 3.5 masks every password as exactly 10 asterisks
    // (OBFUSCATED_PASSWORD_MASK) and treats any all-asterisk value as "keep the
    // stored password".
    const { server, tools } = createMockServer();
    registerMailTools(server, createMockApi({}), confirmOnly);
    const passwordDoc = String(
      ((tools.get("create_mail_account")!.schema as z.ZodRawShape).password as z.ZodTypeAny).description
    );
    const testDoc = tools.get("test_mail_account")!.description;

    assert.match(passwordDoc, /always 10 asterisks/);
    for (const text of [passwordDoc, testDoc]) {
      assert.match(text, /all.asterisks/);
    }
  });
});

const STORED = {
  id: 3,
  name: "Inbox",
  imap_server: "imap.example.com",
  imap_port: 993,
  imap_security: 2,
  username: "me@example.com",
  password: "**********",
};
const NEEDS_PASSWORD =
  "Changing the mail server, port, security or username needs the account's password in the same call, so a stored password can't be sent to a different server.";
const UNENCRYPTED = "Unencrypted IMAP is only allowed to localhost or a private IP address; use SSL or STARTTLS.";

/** Registers the mail tools over a fake Paperless holding STORED; records writes and gate questions. */
function setup(stored: Record<string, unknown> = STORED) {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  let asked = 0;
  const gate: ApprovalGate = async () => {
    asked++;
    return "approved";
  };
  const { server, tools } = createMockServer();
  registerMailTools(
    server,
    createMockApi({
      request: async (path: string, init: { method?: string; body?: string } = {}) => {
        const method = init.method ?? "GET";
        calls.push({ method, path, body: init.body ? JSON.parse(init.body) : undefined });
        return method === "GET" ? stored : {};
      },
    }),
    gate
  );
  const call = (tool: string, args: Record<string, unknown>) => tools.get(tool)!.callback(args);
  return { call, calls, asked: () => asked, writes: () => calls.filter((c) => c.method !== "GET") };
}

describe("mail credentials can't be redirected", () => {
  const redirects: Array<[string, Record<string, unknown>]> = [
    ["server", { imap_server: "imap.evil.example" }],
    ["port", { imap_port: 143 }],
    ["security", { imap_security: 3 }],
    ["username", { username: "other@example.com" }],
  ];

  for (const [what, change] of redirects) {
    for (const [label, extra] of [["no password", {}], ["the masked password", { password: "**********" }]] as const) {
      test(`update_mail_account changing the ${what} with ${label} is refused before the gate or any write`, async () => {
        const { call, asked, writes } = setup();
        await assert.rejects(() => call("update_mail_account", { id: 3, ...change, ...extra }), (err: Error) => {
          assert.equal(err.message, NEEDS_PASSWORD);
          return true;
        });
        assert.equal(asked(), 0);
        assert.deepEqual(writes(), []);
      });
    }

    test(`update_mail_account changing the ${what} with a new password goes through`, async () => {
      const { call, writes } = setup();
      await call("update_mail_account", { id: 3, ...change, password: "new-secret" });
      assert.deepEqual(writes().map((w) => w.body), [{ ...change, password: "new-secret" }]);
    });
  }

  test("update_mail_account repeating the stored login without a password is not a change", async () => {
    const { call, writes } = setup();
    await call("update_mail_account", { id: 3, imap_server: "imap.example.com", imap_port: 993, imap_security: 2, username: "me@example.com", name: "Renamed" });
    assert.equal(writes().length, 1);
  });

  test("update_mail_account with an empty password counts as no password", async () => {
    const { call, writes } = setup();
    await assert.rejects(() => call("update_mail_account", { id: 3, imap_server: "imap.evil.example", password: "" }), /needs the account's password/);
    assert.deepEqual(writes(), []);
  });

  test("test_mail_account with an id and a different server needs a real password", async () => {
    for (const password of ["**********", "*****", ""]) {
      const { call, calls } = setup();
      await assert.rejects(
        () => call("test_mail_account", { id: 3, name: "x", imap_server: "imap.evil.example", imap_port: 993, username: "me@example.com", password }),
        (err: Error) => {
          assert.equal(err.message, NEEDS_PASSWORD);
          return true;
        }
      );
      assert.deepEqual(calls.filter((c) => c.method === "POST"), []);
    }
  });

  test("update_mail_account: an empty password isn't a password change, so no prompt claims one", async () => {
    const { call, asked, writes } = setup();
    await call("update_mail_account", { id: 3, username: "me@example.com", password: "" });
    assert.equal(asked(), 0);
    assert.equal(writes().length, 1);
  });

  test("test_mail_account with an id, the stored login and the masked password tests the saved account", async () => {
    const { call, calls } = setup();
    await call("test_mail_account", { id: 3, name: "x", imap_server: "imap.example.com", imap_port: 993, username: "me@example.com", password: "**********" });
    const posts = calls.filter((c) => c.method === "POST");
    assert.equal(posts.length, 1);
    assert.equal((posts[0].body as { id: number }).id, 3, "the id reaches Paperless, which then swaps in the stored password");
  });

  test("test_mail_account with an id and a different server but a new password goes through", async () => {
    const { call, calls } = setup();
    await call("test_mail_account", { id: 3, name: "x", imap_server: "imap.other.example", imap_port: 993, username: "me@example.com", password: "typed" });
    assert.equal(calls.filter((c) => c.method === "POST").length, 1);
  });

  test("test_mail_account without an id never reads a stored account", async () => {
    const { call, calls } = setup();
    await call("test_mail_account", { name: "x", imap_server: "imap.other.example", imap_port: 993, username: "u", password: "**********" });
    assert.deepEqual(calls.map((c) => c.method), ["POST"]);
  });
});

describe("unencrypted IMAP only to local or private hosts", () => {
  const account = (imap_server: string, extra: Record<string, unknown> = {}) => ({
    name: "A", imap_server, imap_port: 143, imap_security: 1, username: "u", password: "p", ...extra,
  });

  test("create_mail_account refuses imap_security 1 to a hostname or public IP, before the gate", async () => {
    for (const host of ["imap.example.com", "8.8.8.8", "::ffff:8.8.8.8"]) {
      const { call, asked, writes } = setup();
      await assert.rejects(() => call("create_mail_account", account(host)), (err: Error) => {
        assert.equal(err.message, UNENCRYPTED);
        return true;
      });
      assert.equal(asked(), 0);
      assert.deepEqual(writes(), []);
    }
  });

  test("create_mail_account allows imap_security 1 to localhost and private literals", async () => {
    for (const host of ["localhost", "127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.0.9", "::1", "fd00::5"]) {
      const { call, writes } = setup();
      await call("create_mail_account", account(host));
      assert.equal(writes().length, 1, host);
    }
  });

  test("create_mail_account with SSL or STARTTLS isn't restricted", async () => {
    for (const imap_security of [2, 3, undefined]) {
      const { call, writes } = setup();
      await call("create_mail_account", account("imap.example.com", { imap_security }));
      assert.equal(writes().length, 1);
    }
  });

  test("update_mail_account refuses imap_security 1 for a public host, whether supplied or stored", async () => {
    // Switching the stored (encrypted) account to no encryption.
    let t = setup();
    await assert.rejects(() => t.call("update_mail_account", { id: 3, imap_security: 1, password: "p" }), (err: Error) => {
      assert.equal(err.message, UNENCRYPTED);
      return true;
    });
    assert.deepEqual(t.writes(), []);

    // Moving an already-unencrypted account to a public server.
    t = setup({ ...STORED, imap_security: 1, imap_server: "10.0.0.2" });
    await assert.rejects(() => t.call("update_mail_account", { id: 3, imap_server: "imap.example.com", password: "p" }), (err: Error) => {
      assert.equal(err.message, UNENCRYPTED);
      return true;
    });
    assert.deepEqual(t.writes(), []);

    // To a private one is fine.
    t = setup({ ...STORED, imap_server: "10.0.0.2" });
    await t.call("update_mail_account", { id: 3, imap_security: 1, password: "p" });
    assert.equal(t.writes().length, 1);
  });

  test("update_mail_account leaves an unrelated edit of an unencrypted account alone", async () => {
    const t = setup({ ...STORED, imap_security: 1 });
    await t.call("update_mail_account", { id: 3, name: "Renamed" });
    assert.equal(t.writes().length, 1);
  });

  test("test_mail_account refuses imap_security 1 to a hostname", async () => {
    const { call, calls } = setup();
    await assert.rejects(() => call("test_mail_account", account("imap.example.com")), (err: Error) => {
      assert.equal(err.message, UNENCRYPTED);
      return true;
    });
    assert.deepEqual(calls, []);
  });

  test("a newly typed password never goes unencrypted to a public host, stored security or new", async () => {
    // update: stored account is unencrypted on a public host, only the password changes.
    let t = setup({ ...STORED, imap_security: 1, imap_server: "imap.example.com" });
    await assert.rejects(() => t.call("update_mail_account", { id: 3, password: "typed" }), (err: Error) => {
      assert.equal(err.message, UNENCRYPTED);
      return true;
    });
    assert.deepEqual(t.writes(), []);
    assert.equal(t.asked(), 0);

    // update: the masked password is no new password, so a rename of that account is left alone.
    t = setup({ ...STORED, imap_security: 1, imap_server: "imap.example.com" });
    await t.call("update_mail_account", { id: 3, name: "Renamed", password: "**********" });
    assert.equal(t.writes().length, 1);

    // test_mail_account with an id, security omitted (taken from the stored account).
    t = setup({ ...STORED, imap_security: 1, imap_server: "imap.example.com" });
    await assert.rejects(
      () => t.call("test_mail_account", { id: 3, name: "x", imap_server: "imap.example.com", imap_port: 993, username: "me@example.com", password: "typed" }),
      (err: Error) => {
        assert.equal(err.message, UNENCRYPTED);
        return true;
      }
    );
    assert.deepEqual(t.writes(), []);

    // A private host is fine.
    t = setup({ ...STORED, imap_security: 1, imap_server: "10.0.0.2" });
    await t.call("update_mail_account", { id: 3, password: "typed" });
    assert.equal(t.writes().length, 1);
  });
});
