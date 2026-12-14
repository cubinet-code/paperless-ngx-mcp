import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { registerDocumentTools } from "./documents";
import {
  createMockServer,
  createMockApi,
  getTextContent,
  confirmOnly,
} from "./test-helpers";

function getZodSchemaShape(toolSchema: unknown): z.ZodObject<z.ZodRawShape> {
  return z.object(toolSchema as z.ZodRawShape);
}

interface BulkEditCall {
  documents: number[];
  method: string;
  parameters: Record<string, unknown>;
  selectAll?: Record<string, unknown>;
}

function bulkEditCapture(matchCount = 2): {
  calls: BulkEditCall[];
  previews: string[];
  api: ReturnType<typeof createMockApi>;
} {
  const calls: BulkEditCall[] = [];
  const previews: string[] = [];
  const api = createMockApi({
    getDocuments: async (query: string) => {
      previews.push(query);
      return { count: matchCount, next: null, previous: null, results: [] };
    },
    bulkEditDocuments: async (
      documents: number[],
      method: string,
      parameters: Record<string, unknown>,
      selectAll?: Record<string, unknown>
    ) => {
      calls.push({ documents, method, parameters, selectAll });
      return { result: "OK" };
    },
  });
  return { calls, previews, api };
}

describe("edit_documents_bulk — modify_custom_fields", () => {
  test("translates [{field, value}] array to upstream {id: value} dict and forwards remove_custom_fields", async () => {
    const { calls, api } = bulkEditCapture();
    const { server, tools } = createMockServer();
    registerDocumentTools(server, api, undefined, confirmOnly);

    await tools.get("edit_documents_bulk")!.callback({
      documents: [1, 2],
      method: "modify_custom_fields",
      add_custom_fields: [
        { field: 5, value: "hello" },
        { field: 7, value: 42 },
      ],
      remove_custom_fields: [9, 10],
    });

    assert.equal(calls.length, 1);
    const params = calls[0].parameters;
    assert.deepEqual(
      params.add_custom_fields,
      { "5": "hello", "7": 42 },
      "add_custom_fields must be a {id: value} dict on the wire"
    );
    assert.deepEqual(params.remove_custom_fields, [9, 10]);
    assert.ok(
      !("assign_custom_fields" in params),
      "must not emit legacy assign_custom_fields"
    );
    assert.ok(
      !("assign_custom_fields_values" in params),
      "must not emit legacy assign_custom_fields_values"
    );
  });
});

describe("edit_documents_bulk — set_permissions", () => {
  test("schema accepts top-level set_permissions/owner/merge (not nested permissions)", () => {
    const { server, tools } = createMockServer();
    registerDocumentTools(server, createMockApi({}), undefined, confirmOnly);
    const schema = getZodSchemaShape(tools.get("edit_documents_bulk")!.schema);

    const parsed = schema.parse({
      documents: [1],
      method: "set_permissions",
      set_permissions: {
        view: { users: [1], groups: [] },
        change: { users: [], groups: [2] },
      },
      owner: 1,
      merge: true,
    });
    assert.deepEqual(parsed.set_permissions, {
      view: { users: [1], groups: [] },
      change: { users: [], groups: [2] },
    });
    assert.equal(parsed.owner, 1);
    assert.equal(parsed.merge, true);
  });

  test("body emits set_permissions, owner, and merge as siblings at parameters root", async () => {
    const { calls, api } = bulkEditCapture();
    const { server, tools } = createMockServer();
    registerDocumentTools(server, api, undefined, confirmOnly);

    await tools.get("edit_documents_bulk")!.callback({
      documents: [1, 2],
      method: "set_permissions",
      set_permissions: {
        view: { users: [1], groups: [] },
        change: { users: [], groups: [2] },
      },
      owner: 1,
      merge: true,
      // set_permissions asks for approval; with the default (prompts off) gate that means confirm.
      confirm: true,
    });

    const params = calls[0].parameters;
    assert.deepEqual(params.set_permissions, {
      view: { users: [1], groups: [] },
      change: { users: [], groups: [2] },
    });
    assert.equal(params.owner, 1);
    assert.equal(params.merge, true);
    assert.ok(
      !("permissions" in params),
      "must not wrap payload in legacy permissions object"
    );
  });

  // Paperless sets the owner only on documents without one when merging, and
  // still reports success, so the result says so.
  test("merge with an owner notes that existing owners are kept", async () => {
    const { api } = bulkEditCapture();
    const { server, tools } = createMockServer();
    registerDocumentTools(server, api, undefined, confirmOnly);
    const grants = { view: { users: [], groups: [] }, change: { users: [], groups: [] } };

    const merged = getTextContent(
        await tools.get("edit_documents_bulk")!.callback({
          documents: [1], method: "set_permissions", set_permissions: grants, owner: 3, merge: true, confirm: true,
        })
    ) as { note?: string };
    assert.match(String(merged.note), /only on documents that have no owner/);
    assert.match(String(merged.note), /merge: false/);

    const replaced = getTextContent(
        await tools.get("edit_documents_bulk")!.callback({
          documents: [1], method: "set_permissions", set_permissions: grants, owner: 3, merge: false, confirm: true,
        })
    ) as { note?: string };
    assert.equal(replaced.note, undefined);
  });

  test("descriptions say merge keeps an existing owner and that the owner is set here", () => {
    const { server, tools } = createMockServer();
    registerDocumentTools(server, createMockApi({}), undefined, confirmOnly);
    const tool = tools.get("edit_documents_bulk")!;
    const shape = tool.schema as z.ZodRawShape;

    assert.match(String(shape.merge.description), /existing owner is kept/);
    assert.doesNotMatch(String(tool.description), /or owner, use update_document/);
  });
});

describe("edit_documents_bulk — edit_pdf", () => {
  test("schema's method enum includes edit_pdf", () => {
    const { server, tools } = createMockServer();
    registerDocumentTools(server, createMockApi({}), undefined, confirmOnly);
    const schema = getZodSchemaShape(tools.get("edit_documents_bulk")!.schema);

    const parsed = schema.parse({
      documents: [42],
      method: "edit_pdf",
      operations: [{ page: 1, rotate: 90 }],
    });
    assert.equal(parsed.method, "edit_pdf");
  });

  test("body accepts edit_pdf method and forwards operations + flags", async () => {
    const { calls, api } = bulkEditCapture();
    const { server, tools } = createMockServer();
    registerDocumentTools(server, api, undefined, confirmOnly);

    await tools.get("edit_documents_bulk")!.callback({
      documents: [42],
      method: "edit_pdf",
      operations: [{ page: 1, rotate: 90 }],
      update_document: true,
      include_metadata: false,
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "edit_pdf");
    assert.deepEqual(calls[0].parameters.operations, [{ page: 1, rotate: 90 }]);
    assert.equal(calls[0].parameters.update_document, true);
    assert.equal(calls[0].parameters.include_metadata, false);
  });
});

describe("post_document — file input", () => {
  test("a path is refused without calling the API unless the operator set a file root", async () => {
    let postCalled = false;
    const api = createMockApi({
      postDocument: async () => {
        postCalled = true;
        return "1";
      },
    });
    for (const policy of [undefined, { mode: "http" as const }]) {
      const { server, tools } = createMockServer();
      registerDocumentTools(server, api, policy, confirmOnly);
      await assert.rejects(
        tools.get("post_document")!.callback({
          file: "/mnt/user-data/outputs/invoice.pdf",
          filename: "invoice.pdf",
        }),
        (err: Error) => {
          assert.match(err.message, /base64/i, "error should steer the caller toward base64 content");
          return true;
        }
      );
    }
    assert.equal(postCalled, false, "API must not be called when the path is refused");
  });

  test("file field description scopes the path option to same-machine deployments", () => {
    const api = createMockApi();
    const { server, tools } = createMockServer();
    registerDocumentTools(server, api, undefined, confirmOnly);

    const shape = tools.get("post_document")!.schema as Record<
      string,
      z.ZodTypeAny
    >;
    const fileDescription = shape.file.description ?? "";

    assert.match(
      fileDescription,
      /base64/i,
      "should present base64 as a/the primary input"
    );
    assert.match(
      fileDescription,
      /same machine|same-machine|locally|local/i,
      "should disclose that the path option only works when the server shares a filesystem"
    );
  });
});

describe("post_document — poll", () => {
  const base64 = Buffer.from("hello").toString("base64");

  test("poll:true returns the new document_id when the consumer task succeeds", async () => {
    const polled: string[] = [];
    const api = createMockApi({
      postDocument: async () => "the-task-uuid",
      request: async (pathAndQuery: string) => {
        polled.push(pathAndQuery);
        return {
          count: 1,
          next: null,
          previous: null,
          results: [
            {
              task_id: "the-task-uuid",
              status: "success",
              related_document_ids: [42],
              result_data: { document_id: 42 },
            },
          ],
        };
      },
    });
    const { server, tools } = createMockServer();
    registerDocumentTools(server, api, undefined, confirmOnly);

    const result = await tools.get("post_document")!.callback({
      file: base64,
      filename: "x.pdf",
      poll: true,
    });
    const body = getTextContent(result) as Record<string, unknown>;

    assert.equal(body.status, "success");
    assert.equal(body.document_id, 42);
    assert.equal(body.task_id, "the-task-uuid");
    assert.deepEqual(body.result, { document_id: 42 });
    assert.ok(
      polled.some((p) => p.includes("task_id=the-task-uuid")),
      "should poll /tasks/ filtered by the returned task_id"
    );
  });

  test("poll:true surfaces the consumer error when the task fails", async () => {
    const api = createMockApi({
      postDocument: async () => "fail-uuid",
      request: async () => ({
        count: 1,
        next: null,
        previous: null,
        results: [
          {
            task_id: "fail-uuid",
            status: "failure",
            result_data: "InputFileError: the file is not a valid PDF",
          },
        ],
      }),
    });
    const { server, tools } = createMockServer();
    registerDocumentTools(server, api, undefined, confirmOnly);

    const result = await tools.get("post_document")!.callback({
      file: base64,
      filename: "x.pdf",
      poll: true,
    });
    const body = getTextContent(result) as Record<string, unknown>;

    assert.equal(body.status, "failure");
    assert.match(String(body.result), /InputFileError/);
  });

  test("without poll, returns the task UUID immediately and never queries tasks", async () => {
    let requested = false;
    const api = createMockApi({
      postDocument: async () => "async-uuid",
      request: async () => {
        requested = true;
        return [];
      },
    });
    const { server, tools } = createMockServer();
    registerDocumentTools(server, api, undefined, confirmOnly);

    const result = await tools.get("post_document")!.callback({
      file: base64,
      filename: "x.pdf",
    });
    const body = getTextContent(result) as Record<string, unknown>;

    assert.equal(body.status, "async-uuid");
    assert.equal(requested, false, "must not poll when poll is not requested");
  });
});

describe("edit_documents_bulk — selection by filter", () => {
  test("all + filters is sent as a select-all selection, not as method parameters", async () => {
    const { calls, api } = bulkEditCapture();
    const { server, tools } = createMockServer();
    registerDocumentTools(server, api, undefined, confirmOnly);

    await tools.get("edit_documents_bulk")!.callback({
      all: true,
      filters: { correspondent__id: 12 },
      excluded_documents: [3],
      method: "set_correspondent",
      correspondent: 34,
    });

    assert.deepEqual(calls[0].documents, []);
    // Every value goes out as a string, like the preview's query string.
    assert.deepEqual(calls[0].selectAll, { filters: { correspondent__id: "12" }, excluded_documents: [3] });
    assert.deepEqual(calls[0].parameters, { correspondent: 34 });
  });

  test("previews the selection first and reports how many documents matched", async () => {
    const { calls, previews, api } = bulkEditCapture(7);
    const { server, tools } = createMockServer();
    registerDocumentTools(server, api, undefined, confirmOnly);

    const result = await tools.get("edit_documents_bulk")!.callback({
      all: true,
      filters: { correspondent__id: 12 },
      method: "add_tag",
      tag: 1,
    });

    const params = new URLSearchParams(previews[0].replace(/^\?/, ""));
    assert.equal(params.get("correspondent__id"), "12");
    assert.equal(params.get("page_size"), "1");
    assert.equal(calls.length, 1);
    assert.deepEqual(getTextContent(result), { result: "OK", matched_documents: 7 });
  });

  test("does not call bulk_edit when the filters match nothing", async () => {
    const { calls, api } = bulkEditCapture(0);
    const { server, tools } = createMockServer();
    registerDocumentTools(server, api, undefined, confirmOnly);

    const result = await tools.get("edit_documents_bulk")!.callback({
      all: true,
      filters: { correspondent__id: 12 },
      method: "delete",
      confirm: true,
    });

    assert.equal(calls.length, 0);
    assert.equal((getTextContent(result) as { matched_documents: number }).matched_documents, 0);
  });

  for (const key of ["tag", "correspondent", "search", "page_size"]) {
    test(`refuses filter key '${key}', which Paperless would ignore and so select every document`, async () => {
      const { calls, previews, api } = bulkEditCapture();
      const { server, tools } = createMockServer();
      registerDocumentTools(server, api, undefined, confirmOnly);

      await assert.rejects(
        () =>
          tools.get("edit_documents_bulk")!.callback({
            all: true,
            filters: { [key]: 5 },
            method: "add_tag",
            tag: 1,
          }),
        new RegExp(`'${key}'`)
      );
      assert.equal(calls.length + previews.length, 0);
    });
  }

  for (const [label, value] of [["an empty string", ""], ["a blank string", "  "], ["null", null], ["an empty array", []]] as const) {
    test(`refuses a filter whose value is ${label}, which Paperless would ignore and so select every document`, async () => {
      const { calls, previews, api } = bulkEditCapture();
      const { server, tools } = createMockServer();
      registerDocumentTools(server, api, undefined, confirmOnly);

      await assert.rejects(
        () =>
          tools.get("edit_documents_bulk")!.callback({
            all: true,
            filters: { correspondent__id: 12, tags__id__all: value },
            method: "add_tag",
            tag: 1,
          }),
        (err: Error) => {
          assert.equal(err.message, "Filter 'tags__id__all' is empty; Paperless would ignore it and change every document.");
          return true;
        }
      );
      assert.equal(calls.length + previews.length, 0);
    });
  }

  const IGNORED: Array<[string, unknown, string]> = [
    ["tags__id__all", "3,", "is not a list of ids"],
    ["tags__id__all", ",3", "is not a list of ids"],
    ["tags__id__in", "abc", "is not a list of ids"],
    ["tags__id__none", "3,,4", "is not a list of ids"],
    ["tags__id__all", "-1", "is not a list of ids"],
    ["tags__id__all", "0", "is not a list of ids"],
    ["tags__id__all", "3 4", "is not a list of ids"],
    ["correspondent__id__none", "x", "is not a list of ids"],
    ["owner__id__none", "1,", "is not a list of ids"],
    ["custom_fields__id__all", "2,", "is not a list of ids"],
    ["id__in", "1,2,", "is not a list of ids"],
    ["is_tagged", "maybe", "is not true or false"],
    ["is_in_inbox", "yes", "is not true or false"],
    ["has_custom_fields", "2", "is not true or false"],
    ["correspondent__isnull", "null", "is not true or false"],
    ["archive_serial_number__isnull", "x", "is not true or false"],
  ];
  for (const [key, value, what] of IGNORED) {
    test(`refuses ${key}=${JSON.stringify(value)}, which Paperless would ignore and so select every document`, async () => {
      const { calls, previews, api } = bulkEditCapture();
      const { server, tools } = createMockServer();
      registerDocumentTools(server, api, undefined, confirmOnly);
      await assert.rejects(
        () => tools.get("edit_documents_bulk")!.callback({ all: true, filters: { [key]: value }, method: "add_tag", tag: 1 }),
        (err: Error) => {
          assert.equal(err.message, `Filter '${key}' ${what}; Paperless would ignore it and change every document.`);
          return true;
        }
      );
      assert.equal(calls.length + previews.length, 0);
    });
  }

  for (const [key, value] of [
    ["tags__id__all", "3,4"], ["tags__id__in", 3], ["tags__id__none", "12"], ["id__in", "1,2,30"], ["custom_fields__id__in", "7"],
    ["is_tagged", true], ["is_in_inbox", "false"], ["is_in_inbox", true], ["has_custom_fields", "1"], ["correspondent__isnull", "True"], ["correspondent__id", 12],
    ["title__icontains", false], ["archive_serial_number", 0],
  ] as const) {
    test(`accepts ${key}=${JSON.stringify(value)} and sends it as the string "${String(value)}" to both the preview and the bulk call`, async () => {
      const { calls, previews, api } = bulkEditCapture();
      const { server, tools } = createMockServer();
      registerDocumentTools(server, api, undefined, confirmOnly);
      await tools.get("edit_documents_bulk")!.callback({ all: true, filters: { [key]: value }, method: "add_tag", tag: 1 });
      assert.equal(calls.length, 1);
      assert.deepEqual((calls[0].selectAll as { filters: unknown }).filters, { [key]: String(value) });
      assert.equal(new URLSearchParams(previews[0].replace(/^\?/, "")).get(key), String(value));
    });
  }

  // is_in_inbox accepts exactly "true" and "false" (probed on 3.5.1); "1" and "True" would be ignored.
  for (const value of ["1", "0", "True", "FALSE", "yes", 1]) {
    test(`refuses is_in_inbox=${JSON.stringify(value)}, which Paperless would ignore`, async () => {
      const { calls, previews, api } = bulkEditCapture();
      const { server, tools } = createMockServer();
      registerDocumentTools(server, api, undefined, confirmOnly);
      await assert.rejects(
        () => tools.get("edit_documents_bulk")!.callback({ all: true, filters: { is_in_inbox: value }, method: "add_tag", tag: 1 }),
        /Filter 'is_in_inbox' is not true or false/
      );
      assert.equal(calls.length + previews.length, 0);
    });
  }

  for (const [label, args, message] of [
    ["all without filters", { all: true, method: "delete", confirm: true }, /non-empty `filters`/],
    ["all with empty filters", { all: true, filters: {}, method: "add_tag", tag: 1 }, /non-empty `filters`/],
    ["documents and all together", { all: true, filters: { tags__id: 1 }, documents: [1], method: "add_tag", tag: 1 }, /either `documents` or `all`/],
    ["neither documents nor all", { method: "add_tag", tag: 1 }, /Pass `documents`/],
  ] as const) {
    test(`refuses ${label} without calling the API`, async () => {
      const { calls, api } = bulkEditCapture();
      const { server, tools } = createMockServer();
      registerDocumentTools(server, api, undefined, confirmOnly);

      await assert.rejects(() => tools.get("edit_documents_bulk")!.callback({ ...args }), message);
      assert.equal(calls.length, 0);
    });
  }
});

describe("edit_documents_bulk — remove_password", () => {
  test("schema's method enum includes remove_password", () => {
    const { server, tools } = createMockServer();
    registerDocumentTools(server, createMockApi({}), undefined, confirmOnly);
    const schema = getZodSchemaShape(tools.get("edit_documents_bulk")!.schema);

    const parsed = schema.parse({ documents: [7], method: "remove_password", password: "x" });
    assert.equal(parsed.method, "remove_password");
  });

  test("forwards password and the output flags as parameters", async () => {
    const { calls, api } = bulkEditCapture();
    const { server, tools } = createMockServer();
    registerDocumentTools(server, api, undefined, confirmOnly);

    const tool = tools.get("edit_documents_bulk")!;
    // Parse like the MCP SDK does, so keys missing from the schema are stripped.
    await tool.callback(
      getZodSchemaShape(tool.schema).parse({
        documents: [7],
        method: "remove_password",
        password: "s3cret",
        update_document: true,
      })
    );

    assert.equal(calls[0].method, "remove_password");
    assert.deepEqual(calls[0].parameters, { password: "s3cret", update_document: true });
  });

  test("the result explains that Paperless's OK doesn't confirm an unlock", async () => {
    // Upstream returns OK even when it skips a document (latest version not
    // encrypted) or the password is wrong — only a real unlock queues a task.
    const { api } = bulkEditCapture();
    const { server, tools } = createMockServer();
    registerDocumentTools(server, api, undefined, confirmOnly);

    const result = await tools.get("edit_documents_bulk")!.callback({
      documents: [7],
      method: "remove_password",
      password: "s3cret",
      update_document: true,
    });
    const body = getTextContent(result) as { result: string; note?: string };

    assert.equal(body.result, "OK");
    assert.match(String(body.note), /wrong password|not encrypted/);
    assert.match(String(body.note), /versions/);
  });

  test("reprocess forwards remote_ocr", async () => {
    const { calls, api } = bulkEditCapture();
    const { server, tools } = createMockServer();
    registerDocumentTools(server, api, undefined, confirmOnly);

    const tool = tools.get("edit_documents_bulk")!;
    await tool.callback(
      getZodSchemaShape(tool.schema).parse({
        documents: [7],
        method: "reprocess",
        remote_ocr: true,
      })
    );

    assert.deepEqual(calls[0].parameters, { remote_ocr: true });
  });
});

describe("list_documents — 3.2 filters", () => {
  test("forwards has_duplicates and a JSON custom_field_query", async () => {
    let calledPath = "";
    const api = createMockApi({
      getDocuments: async (query: string) => {
        calledPath = query;
        return { count: 0, next: null, previous: null, results: [] };
      },
    });
    const { server, tools } = createMockServer();
    registerDocumentTools(server, api, undefined, confirmOnly);
    const tool = tools.get("list_documents")!;

    // Parse like the MCP SDK does, so keys missing from the schema are stripped.
    await tool.callback(
      getZodSchemaShape(tool.schema).parse({
        has_duplicates: true,
        custom_field_query: '["Amount","gte",100]',
      })
    );

    const params = new URLSearchParams(calledPath.replace(/^\?/, ""));
    assert.equal(params.get("has_duplicates"), "true");
    assert.equal(params.get("custom_field_query"), '["Amount","gte",100]');
  });

  test("forwards owner and has_owner as owner__id and owner__isnull", async () => {
    const paths: string[] = [];
    const api = createMockApi({
      getDocuments: async (query: string) => {
        paths.push(query);
        return { count: 0, next: null, previous: null, results: [] };
      },
    });
    const { server, tools } = createMockServer();
    registerDocumentTools(server, api, undefined, confirmOnly);
    const tool = tools.get("list_documents")!;

    await tool.callback(getZodSchemaShape(tool.schema).parse({ owner: 3 }));
    await tool.callback(getZodSchemaShape(tool.schema).parse({ has_owner: false }));
    await tool.callback(getZodSchemaShape(tool.schema).parse({ has_owner: true }));

    const params = paths.map((p) => new URLSearchParams(p.replace(/^\?/, "")));
    assert.equal(params[0].get("owner__id"), "3");
    assert.equal(params[1].get("owner__isnull"), "true");
    assert.equal(params[2].get("owner__isnull"), "false");
    assert.equal(params[0].get("owner"), null);
    assert.equal(params[1].get("has_owner"), null);
  });

  test("custom_field_query is documented as a JSON expression", () => {
    const { server, tools } = createMockServer();
    registerDocumentTools(server, createMockApi({}), undefined, confirmOnly);
    const shape = tools.get("list_documents")!.schema as z.ZodRawShape;

    assert.match(String(shape.custom_field_query.description), /JSON expression/);
    assert.doesNotMatch(String(shape.custom_field_query.description), /custom_field_123=value/);
  });
});

describe("update_document — safe tag edits", () => {
  const doc = (tags: number[]) => ({
    id: 5,
    title: "t",
    correspondent: null,
    document_type: null,
    tags,
    custom_fields: [],
    content: "",
    notes: [],
  });
  const tagPage = {
    count: 4,
    next: null,
    previous: null,
    results: [1, 2, 3, 4].map((id) => ({ id, name: `tag-${id}` })),
  };

  function tagApi(current: number[]) {
    const patched: Array<Record<string, unknown>> = [];
    let reads = 0;
    const api = createMockApi({
      getDocument: async () => {
        reads += 1;
        return doc(current);
      },
      updateDocument: async (_id: number, data: Record<string, unknown>) => {
        patched.push(data);
        return doc((data.tags as number[]) ?? current);
      },
      getTags: async () => tagPage,
    });
    return { api, patched, reads: () => reads };
  }

  test("add_tags / remove_tags change only those tags and report the diff", async () => {
    const { api, patched } = tagApi([1, 2, 3]);
    const { server, tools } = createMockServer();
    registerDocumentTools(server, api, undefined, confirmOnly);

    const result = await tools.get("update_document")!.callback({ id: 5, add_tags: [4], remove_tags: [2] });
    const body = getTextContent(result) as { tags: Array<{ id: number }>; tag_changes: unknown };

    assert.deepEqual(patched[0].tags, [1, 3, 4]);
    assert.deepEqual(body.tag_changes, { added: [4], removed: [2] });
    assert.deepEqual(body.tags.map((t) => t.id), [1, 3, 4]);
  });

  test("replacing `tags` wholesale also reports what was removed", async () => {
    const { api } = tagApi([1, 2, 3]);
    const { server, tools } = createMockServer();
    registerDocumentTools(server, api, undefined, confirmOnly);

    const result = await tools.get("update_document")!.callback({ id: 5, tags: [3] });

    assert.deepEqual((getTextContent(result) as { tag_changes: unknown }).tag_changes, { added: [], removed: [1, 2] });
  });

  test("tags together with add_tags/remove_tags is refused before any call", async () => {
    const { api, patched, reads } = tagApi([1]);
    const { server, tools } = createMockServer();
    registerDocumentTools(server, api, undefined, confirmOnly);

    await assert.rejects(
      () => tools.get("update_document")!.callback({ id: 5, tags: [1], add_tags: [2] }),
      /either `tags`/
    );
    assert.equal(patched.length + reads(), 0);
  });

  test("an update without tag changes doesn't read the document first", async () => {
    const { api, reads } = tagApi([1]);
    const { server, tools } = createMockServer();
    registerDocumentTools(server, api, undefined, confirmOnly);

    const result = await tools.get("update_document")!.callback({ id: 5, title: "new" });

    assert.equal(reads(), 0);
    assert.equal("tag_changes" in (getTextContent(result) as object), false);
  });

  test("add_tags and remove_tags are part of the tool schema", () => {
    const { server, tools } = createMockServer();
    registerDocumentTools(server, createMockApi({}), undefined, confirmOnly);
    const parsed = getZodSchemaShape(tools.get("update_document")!.schema).parse({ id: 5, add_tags: [4], remove_tags: [2] });

    assert.deepEqual(parsed, { id: 5, add_tags: [4], remove_tags: [2] });
  });
});

describe("list_documents / get_document — ids and fields", () => {
  test("ids become id__in and fields always include id", async () => {
    let query = "";
    const api = createMockApi({
      getDocuments: async (q: string) => {
        query = q;
        return { count: 0, next: null, previous: null, results: [] };
      },
    });
    const { server, tools } = createMockServer();
    registerDocumentTools(server, api, undefined, confirmOnly);
    const tool = tools.get("list_documents")!;

    await tool.callback(getZodSchemaShape(tool.schema).parse({ ids: [3, 5], fields: ["title", "tags"] }));

    const params = new URLSearchParams(query.replace(/^\?/, ""));
    assert.equal(params.get("id__in"), "3,5");
    assert.equal(params.get("fields"), "id,title,tags");
  });

  test("a trimmed document only gets names for the fields it has", async () => {
    // getCorrespondents / getDocumentTypes / getCustomFields are not mocked,
    // so calling them would throw.
    const api = createMockApi({
      getDocuments: async () => ({
        count: 1,
        next: null,
        previous: null,
        results: [{ id: 3, title: "t", tags: [1] }],
      }),
      getTags: async () => ({ count: 1, next: null, previous: null, results: [{ id: 1, name: "Inbox" }] }),
    });
    const { server, tools } = createMockServer();
    registerDocumentTools(server, api, undefined, confirmOnly);
    const tool = tools.get("list_documents")!;

    const result = await tool.callback(getZodSchemaShape(tool.schema).parse({ fields: ["title", "tags"] }));
    const body = getTextContent(result) as { results: Array<Record<string, unknown>> };

    assert.deepEqual(body.results[0], { id: 3, title: "t", tags: [{ id: 1, name: "Inbox" }] });
  });

  test("get_document passes fields through", async () => {
    let seen: unknown;
    const api = createMockApi({
      getDocument: async (_id: number, fields?: string[]) => {
        seen = fields;
        return { id: 3, title: "t" };
      },
    });
    const { server, tools } = createMockServer();
    registerDocumentTools(server, api, undefined, confirmOnly);
    const tool = tools.get("get_document")!;

    const result = await tool.callback(getZodSchemaShape(tool.schema).parse({ id: 3, fields: ["title"] }));

    assert.deepEqual(seen, ["id", "title"]);
    assert.deepEqual(getTextContent(result), { id: 3, title: "t" });
  });
});

describe("get_document_content — partial reads", () => {
  const text = "0123456789abcdefghij";
  function contentApi() {
    const seen: unknown[] = [];
    const api = createMockApi({
      getDocument: async (_id: number, fields?: string[]) => {
        seen.push(fields);
        return { id: 9, title: "t", content: text };
      },
    });
    const { server, tools } = createMockServer();
    registerDocumentTools(server, api, undefined, confirmOnly);
    return { tool: tools.get("get_document_content")!, seen };
  }

  test("max_chars returns the start and says how much is left", async () => {
    const { tool, seen } = contentApi();

    const body = getTextContent(await tool.callback({ id: 9, max_chars: 10 }));

    assert.deepEqual(body, { id: 9, title: "t", content: "0123456789", offset: 0, total_chars: 20, truncated: true });
    assert.deepEqual(seen[0], ["id", "title", "content"]);
  });

  test("offset continues where the previous read stopped", async () => {
    const { tool } = contentApi();

    const body = getTextContent(await tool.callback({ id: 9, offset: 10, max_chars: 5 }));

    assert.deepEqual(body, { id: 9, title: "t", content: "abcde", offset: 10, total_chars: 20, truncated: true });
  });

  test("without max_chars/offset the full text comes back as before", async () => {
    const { tool } = contentApi();

    assert.deepEqual(getTextContent(await tool.callback({ id: 9 })), { id: 9, title: "t", content: text });
  });
});

describe("search_documents — modes and empty results", () => {
  function searchApi(results: unknown[] = []) {
    const calls: Array<[string, string | undefined]> = [];
    const api = createMockApi({
      searchDocuments: async (query: string, mode?: string) => {
        calls.push([query, mode]);
        return { count: results.length, next: null, previous: null, results };
      },
    });
    const { server, tools } = createMockServer();
    registerDocumentTools(server, api, undefined, confirmOnly);
    return { tool: tools.get("search_documents")!, calls };
  }

  test("mode is passed through (query by default)", async () => {
    const { tool, calls } = searchApi();
    await tool.callback({ query: "rechnung 2026" });
    await tool.callback({ query: "rechnung 2026", mode: "text" });
    await tool.callback({ query: "rechnung", mode: "title" });

    assert.deepEqual(calls, [
      ["rechnung 2026", undefined],
      ["rechnung 2026", "text"],
      ["rechnung", "title"],
    ]);
  });

  test("an empty result points at list_documents search", async () => {
    const { tool } = searchApi([]);

    const result = await tool.callback({ query: "nothing here" });
    const text = (result.content[0] as { text: string }).text;

    assert.match(text, /No documents found/);
    assert.match(text, /list_documents/);
  });

  test("the list_documents search argument explains what it matches", () => {
    const { server, tools } = createMockServer();
    registerDocumentTools(server, createMockApi({}), undefined, confirmOnly);
    const shape = tools.get("list_documents")!.schema as z.ZodRawShape;

    assert.match(String(shape.search.description), /substring/i);
    assert.match(String(shape.search.description), /search_documents/);
  });
});

describe("update_document — title vs file name", () => {
  test("the title description warns that file names are sanitised", () => {
    const { server, tools } = createMockServer();
    registerDocumentTools(server, createMockApi({}), undefined, confirmOnly);
    const shape = tools.get("update_document")!.schema as z.ZodRawShape;

    assert.match(String(shape.title.description), /archived_file_name/);
  });
});


describe("edit_documents_bulk — queued bulk tasks (Paperless 3.5+)", () => {
  function queuedApi(taskStatus: string, resultData: unknown = null) {
    const polled: string[] = [];
    const api = createMockApi({
      bulkEditDocuments: async () => ({ result: "OK", task_id: "task-1" }),
      request: async (path: string) => {
        polled.push(path);
        return {
          count: 1,
          next: null,
          previous: null,
          results: [{ task_id: "task-1", status: taskStatus, result_data: resultData }],
        };
      },
    });
    return { api, polled };
  }

  test("waits for the queued task and reports its outcome", async () => {
    const { api, polled } = queuedApi("success", { operation: "set_correspondent", document_count: 2 });
    const { server, tools } = createMockServer();
    registerDocumentTools(server, api, undefined, confirmOnly);

    const result = await tools.get("edit_documents_bulk")!.callback({
      documents: [1, 2],
      method: "set_correspondent",
      correspondent: 3,
    });

    assert.deepEqual(polled, ["/tasks/?task_id=task-1"]);
    assert.deepEqual(getTextContent(result), { result: "OK", task_id: "task-1", status: "success" });
  });

  test("a failed task is an error, not a silent OK", async () => {
    const { api } = queuedApi("failure", "Document 2 is locked");
    const { server, tools } = createMockServer();
    registerDocumentTools(server, api, undefined, confirmOnly);

    await assert.rejects(
      () =>
        tools.get("edit_documents_bulk")!.callback({
          documents: [1, 2],
          method: "set_correspondent",
          correspondent: 3,
        }),
      /failure.*Document 2 is locked/
    );
  });

  test("a task the user may not read is reported as queued, not as an error", async () => {
    // A user without the view-task permission gets 403 from /tasks/. The bulk
    // operation is already queued then, so an error would invite a retry that
    // runs it twice.
    const api = createMockApi({
      bulkEditDocuments: async () => ({ result: "OK", task_id: "task-1" }),
      request: async () => {
        throw new Error("You do not have permission to perform this action. (HTTP 403)");
      },
    });
    const { server, tools } = createMockServer();
    registerDocumentTools(server, api, undefined, confirmOnly);

    const result = getTextContent(
      await tools.get("edit_documents_bulk")!.callback({
        documents: [1],
        method: "set_correspondent",
        correspondent: 3,
      })
    ) as { result: string; task_id: string; status: string; note: string };

    assert.equal(result.task_id, "task-1");
    assert.equal(result.status, "unknown");
    assert.match(result.note, /queued/);
    assert.match(result.note, /HTTP 403/);
  });

  test("run_workflow forwards workflow and filter_documents", async () => {
    const { calls, api: bulkApi } = bulkEditCapture();
    // The workflow is read first to see whether it emails or calls webhooks; this one doesn't.
    const api = createMockApi({
      bulkEditDocuments: bulkApi.bulkEditDocuments,
      request: async (path: string) => {
        assert.equal(path, "/workflows/9/");
        return { id: 9, name: "Tagger", actions: [{ id: 1, type: 1, assign_tags: [2] }] };
      },
    });
    const { server, tools } = createMockServer();
    registerDocumentTools(server, api, undefined, confirmOnly);

    await tools.get("edit_documents_bulk")!.callback(
      getZodSchemaShape(tools.get("edit_documents_bulk")!.schema).parse({
        documents: [4],
        method: "run_workflow",
        workflow: 9,
        filter_documents: false,
      })
    );

    assert.equal(calls[0].method, "run_workflow");
    assert.deepEqual(calls[0].parameters, { workflow: 9, filter_documents: false });
  });
});
