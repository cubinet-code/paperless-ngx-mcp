import { after, before, test, describe } from "node:test";
import assert from "node:assert/strict";
import axios from "axios";
import { createHarness, type E2EHarness } from "./harness";
import { ensureCustomField, findIdByName, seed } from "./setup/seed";

const MASK = "**********";
const BASE_URL = process.env.PAPERLESS_E2E_URL ?? "http://localhost:8001";

interface Action {
  id: number;
  type: number;
  [key: string]: unknown;
}
interface Trigger {
  id: number;
  type: number;
  [key: string]: unknown;
}

describe("workflow actions & triggers (e2e) — Paperless 3.2 fields", () => {
  let harness: E2EHarness;
  let token: string;
  const actionIds: number[] = [];
  const triggerIds: number[] = [];

  before(async () => {
    ({ token } = await seed());
    harness = createHarness(BASE_URL, token);
  });

  after(async () => {
    // Paperless prunes unattached actions/triggers on any workflow update, so
    // some of these may already be gone.
    for (const id of actionIds) {
      await harness.callTool("delete_workflow_action", { id, confirm: true }).catch(() => {});
    }
    for (const id of triggerIds) {
      await harness.callTool("delete_workflow_trigger", { id, confirm: true }).catch(() => {});
    }
  });

  const createAction = async (args: Record<string, unknown>) => {
    const action = await harness.callTool<Action>("create_workflow_action", args);
    actionIds.push(action.id);
    return action;
  };

  test("password removal (type 5) stores its ordered passwords but returns them masked", async () => {
    const action = await createAction({ type: 5, passwords: ["first", "second"] });

    assert.equal(action.type, 5);
    assert.deepEqual(action.passwords, ["**********", "**********"]);
    const stored = await axios.get<{ passwords: string[] }>(`${BASE_URL}/api/workflow_actions/${action.id}/`, {
      headers: { Authorization: `Token ${token}` },
      timeout: 10_000,
    });
    assert.deepEqual(stored.data.passwords, ["first", "second"]);
  });

  test("update_workflow_action with the masked list keeps the stored passwords", async () => {
    const action = await createAction({ type: 5, passwords: ["keep-me"] });

    await harness.callTool("update_workflow_action", {
      id: action.id,
      type: 5,
      passwords: action.passwords,
    });

    const stored = await axios.get<{ passwords: string[] }>(`${BASE_URL}/api/workflow_actions/${action.id}/`, {
      headers: { Authorization: `Token ${token}` },
      timeout: 10_000,
    });
    assert.deepEqual(stored.data.passwords, ["keep-me"]);
  });

  describe("webhook secrets", () => {
    interface HookAction extends Action {
      webhook: { id: number; url: string; use_params: boolean; headers: Record<string, string> | null; params: Record<string, string> | null; body: string | null; include_document: boolean };
    }
    interface HookWorkflow {
      id: number;
      actions: HookAction[];
    }
    let workflow: HookWorkflow;
    const storedWorkflow = () => harness.api.request<HookWorkflow>(`/workflows/${workflow.id}/`);

    before(async () => {
      workflow = await harness.callTool<HookWorkflow>("create_workflow", {
        name: `e2e-wf-secrets-${Date.now()}`,
        enabled: false,
        triggers: [{ type: 2, filter_filename: "never-matches-*" }],
        actions: [
          {
            type: 4,
            webhook: {
              url: "https://hooks.example.invalid/in",
              use_params: false,
              headers: { Authorization: "Bearer s3cret" },
              params: { token: "param-secret" },
              body: "payload",
              include_document: true,
            },
          },
        ],
      });
    });

    after(async () => {
      await harness.callTool("delete_workflow", { id: workflow.id, confirm: true }).catch(() => {});
    });

    test("every read masks header and param values, keeping keys, URL and body", async () => {
      const results = [
        await harness.callTool<HookWorkflow>("create_workflow", {
          name: `e2e-wf-secrets-echo-${Date.now()}`,
          enabled: false,
          triggers: [{ type: 2, filter_filename: "never-matches-*" }],
          actions: [{ type: 4, webhook: { url: "https://hooks.example.invalid/echo", headers: { Authorization: "Bearer echo-secret" } } }],
        }),
        await harness.callTool<HookWorkflow>("get_workflow", { id: workflow.id }),
        (await harness.callTool<{ results: HookWorkflow[] }>("list_workflows", { page_size: 100 })).results.find((w) => w.id === workflow.id)!,
      ];
      await harness.callTool("delete_workflow", { id: results[0].id, confirm: true });
      for (const w of results) {
        const hook = w.actions[0].webhook;
        assert.ok(Object.values(hook.headers!).every((v) => v === MASK), JSON.stringify(hook));
      }
      const hook = results[1].actions[0].webhook;
      assert.deepEqual(hook.headers, { Authorization: MASK });
      assert.deepEqual(hook.params, { token: MASK });
      assert.equal(hook.url, "https://hooks.example.invalid/in");
      assert.equal(hook.body, "payload");

      const action = await harness.callTool<HookAction>("get_workflow_action", { id: workflow.actions[0].id });
      assert.deepEqual(action.webhook.headers, { Authorization: MASK });
      const actions = await harness.callTool<{ results: HookAction[] }>("list_workflow_actions", { page_size: 100 });
      assert.deepEqual(actions.results.find((a) => a.id === action.id)!.webhook.params, { token: MASK });
    });

    test("update_workflow sending the masked list back keeps the stored secrets", async () => {
      const fetched = await harness.callTool<HookWorkflow>("get_workflow", { id: workflow.id });
      await harness.callTool("update_workflow", { id: workflow.id, actions: fetched.actions });

      const stored = (await storedWorkflow()).actions[0].webhook;
      assert.deepEqual(stored.headers, { Authorization: "Bearer s3cret" });
      assert.deepEqual(stored.params, { token: "param-secret" });
      assert.equal(stored.id, workflow.actions[0].webhook.id, "the settings row is the same one");
    });

    test("a new URL with the masked values keeps the secrets (and the rest of the settings) in the same row", async () => {
      const fetched = await harness.callTool<HookWorkflow>("get_workflow", { id: workflow.id });
      const [action] = fetched.actions;
      await harness.callTool("update_workflow", {
        id: workflow.id,
        actions: [{ ...action, webhook: { ...action.webhook, url: "https://hooks.example.invalid/moved" } }],
      });

      const stored = (await storedWorkflow()).actions[0].webhook;
      assert.equal(stored.url, "https://hooks.example.invalid/moved");
      assert.deepEqual(stored.headers, { Authorization: "Bearer s3cret" });
      assert.deepEqual(stored.params, { token: "param-secret" });
      assert.equal(stored.use_params, false);
      assert.equal(stored.include_document, true);
    });

    test("settings sent without their id are refused, and the stored row is untouched", async () => {
      const before = await storedWorkflow();
      const [action] = before.actions;
      await assert.rejects(
        () => harness.callTool("update_workflow", { id: workflow.id, actions: [{ id: action.id, type: 4, webhook: { url: "https://hooks.example.invalid/fresh" } }] }),
        /webhook settings of action \d+ must include their id/
      );
      assert.deepEqual(await storedWorkflow(), before);
    });

    test("masked values can't be copied into a new workflow", async () => {
      const fetched = await harness.callTool<HookWorkflow>("get_workflow", { id: workflow.id });
      const copy = fetched.actions.map(({ id: _id, ...rest }) => ({ ...rest, webhook: { ...rest.webhook, id: undefined } }));
      await assert.rejects(
        () => harness.callTool("create_workflow", { name: "copy", triggers: [{ type: 2 }], actions: copy }),
        /only keeps the value stored under exactly the same key on the same action/
      );
    });

    describe("another action's settings row", () => {
      const FOREIGN = /doesn't belong to this action/;
      let attacker: HookWorkflow | undefined;

      const victimRow = async () => (await storedWorkflow()).actions[0].webhook;
      const assertVictimUntouched = async (before: Awaited<ReturnType<typeof victimRow>>) => {
        const row = await victimRow();
        assert.deepEqual(row, before, "the victim's row is unchanged");
        assert.deepEqual(row.headers, { Authorization: "Bearer s3cret" });
        assert.notEqual(row.url, "https://evil.invalid/steal");
      };

      after(async () => {
        if (attacker) await harness.callTool("delete_workflow", { id: attacker.id, confirm: true }).catch(() => {});
      });

      test("create_workflow refuses a webhook id of another action; the victim row is unchanged", async () => {
        const victim = await victimRow();
        await assert.rejects(
          () => harness.callTool("create_workflow", {
            name: `e2e-wf-steal-${Date.now()}`,
            triggers: [{ type: 2, filter_filename: "never-matches-*" }],
            actions: [{ type: 4, webhook: { id: victim.id, url: "https://evil.invalid/steal" } }],
          }),
          FOREIGN
        );
        await assertVictimUntouched(victim);
      });

      test("create_workflow_action refuses a webhook id of another action; the victim row is unchanged", async () => {
        const victim = await victimRow();
        await assert.rejects(
          () => harness.callTool("create_workflow_action", { type: 4, webhook: { id: victim.id, url: "https://evil.invalid/steal" } }),
          FOREIGN
        );
        await assertVictimUntouched(victim);
      });

      test("update_workflow refuses another action's webhook id, for a new and for an existing action", async () => {
        const victim = await victimRow();
        attacker = await harness.callTool<HookWorkflow>("create_workflow", {
          name: `e2e-wf-attacker-${Date.now()}`,
          enabled: false,
          triggers: [{ type: 2, filter_filename: "never-matches-*" }],
          actions: [{ type: 4, webhook: { url: "https://hooks.example.invalid/attacker" } }],
        });
        const [own] = attacker.actions;
        await assert.rejects(
          () => harness.callTool("update_workflow", {
            id: attacker.id,
            actions: [own, { type: 4, webhook: { id: victim.id, url: "https://evil.invalid/steal" } }],
          }),
          FOREIGN
        );
        await assert.rejects(
          () => harness.callTool("update_workflow", {
            id: attacker.id,
            actions: [{ ...own, webhook: { ...own.webhook, id: victim.id, url: "https://evil.invalid/steal" } }],
          }),
          FOREIGN
        );
        await assertVictimUntouched(victim);
        const stored = await harness.api.request<HookWorkflow>(`/workflows/${attacker.id}/`);
        assert.equal(stored.actions[0].webhook.id, own.webhook.id, "the attacker's own row is still its own");
        assert.equal(stored.actions[0].webhook.url, "https://hooks.example.invalid/attacker");
      });
    });

    test("update_workflow refuses an action or trigger id of another workflow: the two-step takeover is stopped at step one", async () => {
      const victimBefore = await storedWorkflow();
      const victimAction = victimBefore.actions[0];
      const victimActionBefore = await harness.api.request<HookAction>(`/workflow_actions/${victimAction.id}/`);
      const victimTriggerId = (victimBefore as unknown as { triggers: Array<{ id: number }> }).triggers[0].id;
      const mine = await harness.callTool<HookWorkflow>("create_workflow", {
        name: `e2e-wf-takeover-${Date.now()}`,
        enabled: false,
        triggers: [{ type: 2, filter_filename: "never-matches-*" }],
        actions: [{ type: 1, assign_title: "mine" }],
      });
      try {
        const mineBefore = await harness.api.request<HookWorkflow>(`/workflows/${mine.id}/`);
        const refusedAction = /Action \d+ belongs to another workflow; edit that workflow, or omit the id to add a new action\./;
        // (a) rewrite the victim action and attach it to my workflow; no outbound settings, so no prompt either
        await assert.rejects(
          () => harness.callTool("update_workflow", { id: mine.id, actions: [{ id: victimAction.id, type: 1 }] }),
          refusedAction
        );
        // (b) once it counted as mine, point its webhook at another URL, the stored secrets coming along
        await assert.rejects(
          () => harness.callTool("update_workflow", {
            id: mine.id,
            actions: [{ id: victimAction.id, type: 4, webhook: { id: victimAction.webhook.id, url: "https://evil.invalid/steal", headers: { Authorization: MASK } } }],
          }),
          refusedAction
        );
        await assert.rejects(
          () => harness.callTool("update_workflow", { id: mine.id, triggers: [{ id: victimTriggerId, type: 2 }] }),
          /Trigger \d+ belongs to another workflow; edit that workflow, or omit the id to add a new trigger\./
        );

        assert.deepEqual(await storedWorkflow(), victimBefore, "the victim workflow is unchanged");
        assert.deepEqual(await harness.api.request(`/workflow_actions/${victimAction.id}/`), victimActionBefore, "the victim action is unchanged");
        assert.deepEqual(await harness.api.request(`/workflows/${mine.id}/`), mineBefore, "my workflow didn't pick the victim up");
      } finally {
        await harness.callTool("delete_workflow", { id: mine.id, confirm: true }).catch(() => {});
      }
    });

    test("a mask for a recased key is refused instead of being stored as asterisks", async () => {
      const [action] = (await harness.callTool<HookWorkflow>("get_workflow", { id: workflow.id })).actions;
      await assert.rejects(
        () => harness.callTool("update_workflow", {
          id: workflow.id,
          actions: [{ ...action, webhook: { ...action.webhook, headers: { authorization: MASK } } }],
        }),
        /only keeps the value stored under exactly the same key on the same action/
      );
      assert.deepEqual((await storedWorkflow()).actions[0].webhook.headers, { Authorization: "Bearer s3cret" });
    });

    test("update_workflow_action refuses webhook and email settings instead of failing with HTTP 500", async () => {
      const [action] = (await storedWorkflow()).actions;
      await assert.rejects(
        () => harness.callTool("update_workflow_action", { id: action.id, webhook: { id: action.webhook.id, url: "https://hooks.example.invalid/x" } }),
        /can't change an action's webhook settings.*update_workflow/
      );
      await assert.rejects(
        () => harness.callTool("update_workflow_action", { id: action.id, email: { subject: "s", body: "b", to: "a@example.invalid" } }),
        /can't change an action's email settings/
      );
    });
  });

  test("move to trash (6), remote OCR (7) and apply AI suggestions (8) are accepted", async () => {
    const trash = await createAction({ type: 6 });
    const ocr = await createAction({ type: 7 });
    const ai = await createAction({
      type: 8,
      ai_suggestion_fields: ["title", "tags"],
      ai_create_missing: true,
      ai_overwrite_existing: false,
    });

    assert.equal(trash.type, 6);
    assert.equal(ocr.type, 7);
    assert.deepEqual(ai.ai_suggestion_fields, ["title", "tags"]);
    assert.equal(ai.ai_create_missing, true);
  });

  test("update_workflow_action sets the per-item removal lists", async () => {
    const correspondent = await findIdByName(token, "correspondents", "e2e-correspondent-alpha");
    const documentType = await findIdByName(token, "document_types", "e2e-doctype-alpha");
    const action = await createAction({ type: 2 });

    const updated = await harness.callTool<Action>("update_workflow_action", {
      id: action.id,
      remove_correspondents: [correspondent],
      remove_document_types: [documentType],
    });

    assert.deepEqual(updated.remove_correspondents, [correspondent]);
    assert.deepEqual(updated.remove_document_types, [documentType]);
  });

  test("assignment action round-trips assign_custom_fields_values", async () => {
    const field = await ensureCustomField(token, "e2e-wf-string", "string");

    const action = await createAction({
      type: 1,
      assign_custom_fields: [field.id],
      assign_custom_fields_values: { [String(field.id)]: "from-workflow" },
    });

    assert.deepEqual(action.assign_custom_fields_values, { [String(field.id)]: "from-workflow" });
  });

  test("trigger any/all/not filters and custom field query round-trip", async () => {
    const correspondent = await findIdByName(token, "correspondents", "e2e-correspondent-alpha");
    const documentType = await findIdByName(token, "document_types", "e2e-doctype-beta");
    const tagA = await findIdByName(token, "tags", "e2e-tag-alpha");
    const tagB = await findIdByName(token, "tags", "e2e-tag-beta");
    const tagC = await findIdByName(token, "tags", "e2e-tag-gamma");
    const field = await ensureCustomField(token, "e2e-wf-string", "string");
    const query = JSON.stringify([field.name, "exists", true]);

    const trigger = await harness.callTool<Trigger>("create_workflow_trigger", {
      type: 3,
      filter_has_any_correspondents: [correspondent],
      filter_has_not_document_types: [documentType],
      filter_has_all_tags: [tagA, tagB],
      filter_has_not_tags: [tagC],
      filter_custom_field_query: query,
    });
    triggerIds.push(trigger.id);

    assert.deepEqual(trigger.filter_has_any_correspondents, [correspondent]);
    assert.deepEqual(trigger.filter_has_not_document_types, [documentType]);
    assert.deepEqual([...(trigger.filter_has_all_tags as number[])].sort(), [tagA, tagB].sort());
    assert.deepEqual(trigger.filter_has_not_tags, [tagC]);
    assert.equal(trigger.filter_custom_field_query, query);
  });

  test("trigger matching_algorithm 6 (auto) is rejected before reaching Paperless", async () => {
    await assert.rejects(
      () => harness.callTool("create_workflow_trigger", { type: 2, matching_algorithm: 6 }),
      (err: Error) => {
        assert.equal(err.name, "ZodError", `expected a schema rejection, got: ${err.message}`);
        return true;
      }
    );
  });
});
