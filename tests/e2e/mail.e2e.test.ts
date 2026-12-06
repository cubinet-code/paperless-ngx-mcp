import { after, before, test, describe } from "node:test";
import assert from "node:assert/strict";
import { createHarness, type E2EHarness } from "./harness";
import { findIdByName, seed } from "./setup/seed";

const BASE_URL = process.env.PAPERLESS_E2E_URL ?? "http://localhost:8001";

const ACCOUNT = {
  imap_server: "imap.example.invalid",
  imap_port: 993,
  imap_security: 2,
  username: "e2e-user",
  password: "e2e-secret",
};

describe("mail accounts & rules (e2e)", () => {
  let harness: E2EHarness;
  let token: string;
  let accountId: number | undefined;
  let ruleId: number | undefined;

  before(async () => {
    ({ token } = await seed());
    harness = createHarness(BASE_URL, token);
  });

  after(async () => {
    if (ruleId) await harness.callTool("delete_mail_rule", { id: ruleId, confirm: true }).catch(() => {});
    if (accountId) await harness.callTool("delete_mail_account", { id: accountId, confirm: true }).catch(() => {});
  });

  test("account CRUD keeps the password write-only", async () => {
    const created = await harness.callTool<{ id: number; password: string }>("create_mail_account", {
      name: `e2e-mail-${Date.now()}`,
      ...ACCOUNT,
    });
    accountId = created.id;
    assert.equal(created.password, "**********");

    const updated = await harness.callTool<{ imap_port: number }>("update_mail_account", {
      id: accountId,
      imap_port: 143,
      imap_security: 3,
      password: ACCOUNT.password,
    });
    assert.equal(updated.imap_port, 143);

    const listed = await harness.callTool<{ results: Array<{ id: number; password: string }> }>("list_mail_accounts", {});
    assert.ok(listed.results.some((a) => a.id === accountId));
    // The IMAP password never comes back in clear, from any read.
    const fetched = await harness.callTool<{ password: string }>("get_mail_account", { id: accountId });
    assert.equal(fetched.password, "**********");
    assert.ok(listed.results.every((a) => a.password === "**********"), JSON.stringify(listed.results.map((a) => a.password)));
  });

  test("changing the server without the password is refused and leaves the stored account unchanged", async () => {
    await assert.rejects(
      () => harness.callTool("update_mail_account", { id: accountId, imap_server: "imap.evil.invalid" }),
      /needs the account's password in the same call/
    );
    await assert.rejects(
      () => harness.callTool("update_mail_account", { id: accountId, imap_server: "imap.evil.invalid", password: "**********" }),
      /needs the account's password in the same call/
    );
    const stored = await harness.callTool<{ imap_server: string }>("get_mail_account", { id: accountId });
    assert.equal(stored.imap_server, ACCOUNT.imap_server);

    // With the password the same change goes through, and the rest of the account is kept.
    const moved = await harness.callTool<{ imap_server: string }>("update_mail_account", {
      id: accountId,
      imap_server: "imap.moved.invalid",
      password: ACCOUNT.password,
    });
    assert.equal(moved.imap_server, "imap.moved.invalid");
  });

  test("test_mail_account with an id refuses a different server without the password", async () => {
    await assert.rejects(
      () => harness.callTool("test_mail_account", { id: accountId, name: "probe", ...ACCOUNT, imap_server: "imap.evil.invalid", password: "**********" }),
      /needs the account's password in the same call/
    );
  });

  test("unencrypted IMAP to a public host is refused; a private address is stored", async () => {
    await assert.rejects(
      () => harness.callTool("create_mail_account", { name: "plain", ...ACCOUNT, imap_security: 1 }),
      /Unencrypted IMAP is only allowed to localhost or a private IP address/
    );
    const created = await harness.callTool<{ id: number; imap_security: number }>("create_mail_account", {
      name: `e2e-plain-${Date.now()}`,
      ...ACCOUNT,
      imap_server: "192.168.1.10",
      imap_port: 143,
      imap_security: 1,
    });
    try {
      assert.equal(created.imap_security, 1);
    } finally {
      await harness.callTool("delete_mail_account", { id: created.id, confirm: true });
    }
  });

  test("rule CRUD with a fixed correspondent", async () => {
    const correspondent = await findIdByName(token, "correspondents", "e2e-correspondent-alpha");
    const rule = await harness.callTool<{ id: number; folder: string; assign_correspondent_from: number }>(
      "create_mail_rule",
      {
        name: `e2e-rule-${Date.now()}`,
        account: accountId,
        assign_correspondent_from: 4,
        assign_correspondent: correspondent,
        filter_attachment_filename_include: "*.pdf",
      }
    );
    ruleId = rule.id;
    assert.equal(rule.folder, "INBOX");
    assert.equal(rule.assign_correspondent_from, 4);

    const updated = await harness.callTool<{ enabled: boolean }>("update_mail_rule", { id: ruleId, enabled: false });
    assert.equal(updated.enabled, false);

    const fetched = await harness.callTool<{ account: number }>("get_mail_rule", { id: ruleId });
    assert.equal(fetched.account, accountId);
  });

  test("test_mail_account reports an unreachable server as a readable error", async () => {
    await assert.rejects(
      () => harness.callTool("test_mail_account", { name: "probe", ...ACCOUNT }),
      (err: Error) => {
        assert.match(err.message, /HTTP 500/);
        assert.doesNotMatch(err.message, /<html|<!doctype/i);
        return true;
      }
    );
  });

  test("test_mail_account with an unknown id is refused before anything is tested", async () => {
    // The stored account is read first (to know whether the login changed); an unknown id is a 404 there.
    await assert.rejects(
      () => harness.callTool("test_mail_account", { id: 99_999_999, name: "probe", ...ACCOUNT, password: "**********" }),
      /HTTP 404|Not found/i
    );
  });

  test("process_mail_account queues a fetch", async () => {
    const result = await harness.callTool<{ result: string }>("process_mail_account", { id: accountId });
    assert.equal(result.result, "OK");
  });

  test("deletes require confirm", async () => {
    await assert.rejects(() => harness.callTool("delete_mail_rule", { id: ruleId, confirm: false }), /Confirmation required/);
    await assert.rejects(() => harness.callTool("delete_mail_account", { id: accountId, confirm: false }), /Confirmation required/);
  });
});
