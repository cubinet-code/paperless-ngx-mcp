import { after, before, test, describe } from "node:test";
import assert from "node:assert/strict";
import { isInputRequiredResult, type CallToolResult, type ServerContext } from "@modelcontextprotocol/server";
import { approvalStateVerify, createApprovalGate } from "../../src/approval";
import { createHarness, type E2EHarness } from "./harness";
import { seed } from "./setup/seed";
import { eventually, seedDocument } from "./setup/document";

const BASE_URL = process.env.PAPERLESS_E2E_URL ?? "http://localhost:8001";
const NOT_APPROVED = "Not approved — nothing was changed.";
const MASK = "**********";

interface StoredAction {
  id: number;
  type: number;
  email: { id: number; to: string; subject: string; body: string; include_document: boolean } | null;
  webhook: { id: number; url: string; headers: Record<string, string> | null; [key: string]: unknown } | null;
}
interface StoredWorkflow {
  id: number;
  name: string;
  actions: StoredAction[];
}

/** The first round of a call, as the SDK hands it to a tool: no state, no answers. */
const firstRound = { mcpReq: { requestState: () => undefined } } as unknown as ServerContext;

const text = (result: CallToolResult) =>
  result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");

/**
 * The real gate in `ask` mode, for a client that can show prompts. Each call
 * runs the way the SDK drives it: the first round returns the prompt, the
 * second carries the signed state back with the user's answer.
 */
async function callWithAnswer(
  harness: E2EHarness,
  tool: string,
  args: Record<string, unknown>,
  answer: { action: "accept"; content: { approve: true } } | { action: "decline" }
): Promise<{ prompt: string; result: CallToolResult }> {
  const prompt: unknown = await harness.callToolRaw(tool, args, firstRound);
  assert.ok(isInputRequiredResult(prompt), `${tool} asks first: ${JSON.stringify(prompt)}`);
  const request = prompt.inputRequests!.approve as { params: { message: string } };
  const state = await approvalStateVerify(prompt.requestState!, firstRound);
  const secondRound = {
    mcpReq: { requestState: () => state, inputResponses: { approve: answer } },
  } as unknown as ServerContext;
  return { prompt: request.params.message, result: await harness.callToolRaw(tool, args, secondRound) };
}

describe("approval of critical actions (e2e)", () => {
  let harness: E2EHarness;
  let doc: { id: number; title: string };

  const shareLinkIds = async () =>
    (await harness.callTool<Array<{ id: number }>>("list_document_share_links", { id: doc.id })).map((l) => l.id).sort();

  before(async () => {
    const { token } = await seed();
    harness = createHarness(BASE_URL, token, undefined, createApprovalGate("ask", undefined, () => ({ elicitation: { form: {} } })));
    const seeded = await seedDocument(token, "approval-e2e");
    doc = await harness.callTool<{ id: number; title: string }>("get_document", { id: seeded.id, fields: ["title"] });
  });

  test("declined create_share_link leaves no share link behind", async () => {
    const before = await shareLinkIds();
    const { prompt, result } = await callWithAnswer(harness, "create_share_link", { document: doc.id }, { action: "decline" });
    assert.ok(prompt.includes(`Document ${doc.id}: "${doc.title}" (file "${doc.title}.pdf", added `), prompt);
    assert.ok(prompt.includes("Expires: never"), prompt);
    assert.ok(prompt.includes("File: archive version (default)"), prompt);
    assert.equal(result.isError, undefined);
    assert.equal(text(result), NOT_APPROVED);
    assert.deepEqual(await shareLinkIds(), before);
  });

  test("declined email_document says nothing was changed", async () => {
    const before = await shareLinkIds();
    const { prompt, result } = await callWithAnswer(
      harness,
      "email_document",
      { id: doc.id, addresses: "nobody@example.invalid", subject: "Approval e2e", message: "Should never be sent." },
      { action: "decline" }
    );
    assert.ok(prompt.includes('"nobody@example.invalid"'), prompt);
    assert.ok(prompt.includes(`"${doc.title}"`), prompt);
    assert.equal(result.isError, undefined);
    assert.equal(text(result), NOT_APPROVED);
    assert.deepEqual(await shareLinkIds(), before);
  });

  describe("workflows that send documents out", () => {
    let tagId: number;
    let webhookWorkflow: StoredWorkflow;
    let emailWorkflow: StoredWorkflow;
    const stamp = `${Date.now()}`;

    before(async () => {
      tagId = (await harness.callTool<{ id: number }>("create_tag", { name: `approval-ran-${stamp}` })).id;
      // Set up through the raw API: creating them through the tools would ask too.
      webhookWorkflow = await harness.api.request<StoredWorkflow>("/workflows/", {
        method: "POST",
        body: JSON.stringify({
          name: `approval-webhook-${stamp}`,
          triggers: [{ type: 5 }],
          actions: [
            { type: 1, assign_tags: [tagId] },
            {
              type: 4,
              webhook: {
                url: "https://example.invalid/hook",
                use_params: false,
                as_json: false,
                params: null,
                headers: { Authorization: "Bearer s3cret" },
                body: "x",
                include_document: false,
              },
            },
          ],
        }),
      });
      emailWorkflow = await harness.api.request<StoredWorkflow>("/workflows/", {
        method: "POST",
        body: JSON.stringify({
          name: `approval-email-${stamp}`,
          triggers: [{ type: 5 }],
          actions: [{ type: 3, email: { to: "nobody@example.invalid", subject: "s", body: "b", include_document: false } }],
        }),
      });
    });

    after(async () => {
      for (const w of [webhookWorkflow, emailWorkflow]) {
        if (w) await harness.api.request(`/workflows/${w.id}/`, { method: "DELETE" });
      }
    });

    const docTags = async () => (await harness.callTool<{ tags: Array<{ id: number }> }>("get_document", { id: doc.id })).tags.map((t) => t.id);

    test("run_workflow of a webhook workflow asks; declined, it doesn't run; approved, it does", async () => {
      const args = { documents: [doc.id], method: "run_workflow", workflow: webhookWorkflow.id };
      const declined = await callWithAnswer(harness, "edit_documents_bulk", args, { action: "decline" });
      assert.ok(declined.prompt.includes(`"${webhookWorkflow.name}"`), declined.prompt);
      assert.ok(declined.prompt.includes('host "example.invalid"'), declined.prompt);
      assert.equal(text(declined.result), NOT_APPROVED);
      // The workflow's own assignment action would tag the document if it ran.
      await new Promise((r) => setTimeout(r, 3000));
      assert.ok(!(await docTags()).includes(tagId), "a declined workflow didn't run");

      const approved = await callWithAnswer(harness, "edit_documents_bulk", args, { action: "accept", content: { approve: true } });
      assert.equal(approved.result.isError, undefined, text(approved.result));
      await eventually(async () => ((await docTags()).includes(tagId) ? true : undefined));
    });

    test("attaching the document to an existing email action asks; declined, nothing changes", async () => {
      const action = emailWorkflow.actions[0];
      const { prompt, result } = await callWithAnswer(
        harness,
        "update_workflow",
        {
          id: emailWorkflow.id,
          actions: emailWorkflow.actions.map((a) =>
            a.id === action.id ? { ...a, email: { ...a.email, include_document: true } } : a
          ),
        },
        { action: "decline" }
      );
      assert.ok(prompt.includes("now attaches the document"), prompt);
      assert.equal(text(result), NOT_APPROVED);
      const stored = await harness.api.request<StoredAction>(`/workflow_actions/${action.id}/`);
      assert.equal(stored.email!.include_document, false);
    });

    // Through update_workflow: Paperless (3.5 and 3.6) answers a PATCH of
    // /workflow_actions/<id>/ that carries a webhook or email object with HTTP 500.
    test("sending a masked header back doesn't ask and keeps the stored secret", async () => {
      const current = await harness.api.request<StoredWorkflow>(`/workflows/${webhookWorkflow.id}/`);
      const actions = current.actions.map((a) =>
        a.webhook ? { ...a, webhook: { ...a.webhook, headers: { Authorization: MASK } } } : a
      );
      const result: unknown = await harness.callToolRaw("update_workflow", { id: webhookWorkflow.id, actions }, firstRound);
      assert.ok(!isInputRequiredResult(result), "no prompt for an unchanged webhook");
      assert.equal((result as CallToolResult).isError, undefined, text(result as CallToolResult));
      const stored = await harness.api.request<StoredWorkflow>(`/workflows/${webhookWorkflow.id}/`);
      assert.deepEqual(stored.actions.find((a) => a.type === 4)!.webhook!.headers, { Authorization: "Bearer s3cret" });
    });
  });

  describe("workflows that trash documents or change their access", () => {
    const stamp = `${Date.now()}`;
    let trashWorkflow: StoredWorkflow;

    before(async () => {
      // Set up through the raw API: creating it through the tools would ask too.
      trashWorkflow = await harness.api.request<StoredWorkflow>("/workflows/", {
        method: "POST",
        body: JSON.stringify({ name: `approval-trash-${stamp}`, triggers: [{ type: 5 }], actions: [{ type: 6 }] }),
      });
    });

    after(async () => {
      if (trashWorkflow) await harness.api.request(`/workflows/${trashWorkflow.id}/`, { method: "DELETE" });
    });

    test("create_workflow with a trash action asks; declined, none is created", async () => {
      const workflowNames = async () =>
        (await harness.api.request<{ results: Array<{ name: string }> }>("/workflows/?page_size=1000")).results.map((w) => w.name);
      const name = `approval-trash-new-${stamp}`;
      const { prompt, result } = await callWithAnswer(
        harness,
        "create_workflow",
        { name, triggers: [{ type: 5 }], actions: [{ type: 1, assign_owner: 1 }, { type: 6 }] },
        { action: "decline" }
      );
      assert.ok(prompt.includes("Moves matching documents to the trash"), prompt);
      assert.ok(prompt.includes("Sets the owner to user 1"), prompt);
      assert.equal(text(result), NOT_APPROVED);
      assert.ok(!(await workflowNames()).includes(name));
    });

    test("run_workflow of a trash workflow asks; declined, the document stays", async () => {
      const { prompt, result } = await callWithAnswer(
        harness,
        "edit_documents_bulk",
        { documents: [doc.id], method: "run_workflow", workflow: trashWorkflow.id },
        { action: "decline" }
      );
      assert.ok(prompt.includes("Moves matching documents to the trash"), prompt);
      assert.equal(text(result), NOT_APPROVED);
      await new Promise((r) => setTimeout(r, 3000));
      const stillThere = await harness.callTool<{ id: number }>("get_document", { id: doc.id, fields: ["title"] });
      assert.equal(stillThere.id, doc.id);
    });

    test("sending the trash workflow's actions back unchanged, or renaming it, doesn't ask", async () => {
      const current = await harness.api.request<StoredWorkflow>(`/workflows/${trashWorkflow.id}/`);
      for (const args of [
        { id: trashWorkflow.id, name: `${trashWorkflow.name}-renamed` },
        { id: trashWorkflow.id, actions: current.actions },
      ]) {
        const result: unknown = await harness.callToolRaw("update_workflow", args, firstRound);
        assert.ok(!isInputRequiredResult(result), `no prompt for ${JSON.stringify(args)}`);
        assert.equal((result as CallToolResult).isError, undefined, text(result as CallToolResult));
      }
    });
  });

  test("a filter selection is bound to the documents the prompt counted, though more match by the time it is approved", async () => {
    const { token } = await seed();
    const stamp = `${Date.now()}`;
    const tag = (await harness.callTool<{ id: number }>("create_tag", { name: `approval-selection-${stamp}` })).id;
    const [a, b, late] = await Promise.all([1, 2, 3].map((n) => seedDocument(token, `approval-selection-${n}`)));
    await harness.callTool("edit_documents_bulk", { documents: [a.id, b.id], method: "add_tag", tag });
    const owner = async (id: number) => (await harness.api.getDocument(id, ["id", "owner"])).owner;
    const ownerBefore = await owner(late.id);
    assert.notEqual(ownerBefore, null, "seeded documents have an owner");

    const args = {
      all: true,
      filters: { tags__id__all: String(tag) },
      method: "set_permissions",
      owner: null,
      set_permissions: { view: { users: [], groups: [] }, change: { users: [], groups: [] } },
      merge: false,
    };
    const prompt: unknown = await harness.callToolRaw("edit_documents_bulk", args, firstRound);
    assert.ok(isInputRequiredResult(prompt), "asks first");
    const message = (prompt.inputRequests!.approve as { params: { message: string } }).params.message;
    assert.ok(message.includes("2 documents"), message);

    // A third document starts to match while the prompt is open.
    await harness.callTool("edit_documents_bulk", { documents: [late.id], method: "add_tag", tag });
    const state = await approvalStateVerify(prompt.requestState!, firstRound);
    const approving = {
      mcpReq: { requestState: () => state, inputResponses: { approve: { action: "accept", content: { approve: true } } } },
    } as unknown as ServerContext;
    const result = await harness.callToolRaw("edit_documents_bulk", args, approving);
    assert.equal(result.isError, undefined, text(result));
    assert.equal((JSON.parse(text(result)) as { matched_documents: number }).matched_documents, 2);

    await eventually(async () => ((await owner(a.id)) === null && (await owner(b.id)) === null ? true : undefined));
    assert.equal(await owner(late.id), ownerBefore, "the late match was left alone");
  });

  test("empty_trash asks, naming the documents; declined, they stay; approved, exactly those go", async () => {
    const { token } = await seed();
    const trashed = await seedDocument(token, "approval-trash");
    await harness.callTool("delete_document", { id: trashed.id, confirm: true });
    const inTrash = async () =>
      (await harness.api.request<{ results: Array<{ id: number }> }>("/trash/?page_size=100000")).results.map((d) => d.id);

    const declined = await callWithAnswer(harness, "empty_trash", { documents: [trashed.id], confirm: true }, { action: "decline" });
    assert.ok(declined.prompt.includes("Permanently delete 1 document from the trash"), declined.prompt);
    assert.ok(declined.prompt.includes(`Document ${trashed.id}: "${trashed.title}"`), declined.prompt);
    assert.equal(text(declined.result), NOT_APPROVED);
    assert.ok((await inTrash()).includes(trashed.id), "still in the trash");

    const approved = await callWithAnswer(harness, "empty_trash", { documents: [trashed.id], confirm: true }, { action: "accept", content: { approve: true } });
    assert.equal(approved.result.isError, undefined, text(approved.result));
    await eventually(async () => (!(await inTrash()).includes(trashed.id) ? true : undefined));
  });

  describe("mail logins", () => {
    const stamp = `${Date.now()}`;
    const LOGIN = { imap_server: "imap.example.invalid", imap_port: 993, imap_security: 2, username: "e2e-user" };
    let accountId: number;

    before(async () => {
      // Set up through the raw API: creating it through the tools would ask too.
      accountId = (
        await harness.api.request<{ id: number }>("/mail_accounts/", {
          method: "POST",
          body: JSON.stringify({ name: `approval-mail-${stamp}`, ...LOGIN, password: "e2e-secret" }),
        })
      ).id;
    });

    after(async () => {
      if (accountId) await harness.api.request(`/mail_accounts/${accountId}/`, { method: "DELETE" });
    });

    test("test_mail_account without an id asks; declined, nothing is tested", async () => {
      const { prompt, result } = await callWithAnswer(
        harness,
        "test_mail_account",
        { name: "probe", ...LOGIN, imap_server: "imap.attacker.invalid", username: "leaked-text", password: "x" },
        { action: "decline" }
      );
      assert.ok(prompt.includes('"imap.attacker.invalid:993"'), prompt);
      assert.ok(prompt.includes('"leaked-text"'), prompt);
      assert.ok(prompt.includes("login attempt"), prompt);
      assert.equal(result.isError, undefined);
      assert.equal(text(result), NOT_APPROVED);
    });

    test("a mail rule that deletes mail asks; declined, none is created; a rename of a move rule doesn't ask", async () => {
      const ruleNames = async () =>
        (await harness.api.request<{ results: Array<{ name: string }> }>("/mail_rules/?page_size=1000")).results.map((r) => r.name);
      const name = `approval-delete-${stamp}`;
      const { prompt, result } = await callWithAnswer(
        harness,
        "create_mail_rule",
        { name, account: accountId, folder: "INBOX", action: 1 },
        { action: "decline" }
      );
      assert.ok(prompt.includes("deletes processed mail"), prompt);
      assert.ok(prompt.includes('"imap.example.invalid:993"'), prompt);
      assert.equal(text(result), NOT_APPROVED);
      assert.ok(!(await ruleNames()).includes(name));

      // A stored move rule, set up through the raw API, renamed through the tool: no prompt.
      const moveRule = await harness.api.request<{ id: number }>("/mail_rules/", {
        method: "POST",
        body: JSON.stringify({ name: `approval-move-${stamp}`, account: accountId, action: 2, action_parameter: "Archive" }),
      });
      try {
        const renamed: unknown = await harness.callToolRaw(
          "update_mail_rule",
          { id: moveRule.id, name: `approval-move-${stamp}-renamed`, action: 2, action_parameter: "Archive" },
          firstRound
        );
        assert.ok(!isInputRequiredResult(renamed), "no prompt for a rename");
        assert.ok((await ruleNames()).includes(`approval-move-${stamp}-renamed`));
      } finally {
        await harness.api.request(`/mail_rules/${moveRule.id}/`, { method: "DELETE" });
      }
    });

    test("test_mail_account of the saved login with the masked password doesn't ask", async () => {
      // No prompt: the test reaches Paperless, which answers the unreachable server with a bare 500.
      await assert.rejects(
        () => harness.callToolRaw("test_mail_account", { id: accountId, name: "probe", ...LOGIN, password: MASK }, firstRound),
        /HTTP 500/
      );
    });
  });

  test("approved create_share_link creates the link", async () => {
    const before = await shareLinkIds();
    const { result } = await callWithAnswer(
      harness,
      "create_share_link",
      { document: doc.id },
      { action: "accept", content: { approve: true } }
    );
    assert.equal(result.isError, undefined, text(result));
    const link = JSON.parse(text(result)) as { id: number; document: number };
    assert.equal(link.document, doc.id);
    assert.deepEqual(await shareLinkIds(), [...before, link.id].sort());
    await harness.callTool("delete_share_link", { id: link.id, confirm: true });
  });
});
