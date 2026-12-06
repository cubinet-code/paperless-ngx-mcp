import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { registerMailTools } from "./mail";
import { createMockApi, createMockServer } from "./test-helpers";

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
    }));

    // With the default (prompts off) gate, approval means confirm: true; it isn't sent.
    await tools.get("update_mail_account")!.callback({ id: 3, imap_port: 143, confirm: true });

    assert.deepEqual(sent, { imap_port: 143 });
  });

  for (const name of ["delete_mail_account", "delete_mail_rule"]) {
    test(`${name} requires confirm`, async () => {
      const { server, tools } = createMockServer();
      registerMailTools(server, createMockApi({}));
      await assert.rejects(() => tools.get(name)!.callback({ id: 1, confirm: false }), /Confirmation required/);
    });
  }

  test("password descriptions match Paperless 3.5's constant mask", () => {
    // Paperless 3.5 masks every password as exactly 10 asterisks
    // (OBFUSCATED_PASSWORD_MASK) and treats any all-asterisk value as "keep the
    // stored password".
    const { server, tools } = createMockServer();
    registerMailTools(server, createMockApi({}));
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
