import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { registerWorkflowTools } from "./workflows";
import { createMockApi, createMockServer, getTextContent, confirmOnly } from "./test-helpers";

const MASK = "**********";

const pwAction = { id: 7, type: 5, passwords: ["secret-one", "secret-two"] };
const workflow = { id: 3, name: "wf", triggers: [{ id: 1, type: 2 }], actions: [pwAction] };

interface Call {
  path: string;
  method: string;
  body?: Record<string, unknown>;
}

function setup(responses: Record<string, unknown>) {
  const calls: Call[] = [];
  const api = createMockApi({
    request: async (path: string, init: { method?: string; body?: string } = {}) => {
      const method = init.method ?? "GET";
      calls.push({ path, method, body: init.body ? JSON.parse(init.body) : undefined });
      const key = `${method} ${path.split("?")[0]}`;
      if (!(key in responses)) throw new Error(`unexpected ${key}`);
      return responses[key];
    },
  });
  const { server, tools } = createMockServer();
  registerWorkflowTools(server, api, confirmOnly);
  return { calls, tools };
}

describe("workflow PDF passwords are masked on read", () => {
  test("get_workflow, list_workflows, get/list_workflow_action never return the passwords", async () => {
    const page = (results: unknown[]) => ({ count: results.length, next: null, previous: null, results });
    const { tools } = setup({
      "GET /workflows/3/": workflow,
      "GET /workflows/": page([workflow]),
      "GET /workflow_actions/7/": pwAction,
      "GET /workflow_actions/": page([pwAction]),
    });

    const outputs = await Promise.all([
      tools.get("get_workflow")!.callback({ id: 3 }),
      tools.get("list_workflows")!.callback({}),
      tools.get("get_workflow_action")!.callback({ id: 7 }),
      tools.get("list_workflow_actions")!.callback({}),
    ]);

    for (const out of outputs) {
      const text = JSON.stringify(getTextContent(out));
      assert.doesNotMatch(text, /secret-/);
      assert.match(text, /\*{10}/);
    }
    assert.deepEqual(
      (getTextContent(outputs[0]) as typeof workflow).actions[0].passwords,
      [MASK, MASK]
    );
  });

  test("create/update responses are masked too", async () => {
    const { tools } = setup({
      "POST /workflows/": workflow,
      "POST /workflow_actions/": pwAction,
    });

    const created = await tools.get("create_workflow")!.callback({
      name: "wf",
      triggers: [{ type: 2 }],
      actions: [{ type: 5, passwords: ["secret-one"] }],
    });
    const action = await tools.get("create_workflow_action")!.callback({ type: 5, passwords: ["secret-one"] });

    assert.doesNotMatch(JSON.stringify(getTextContent(created)), /secret-/);
    assert.doesNotMatch(JSON.stringify(getTextContent(action)), /secret-/);
  });
});

describe("masked passwords sent back keep the stored ones", () => {
  test("update_workflow swaps an all-masked list for the stored passwords of that action", async () => {
    const { calls, tools } = setup({
      "GET /workflows/3/": workflow,
      "PATCH /workflows/3/": workflow,
    });

    await tools.get("update_workflow")!.callback({
      id: 3,
      actions: [{ id: 7, type: 5, passwords: [MASK, MASK] }],
    });

    const patch = calls.find((c) => c.method === "PATCH")!;
    assert.deepEqual(
      (patch.body!.actions as Array<{ passwords: string[] }>)[0].passwords,
      ["secret-one", "secret-two"]
    );
  });

  test("update_workflow passes real passwords through once the ids are checked against the workflow", async () => {
    const { calls, tools } = setup({ "GET /workflows/3/": workflow, "PATCH /workflows/3/": workflow });

    await tools.get("update_workflow")!.callback({
      id: 3,
      actions: [{ id: 7, type: 5, passwords: ["new-secret"] }],
    });

    assert.deepEqual(calls.map((c) => c.method), ["GET", "PATCH"]);
    assert.deepEqual((calls[1].body!.actions as Array<{ passwords: string[] }>)[0].passwords, ["new-secret"]);
  });

  test("update_workflow refuses masked passwords it cannot resolve", async () => {
    const { calls, tools } = setup({ "GET /workflows/3/": workflow });
    const tool = tools.get("update_workflow")!;

    await assert.rejects(
      () => tool.callback({ id: 3, actions: [{ type: 5, passwords: [MASK] }] }),
      /existing action/
    );
    await assert.rejects(
      () => tool.callback({ id: 3, actions: [{ id: 7, type: 5, passwords: [MASK, "new-secret"] }] }),
      /Mixing masked and real/
    );
    assert.ok(calls.every((c) => c.method === "GET"), "must not PATCH");
  });

  test("update_workflow_action swaps an all-masked list for the stored passwords", async () => {
    // Paperless re-validates type 5 on PATCH, so the passwords must be sent,
    // not just omitted.
    const { calls, tools } = setup({
      "GET /workflow_actions/7/": pwAction,
      "PATCH /workflow_actions/7/": pwAction,
    });

    await tools.get("update_workflow_action")!.callback({ id: 7, type: 5, passwords: [MASK, MASK] });

    const patch = calls.find((c) => c.method === "PATCH")!;
    assert.deepEqual(patch.body, { type: 5, passwords: ["secret-one", "secret-two"] });
  });

  test("create_workflow and create_workflow_action refuse masked passwords", async () => {
    const { calls, tools } = setup({});

    await assert.rejects(
      () =>
        tools.get("create_workflow")!.callback({
          name: "copy",
          triggers: [{ type: 2 }],
          actions: [{ type: 5, passwords: [MASK] }],
        }),
      /real passwords/
    );
    await assert.rejects(
      () => tools.get("create_workflow_action")!.callback({ type: 5, passwords: [MASK] }),
      /real passwords/
    );
    assert.equal(calls.length, 0);
  });
});

describe("trigger filter descriptions say which trigger types use them", () => {
  test("consumption-only, added/updated-only and all-type filters are labelled", () => {
    const { server, tools } = createMockServer();
    registerWorkflowTools(server, createMockApi({}), confirmOnly);
    const shape = tools.get("create_workflow_trigger")!.schema as Record<string, { description?: string }>;
    const doc = (field: string) => String(shape[field].description);

    for (const f of ["sources", "filter_path", "filter_mailrule"]) {
      assert.match(doc(f), /type 1/i, f);
    }
    for (const f of ["filter_has_tags", "filter_has_any_correspondents", "filter_custom_field_query", "matching_algorithm"]) {
      assert.match(doc(f), /types 2.5/i, f);
      assert.match(doc(f), /manual/i, f);
    }
    assert.match(doc("filter_filename"), /every trigger type/i);
    assert.match(String(shape.type.description), /5=manual/);
  });
});


const hookSettings = {
  id: 50,
  url: "https://hooks.example.net/in",
  use_params: true,
  as_json: false,
  params: { token: "param-secret" },
  headers: { Authorization: "Bearer s3cret", "X-Other": "other-secret" },
  body: "{{ title }}",
  include_document: false,
};
const hookAction = { id: 21, type: 4, webhook: hookSettings, passwords: null };
const hookWorkflow = { id: 3, name: "wf", triggers: [{ id: 1, type: 2 }], actions: [hookAction] };
const emailSettings = { id: 60, subject: "s", body: "b", to: "a@example.com", include_document: true };
const emailAction = { id: 24, type: 3, email: emailSettings, passwords: null };

describe("webhook header and param values are masked on read", () => {
  test("every tool that returns workflow actions masks them, keeping keys, url and body", async () => {
    const page = (results: unknown[]) => ({ count: results.length, next: null, previous: null, results });
    const { tools } = setup({
      "GET /workflows/3/": hookWorkflow,
      "GET /workflows/": page([hookWorkflow]),
      "GET /workflow_actions/21/": hookAction,
      "GET /workflow_actions/": page([hookAction]),
    });

    const outputs = await Promise.all([
      tools.get("get_workflow")!.callback({ id: 3 }),
      tools.get("list_workflows")!.callback({}),
      tools.get("get_workflow_action")!.callback({ id: 21 }),
      tools.get("list_workflow_actions")!.callback({}),
    ]);

    for (const out of outputs) {
      const text = JSON.stringify(getTextContent(out));
      assert.doesNotMatch(text, /s3cret|other-secret|param-secret/);
    }
    const webhook = (getTextContent(outputs[2]) as typeof hookAction).webhook;
    assert.deepEqual(webhook.headers, { Authorization: MASK, "X-Other": MASK });
    assert.deepEqual(webhook.params, { token: MASK });
    assert.equal(webhook.url, hookSettings.url);
    assert.equal(webhook.body, hookSettings.body);
    assert.equal(webhook.id, 50);
  });

  test("a webhook without headers or params, and other action types, pass through", async () => {
    const bare = { id: 22, type: 4, webhook: { ...hookSettings, headers: null, params: null }, passwords: null };
    const { tools } = setup({ "GET /workflow_actions/22/": bare, "GET /workflow_actions/24/": emailAction });
    assert.deepEqual(getTextContent(await tools.get("get_workflow_action")!.callback({ id: 22 })), bare);
    assert.deepEqual(getTextContent(await tools.get("get_workflow_action")!.callback({ id: 24 })), emailAction);
  });

  test("the read tools say header and param values come back masked", () => {
    const { tools } = setup({});
    for (const name of ["get_workflow", "list_workflows", "get_workflow_action", "list_workflow_actions"]) {
      assert.match(tools.get(name)!.description, /Webhook header and param values come back masked \(\*{10}\); sending the mask back keeps the stored value\./, name);
    }
  });

  test("update_workflow's description says what a replaced list does", () => {
    const { tools } = setup({});
    assert.match(tools.get("update_workflow")!.description, /Triggers and actions not included are deleted\./);
  });
});

describe("masked webhook values can't be copied into a new action", () => {
  const masked = { url: "https://hooks.example.net/in", headers: { Authorization: MASK } };

  test("create_workflow and create_workflow_action refuse them, before any call", async () => {
    const { calls, tools } = setup({});
    await assert.rejects(
      () => tools.get("create_workflow")!.callback({ name: "copy", triggers: [{ type: 2 }], actions: [{ type: 4, webhook: masked }] }),
      /only keeps the value stored under exactly the same key on the same action/
    );
    await assert.rejects(
      () => tools.get("create_workflow_action")!.callback({ type: 4, webhook: { url: "https://x.example", params: { k: MASK } } }),
      /only keeps the value stored under exactly the same key on the same action/
    );
    assert.equal(calls.length, 0);
  });

  test("update_workflow refuses them on an action that isn't stored in the workflow", async () => {
    const { calls, tools } = setup({ "GET /workflows/3/": hookWorkflow });
    await assert.rejects(
      () => tools.get("update_workflow")!.callback({ id: 3, actions: [hookAction, { type: 4, webhook: masked }] }),
      /only keeps the value stored under exactly the same key on the same action/
    );
    assert.ok(calls.every((c) => c.method === "GET"), "must not PATCH");
  });
});

describe("update_workflow keeps the settings row it updates", () => {
  test("a webhook or email object without the stored id is refused: Paperless would create a fresh row of defaults", async () => {
    const { calls, tools } = setup({ "GET /workflows/3/": { ...hookWorkflow, actions: [hookAction, emailAction] } });
    const { id: _hookId, ...hookWithoutId } = hookSettings;
    const { id: _mailId, ...mailWithoutId } = emailSettings;

    await assert.rejects(
      () => tools.get("update_workflow")!.callback({ id: 3, actions: [{ id: 21, type: 4, webhook: hookWithoutId }, emailAction] }),
      /webhook settings of action 21 must include their id \(50\)/
    );
    await assert.rejects(
      () => tools.get("update_workflow")!.callback({ id: 3, actions: [hookAction, { id: 24, type: 3, email: mailWithoutId }] }),
      /email settings of action 24 must include their id \(60\)/
    );
    assert.ok(calls.every((c) => c.method === "GET"), "must not PATCH");
  });

  test("with the id, or for an action that has no such settings yet, it goes through", async () => {
    const assign = { id: 22, type: 1, assign_tags: [1] };
    const { calls, tools } = setup({
      "GET /workflows/3/": { ...hookWorkflow, actions: [hookAction, assign] },
      "PATCH /workflows/3/": hookWorkflow,
    });
    const { id: _id, ...hookWithoutId } = hookSettings;
    await tools.get("update_workflow")!.callback({
      id: 3,
      actions: [hookAction, { id: 22, type: 4, webhook: hookWithoutId }],
      confirm: true, // the default gate has prompts off: a new webhook needs confirm
    });
    assert.equal(calls.filter((c) => c.method === "PATCH").length, 1);
  });
});

describe("update_workflow_action refuses webhook and email settings", () => {
  // Paperless 3.5.1 answers HTTP 500 to a write of /workflow_actions/<id>/ that carries them.
  for (const [field, value] of [["webhook", { url: "https://hooks.example.net/x" }], ["email", { subject: "s", body: "b", to: "a@example.com" }]] as const) {
    test(`a ${field} object is refused up front, pointing to update_workflow`, async () => {
      const { calls, tools } = setup({});
      await assert.rejects(
        () => tools.get("update_workflow_action")!.callback({ id: 21, [field]: value }),
        (err: Error) => {
          assert.match(err.message, new RegExp(`can't change an action's ${field} settings`));
          assert.match(err.message, /update_workflow/);
          return true;
        }
      );
      assert.equal(calls.length, 0, "no read, no write");
    });
  }

  test("changing other fields still works", async () => {
    const { calls, tools } = setup({ "PATCH /workflow_actions/21/": hookAction });
    await tools.get("update_workflow_action")!.callback({ id: 21, assign_title: "x" });
    assert.equal(calls.length, 1);
  });

  test("the description says so", () => {
    const { tools } = setup({});
    assert.match(tools.get("update_workflow_action")!.description, /can't change webhook or email settings.*update_workflow/);
  });
});

describe("update_workflow only touches this workflow's own actions and triggers", () => {
  // Paperless runs update_or_create(id=...) on whatever id it is given, and actions and triggers can be
  // shared between workflows: an id from another workflow would rewrite it there (and attach it here).
  const own = { id: 3, name: "wf", triggers: [{ id: 1, type: 2 }], actions: [{ id: 22, type: 1, assign_tags: [1] }] };

  test("an action id that isn't in the workflow is refused even when the action isn't outbound, before any write", async () => {
    const { calls, tools } = setup({ "GET /workflows/3/": own });
    await assert.rejects(
      () => tools.get("update_workflow")!.callback({ id: 3, actions: [{ id: 99, type: 1 }] }),
      (err: Error) => {
        assert.equal(err.message, "Action 99 belongs to another workflow; edit that workflow, or omit the id to add a new action.");
        return true;
      }
    );
    assert.deepEqual(calls.map((c) => c.method), ["GET"]);
  });

  test("a trigger id that isn't in the workflow is refused before any write", async () => {
    const { calls, tools } = setup({ "GET /workflows/3/": own });
    await assert.rejects(
      () => tools.get("update_workflow")!.callback({ id: 3, triggers: [{ id: 55, type: 2 }] }),
      (err: Error) => {
        assert.equal(err.message, "Trigger 55 belongs to another workflow; edit that workflow, or omit the id to add a new trigger.");
        return true;
      }
    );
    assert.deepEqual(calls.map((c) => c.method), ["GET"]);
  });

  test("the workflow's own ids, and items without an id, go through; a call without ids reads nothing", async () => {
    const { calls, tools } = setup({ "GET /workflows/3/": own, "PATCH /workflows/3/": own });
    await tools.get("update_workflow")!.callback({
      id: 3,
      triggers: [{ id: 1, type: 2 }, { type: 2 }],
      // Actions that don't ask: a trash (type 6) or permission action would.
      actions: [{ id: 22, type: 1 }, { type: 2, remove_all_tags: true }],
    });
    assert.deepEqual(calls.map((c) => c.method), ["GET", "PATCH"]);

    const plain = setup({ "PATCH /workflows/3/": own });
    await plain.tools.get("update_workflow")!.callback({ id: 3, name: "renamed", actions: [{ type: 2, remove_all_tags: true }] });
    assert.deepEqual(plain.calls.map((c) => c.method), ["PATCH"]);
  });
});

describe("create_workflow ignores action and trigger ids, through the real input schema", () => {
  test("ids sent for new triggers and actions never reach Paperless", async () => {
    const { createServer } = await import("../server");
    const { Client } = await import("@modelcontextprotocol/client");
    const { InMemoryTransport } = await import("@modelcontextprotocol/server");
    const bodies: unknown[] = [];
    const server = createServer(
      createMockApi({
        request: async (_path: string, init: { body?: string } = {}) => {
          bodies.push(JSON.parse(init.body!));
          return { id: 1, triggers: [], actions: [] };
        },
      }),
      undefined,
      { approval: "off" }
    );
    const client = new Client({ name: "t", version: "0" }, { capabilities: {} });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    await client.connect(clientSide);
    try {
      await client.callTool({
        name: "create_workflow",
        arguments: { name: "copy", triggers: [{ id: 5, type: 2 }], actions: [{ id: 21, type: 1, assign_tags: [1] }] },
      });
    } finally {
      await client.close();
    }
    assert.equal(bodies.length, 1);
    const sent = bodies[0] as { triggers: object[]; actions: object[] };
    assert.ok(!("id" in sent.triggers[0]) && !("id" in sent.actions[0]), JSON.stringify(sent));
  });
});
