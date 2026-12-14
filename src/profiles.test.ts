import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, type CallToolResult } from "@modelcontextprotocol/server";
import { z, type ZodRawShape } from "zod";
import type { ApprovalGate } from "./approval";
import { ORGANIZE_BULK_METHODS, parseProfile, TOOL_PROFILES, type Profile } from "./profiles";
import { createServer } from "./server";
import { registerDocumentTools } from "./tools/documents";
import { createMockApi, createMockServer } from "./tools/test-helpers";

const RANK: Record<Profile, number> = { read: 0, organize: 1, full: 2 };
const namesUpTo = (profile: Profile) =>
  Object.entries(TOOL_PROFILES)
    .filter(([, min]) => RANK[min] <= RANK[profile])
    .map(([name]) => name)
    .sort();

async function connect(profile?: Profile, elicit?: () => never) {
  const server = createServer(createMockApi(), undefined, { profile });
  const client = new Client({ name: "profile-test", version: "0" }, { capabilities: elicit ? { elicitation: { form: {} } } : {} });
  if (elicit) client.setRequestHandler("elicitation/create", async () => elicit());
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  return client;
}

const toolsOf = async (profile?: Profile) => {
  const client = await connect(profile);
  try {
    return (await client.listTools()).tools;
  } finally {
    await client.close();
  }
};

describe("parseProfile", () => {
  test("unset means full; the three names are accepted", () => {
    assert.equal(parseProfile(undefined), "full");
    for (const p of ["read", "organize", "full"] as const) assert.equal(parseProfile(p), p);
  });

  test("case and surrounding spaces don't matter (Claude Desktop fields are free text); blank means unset", () => {
    assert.equal(parseProfile(" Read "), "read");
    assert.equal(parseProfile("ORGANIZE\n"), "organize");
    assert.equal(parseProfile("FULL"), "full");
    assert.equal(parseProfile("  "), "full");
  });

  test("anything else is refused with the valid values listed", () => {
    for (const bad of ["admin", "re ad", "write"]) {
      assert.throws(() => parseProfile(bad), /PAPERLESS_PROFILE \/ --profile.*"read", "organize" or "full"/);
    }
  });
});

describe("tool profiles", () => {
  test("every registered tool has exactly one profile", async () => {
    const registered = (await toolsOf("full")).map((t) => t.name).sort();
    assert.deepEqual(registered, Object.keys(TOOL_PROFILES).sort());
  });

  test("read profile registers only read tools", async () => {
    const tools = await toolsOf("read");
    assert.deepEqual(tools.map((t) => t.name).sort(), namesUpTo("read"));
    for (const tool of tools) {
      assert.equal(tool.annotations?.readOnlyHint, true, `${tool.name} is in read but isn't annotated read-only`);
    }
  });

  test("organize registers read plus organize tools, and full registers everything", async () => {
    assert.deepEqual((await toolsOf("organize")).map((t) => t.name).sort(), namesUpTo("organize"));
    assert.deepEqual((await toolsOf()).map((t) => t.name).sort(), namesUpTo("full"));
  });

  test("the read and organize tiers are exactly these tools", () => {
    const tier = (profile: Profile) =>
      Object.entries(TOOL_PROFILES)
        .filter(([, min]) => min === profile)
        .map(([name]) => name)
        .sort();
    assert.deepEqual(tier("read"), [
      "download_document", "download_documents_bulk", "get_correspondent", "get_custom_field", "get_document",
      "get_document_content", "get_document_history", "get_document_metadata", "get_document_page_image", "get_document_preview",
      "get_document_suggestions", "get_document_thumbnail", "get_document_type", "get_filing_options",
      "get_mail_account", "get_mail_rule", "get_next_asn", "get_ocr_template", "get_release_notes", "get_saved_view", "get_share_link",
      "get_share_link_bundle", "get_statistics", "get_storage_path", "get_system_status", "get_tag",
      "get_task_status_counts", "get_task_summary", "get_workflow", "get_workflow_action",
      "get_workflow_trigger", "list_active_tasks", "list_correspondents", "list_custom_fields",
      "list_document_notes", "list_document_share_links", "list_document_types", "list_documents",
      "list_mail_accounts", "list_mail_rules", "list_ocr_templates", "list_saved_views", "list_share_link_bundles",
      "list_share_links", "list_storage_paths", "list_tags", "list_tasks", "list_trash",
      "list_workflow_actions", "list_workflow_triggers", "list_workflows", "search_autocomplete",
      "search_documents", "test_ocr_template_zone", "test_storage_path",
    ]);
    assert.deepEqual(tier("organize"), [
      "acknowledge_tasks", "create_correspondent", "create_custom_field", "create_document_note",
      "create_document_type", "create_ocr_template", "create_saved_view", "create_storage_path", "create_tag", "edit_documents_bulk",
      "merge_documents_as_versions", "post_document", "restore_from_trash", "run_zone_ocr", "update_correspondent",
      "update_custom_field", "update_document", "update_document_type", "update_document_version",
      "update_ocr_template", "update_saved_view", "update_storage_path", "update_tag", "upload_document_version",
    ]);
  });

  test("the spec's placements hold", () => {
    const expect: Record<string, Profile> = {
      get_filing_options: "read",
      test_storage_path: "read",
      download_documents_bulk: "read",
      get_document_suggestions: "read",
      update_document: "organize",
      post_document: "organize",
      create_document_note: "organize",
      restore_from_trash: "organize",
      acknowledge_tasks: "organize",
      edit_documents_bulk: "organize",
      email_document: "full",
      get_document_ai_suggestions: "full",
      create_share_link: "full",
      create_workflow: "full",
      test_mail_account: "full",
      process_mail_account: "full",
      delete_document_note: "full",
      delete_tag: "full",
      empty_trash: "full",
      edit_tags_bulk: "full",
    };
    for (const [name, profile] of Object.entries(expect)) assert.equal(TOOL_PROFILES[name], profile, name);
  });
});

describe("organize limits on documents tools", () => {
  const FULL_ONLY_METHODS = [
    "set_permissions", "delete", "merge", "split", "delete_pages", "edit_pdf", "remove_password", "run_workflow",
  ];

  function setup(profile: Profile) {
    const asked: unknown[] = [];
    const gate: ApprovalGate = async (_ctx, request) => {
      asked.push(request);
      return "approved";
    };
    const writes: unknown[] = [];
    // Every other API call throws "not mocked": a refusal that read anything first would show.
    const api = createMockApi({
      bulkEditDocuments: async (...args: unknown[]) => {
        writes.push(args);
        return { result: "OK" };
      },
      updateDocument: async (id: number, data: unknown) => {
        writes.push([id, data]);
        return { id, ...(data as object) };
      },
    });
    const { server, tools } = createMockServer();
    registerDocumentTools(server, api, undefined, gate, profile);
    const call = (name: string, args: Record<string, unknown>) => {
      const tool = tools.get(name)!;
      return tool.callback(z.object(tool.schema as ZodRawShape).parse(args), {} as never);
    };
    return { call, asked, writes };
  }

  test("the organize list is exactly the spec's", () => {
    assert.deepEqual(
      [...ORGANIZE_BULK_METHODS].sort(),
      ["add_tag", "modify_custom_fields", "modify_tags", "remove_tag", "reprocess", "rotate", "set_correspondent", "set_document_type", "set_storage_path"].sort()
    );
  });

  test("organize refuses full-only bulk methods with a message naming PAPERLESS_PROFILE", async () => {
    const { call, asked, writes } = setup("organize");
    for (const method of FULL_ONLY_METHODS) {
      await assert.rejects(
        call("edit_documents_bulk", { method, documents: [1], confirm: true }),
        /PAPERLESS_PROFILE=full/,
        method
      );
    }
    assert.deepEqual(writes, []);
    assert.deepEqual(asked, []);
  });

  test("organize refuses reprocess with remote_ocr, but allows plain reprocess", async () => {
    const { call, writes } = setup("organize");
    await assert.rejects(call("edit_documents_bulk", { method: "reprocess", documents: [1], remote_ocr: true }), /PAPERLESS_PROFILE=full/);
    assert.deepEqual(writes, []);
    // remote_ocr: false is not a use of the remote engine.
    await assert.doesNotReject(call("edit_documents_bulk", { method: "reprocess", documents: [1], remote_ocr: false }));
    assert.equal(writes.length, 1);
  });

  test("organize allows every method on its list", async () => {
    const { call, writes } = setup("organize");
    const own: Record<string, Record<string, unknown>> = {
      set_correspondent: { correspondent: 2 },
      set_document_type: { document_type: 2 },
      set_storage_path: { storage_path: 2 },
      add_tag: { tag: 2 },
      remove_tag: { tag: 2 },
      modify_tags: { add_tags: [1] },
      modify_custom_fields: { remove_custom_fields: [1] },
      rotate: { degrees: 90 },
      reprocess: {},
    };
    assert.deepEqual(Object.keys(own).sort(), [...ORGANIZE_BULK_METHODS].sort());
    for (const method of ORGANIZE_BULK_METHODS) {
      await call("edit_documents_bulk", { method, documents: [1], ...own[method] });
    }
    assert.equal(writes.length, ORGANIZE_BULK_METHODS.length);
  });

  test("organize refuses fields that belong to other methods, naming the field", async () => {
    const { call, asked, writes } = setup("organize");
    const strays: Array<[string, Record<string, unknown>]> = [
      ["set_permissions", { set_permissions: { view: { users: [1], groups: [] }, change: { users: [], groups: [] } } }],
      ["owner", { owner: 5 }],
      ["owner", { owner: null }],
      ["merge", { merge: true }],
      ["workflow", { workflow: 3 }],
      ["password", { password: "x" }],
      ["update_document", { update_document: true }],
      ["delete_originals", { delete_originals: true }],
      ["delete_original", { delete_original: true }],
      ["pages", { pages: "1" }],
      ["operations", { operations: [{ page: 1 }] }],
      ["metadata_document_id", { metadata_document_id: 2 }],
    ];
    for (const [field, extra] of strays) {
      await assert.rejects(
        call("edit_documents_bulk", { method: "add_tag", documents: [1], tag: 2, ...extra }),
        (err: Error) => err.message.includes(`'${field}'`) && /PAPERLESS_PROFILE=full/.test(err.message),
        field
      );
    }
    assert.deepEqual(writes, []);
    assert.deepEqual(asked, []);
  });

  test("organize sends only the chosen method's own fields", async () => {
    const { call, writes } = setup("organize");
    await call("edit_documents_bulk", { method: "add_tag", documents: [1], tag: 2 });
    await call("edit_documents_bulk", { method: "modify_tags", documents: [1], excluded_documents: [4], add_tags: [1], remove_tags: [2], confirm: true });
    await call("edit_documents_bulk", { method: "modify_custom_fields", documents: [1], add_custom_fields: [{ field: 1, value: "x" }], remove_custom_fields: [2] });
    await call("edit_documents_bulk", { method: "rotate", documents: [1], degrees: 90 });
    await call("edit_documents_bulk", { method: "reprocess", documents: [1], remote_ocr: false });
    assert.deepEqual(
      writes.map((w) => (w as unknown[]).slice(1)),
      [
        ["add_tag", { tag: 2 }],
        ["modify_tags", { add_tags: [1], remove_tags: [2] }],
        ["modify_custom_fields", { add_custom_fields: { 1: "x" }, remove_custom_fields: [2] }],
        ["rotate", { degrees: 90 }],
        ["reprocess", { remote_ocr: false }],
      ]
    );
  });

  test("full still sends every field it is given", async () => {
    const { call, writes } = setup("full");
    await call("edit_documents_bulk", { method: "add_tag", documents: [1], tag: 2, owner: 5 });
    assert.deepEqual((writes[0] as unknown[])[2], { tag: 2, owner: 5 });
  });

  test("full still allows every method", async () => {
    const { call, writes } = setup("full");
    await call("edit_documents_bulk", { method: "merge", documents: [1, 2] });
    assert.equal(writes.length, 1);
  });

  test("organize refuses update_document with owner (even null), and allows other fields", async () => {
    const { call, asked, writes } = setup("organize");
    await assert.rejects(call("update_document", { id: 1, owner: 5 }), /PAPERLESS_PROFILE=full/);
    await assert.rejects(call("update_document", { id: 1, owner: null }), /PAPERLESS_PROFILE=full/);
    assert.deepEqual(writes, []);
    assert.deepEqual(asked, []);
    await call("update_document", { id: 1, title: "New" });
    assert.deepEqual(writes, [[1, { title: "New" }]]);
  });

  test("a profile refusal comes before the approval prompt", async () => {
    const prompts: string[] = [];
    const server = createServer(createMockApi(), undefined, { profile: "organize" });
    const client = new Client({ name: "profile-test", version: "0" }, { capabilities: { elicitation: { form: {} } } });
    client.setRequestHandler("elicitation/create", async (request) => {
      prompts.push((request.params as { message: string }).message);
      return { action: "accept", content: { approve: true } };
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    await client.connect(clientSide);
    try {
      for (const [name, args] of [
        ["edit_documents_bulk", { method: "delete", documents: [7], confirm: true }],
        ["edit_documents_bulk", { method: "run_workflow", documents: [7], workflow: 3 }],
        ["update_document", { id: 7, owner: 9 }],
      ] as const) {
        const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
        assert.equal(result.isError, true, name);
        assert.match(JSON.stringify(result.content), /PAPERLESS_PROFILE=full/, name);
      }
      // Tools above the profile aren't there to call at all.
      await assert.rejects(client.callTool({ name: "email_document", arguments: { id: 7, addresses: "a@example.com", subject: "s", message: "m" } }));
      assert.deepEqual(prompts, []);
    } finally {
      await client.close();
    }
  });

  test("the server instructions state the profile", async () => {
    for (const profile of ["read", "organize", "full"] as const) {
      const client = await connect(profile);
      try {
        assert.match(client.getInstructions() ?? "", new RegExp(`access profile is "${profile}"`));
      } finally {
        await client.close();
      }
    }
  });
});
