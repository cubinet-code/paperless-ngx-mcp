import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/client";
import { CLIENT_CAPABILITIES_META_KEY, InMemoryTransport, isInputRequiredResult, type ServerContext } from "@modelcontextprotocol/server";
import { approvalStateVerify, createApprovalGate, type ApprovalGate, type ApprovalRequest } from "../approval";
import { registerSystemTools } from "./system";
import { createMockServer, createMockApi, getTextContent, confirmOnly } from "./test-helpers";

describe("delete_document tool", () => {
  test("requires confirm=true", async () => {
    const { server, tools } = createMockServer();
    const api = createMockApi({
      deleteDocument: async () => {},
    });
    registerSystemTools(server, api, confirmOnly);

    const tool = tools.get("delete_document")!;
    await assert.rejects(
      () => tool.callback({ id: 1, confirm: false }),
      (err: Error) => {
        assert.match(err.message, /[Cc]onfirmation required/);
        return true;
      }
    );
  });

  test("calls deleteDocument when confirmed", async () => {
    let deletedId: number | undefined;
    const { server, tools } = createMockServer();
    const api = createMockApi({
      deleteDocument: async (id: number) => {
        deletedId = id;
      },
    });
    registerSystemTools(server, api, confirmOnly);

    const tool = tools.get("delete_document")!;
    const result = await tool.callback({ id: 42, confirm: true });
    assert.equal(deletedId, 42);
    assert.deepEqual(getTextContent(result), { status: "deleted" });
  });
});

describe("delete_document_note tool", () => {
  test("requires confirm=true", async () => {
    const { server, tools } = createMockServer();
    const api = createMockApi();
    registerSystemTools(server, api, confirmOnly);

    const tool = tools.get("delete_document_note")!;
    await assert.rejects(
      () => tool.callback({ id: 1, note_id: 2, confirm: false }),
      (err: Error) => {
        assert.match(err.message, /[Cc]onfirmation required/);
        return true;
      }
    );
  });

  test("calls correct endpoint with path segment (not query param)", async () => {
    let calledPath: string | undefined;
    const { server, tools } = createMockServer();
    const api = createMockApi({
      request: async (path: string, opts: any) => {
        calledPath = path;
        return {};
      },
    });
    registerSystemTools(server, api, confirmOnly);

    const tool = tools.get("delete_document_note")!;
    await tool.callback({ id: 5, note_id: 10, confirm: true });

    // Should use path segment, NOT query parameter
    assert.equal(calledPath, "/documents/5/notes/10/");
    assert.ok(!calledPath!.includes("?id="), "Should not use query param for note_id");
  });
});

describe("empty_trash tool", () => {
  const DECLINED = { content: [{ type: "text" as const, text: "Not approved — nothing was changed." }] };
  const trashed = (id: number) => ({ id, title: `Trashed ${id}`, content: "long OCR text", original_file_name: `scan-${id}.pdf`, added: "2026-01-02T10:00:00Z" });

  /** A Paperless trash holding `ids`; records the empty requests and the gate's questions. */
  function setup(ids: number[], verdict: Awaited<ReturnType<ApprovalGate>> = "approved", gate?: ApprovalGate) {
    const trash = { ids: [...ids] };
    const posts: unknown[] = [];
    const requests: ApprovalRequest[] = [];
    const recording: ApprovalGate = async (_ctx, request) => {
      requests.push(request);
      return verdict;
    };
    const { server, tools } = createMockServer();
    registerSystemTools(
      server,
      createMockApi({
        request: async (path: string, init: { method?: string; body?: string } = {}) => {
          if (init.method === "POST") {
            posts.push(JSON.parse(init.body!));
            return { result: "OK" };
          }
          assert.match(path, /^\/trash\/\?/);
          const params = new URLSearchParams(path.split("?")[1]);
          const size = Number(params.get("page_size"));
          const page = Number(params.get("page") ?? 1);
          const results = trash.ids.slice((page - 1) * size, page * size).map(trashed);
          return { count: trash.ids.length, next: page * size < trash.ids.length ? "more" : null, previous: null, results };
        },
      }),
      gate ?? recording
    );
    const call = (args: Record<string, unknown>, ctx?: unknown) => tools.get("empty_trash")!.callback(args, ctx);
    return { call, posts, requests, trash, tools };
  }

  test("requires confirm=true", async () => {
    const { call, requests, posts } = setup([1]);
    await assert.rejects(() => call({ confirm: false }), /[Cc]onfirmation required/);
    assert.equal(requests.length, 0);
    assert.deepEqual(posts, []);
  });

  test("emptying the whole trash asks with the count and five titles, then deletes exactly the listed ids", async () => {
    const { call, posts, requests } = setup([1, 2, 3, 4, 5, 6, 7]);
    await call({ confirm: true });
    assert.equal(requests.length, 1);
    const summary = requests[0].summary.join("\n");
    assert.match(summary, /Permanently delete 7 documents/);
    for (const id of [1, 2, 3, 4, 5]) {
      assert.ok(summary.includes(`Document ${id}: "Trashed ${id}" (file "scan-${id}.pdf", added 2026-01-02)`), summary);
    }
    assert.ok(!summary.includes("Trashed 6"), summary);
    assert.match(summary, /and 2 more/);
    assert.deepEqual(posts, [{ action: "empty", documents: [1, 2, 3, 4, 5, 6, 7] }]);
  });

  test("named documents: uses 'empty' (not 'delete') and only those ids", async () => {
    const { call, posts, requests } = setup([1, 2, 3]);
    await call({ documents: [2, 1], confirm: true });
    assert.match(requests[0].summary.join("\n"), /Permanently delete 2 documents/);
    assert.deepEqual(posts, [{ action: "empty", documents: [1, 2] }]);
  });

  test("a named document that isn't in the trash is refused before the prompt", async () => {
    const { call, posts, requests } = setup([1]);
    await assert.rejects(() => call({ documents: [1, 99], confirm: true }), /99.*not in the trash/);
    assert.equal(requests.length, 0);
    assert.deepEqual(posts, []);
  });

  test("declined: nothing is deleted", async () => {
    const { call, posts } = setup([1, 2], DECLINED);
    assert.deepEqual(await call({ confirm: true }), DECLINED);
    assert.deepEqual(posts, []);
  });

  test("an empty trash needs no prompt and deletes nothing", async () => {
    const { call, posts, requests } = setup([]);
    const result = await call({ confirm: true });
    assert.equal(requests.length, 0);
    assert.deepEqual(posts, []);
    assert.match(JSON.stringify(result), /trash is empty/i);
  });

  test("the approving round deletes the documents the prompt counted, not those trashed since", async () => {
    const capable = { [CLIENT_CAPABILITIES_META_KEY]: { elicitation: { form: {} } } };
    const firstRound = { mcpReq: { envelope: capable, requestState: () => undefined } } as unknown as ServerContext;
    const { call, posts, trash } = setup([1, 2], "approved", createApprovalGate("ask", undefined, () => undefined));
    const prompt = (await call({ confirm: true }, firstRound)) as unknown;
    assert.ok(isInputRequiredResult(prompt));
    trash.ids.push(3, 4, 5);
    const decoded = await approvalStateVerify(prompt.requestState!, firstRound);
    await call(
      { confirm: true },
      { mcpReq: { envelope: capable, requestState: () => decoded, inputResponses: { approve: { action: "accept", content: { approve: true } } } } }
    );
    assert.deepEqual(posts, [{ action: "empty", documents: [1, 2] }]);
  });
});

describe("list_tasks tool", () => {
  const page = (results: unknown[]) => ({
    count: results.length,
    next: null,
    previous: null,
    results,
  });

  test("forwards status, task_type and trigger_source filters", async () => {
    let calledPath = "";
    const { server, tools } = createMockServer();
    const api = createMockApi({
      request: async (path: string) => {
        calledPath = path;
        return page([]);
      },
    });
    registerSystemTools(server, api, confirmOnly);

    await tools.get("list_tasks")!.callback({
      status: "success",
      task_type: "consume_file",
      trigger_source: "api_upload",
    });

    assert.ok(calledPath.includes("status=success"));
    assert.ok(calledPath.includes("task_type=consume_file"));
    assert.ok(calledPath.includes("trigger_source=api_upload"));
  });

  test("asks the server for `limit` tasks (default 25) and returns the results array", async () => {
    const paths: string[] = [];
    const tasks = [{ id: 1, task_id: "t1", status: "success" }];
    const { server, tools } = createMockServer();
    const api = createMockApi({
      request: async (path: string) => {
        paths.push(path);
        return page(tasks);
      },
    });
    registerSystemTools(server, api, confirmOnly);
    const tool = tools.get("list_tasks")!;

    const result = await tool.callback({ limit: 5 });
    await tool.callback({});

    assert.deepEqual(getTextContent(result), tasks);
    assert.ok(paths[0].includes("page_size=5"), paths[0]);
    assert.ok(paths[1].includes("page_size=25"), paths[1]);
  });

  test("task_type accepts apply_ai_suggestions and the 2.x-only filters are gone", () => {
    const { server, tools } = createMockServer();
    registerSystemTools(server, createMockApi({}), confirmOnly);
    const shape = tools.get("list_tasks")!.schema as z.ZodRawShape;

    assert.doesNotThrow(() =>
      z.object(shape).parse({ task_type: "apply_ai_suggestions" })
    );
    assert.equal("task_name" in shape, false);
    assert.equal("type" in shape, false);
  });
});


describe("task insight tools", () => {
  test("get_task_summary forwards days and task_type", async () => {
    let calledPath = "";
    const { server, tools } = createMockServer();
    registerSystemTools(server, createMockApi({
      request: async (path: string) => {
        calledPath = path;
        return [];
      },
    }), confirmOnly);

    await tools.get("get_task_summary")!.callback({ days: 7, task_type: "consume_file" });

    assert.equal(calledPath, "/tasks/summary/?days=7&task_type=consume_file");
  });
});

describe("list_trash tool", () => {
  test("leaves out document content, like list_documents", async () => {
    const { server, tools } = createMockServer();
    registerSystemTools(server, createMockApi({
      request: async () => ({
        count: 1,
        next: null,
        previous: null,
        results: [{ id: 5, title: "old scan", deleted_at: "2026-09-01", content: "x".repeat(50_000) }],
      }),
    }), confirmOnly);

    const result = await tools.get("list_trash")!.callback({});
    const body = getTextContent(result) as { count: number; results: Array<Record<string, unknown>> };

    assert.equal(body.count, 1);
    assert.deepEqual(body.results[0], { id: 5, title: "old scan", deleted_at: "2026-09-01" });
  });
});

describe("get_filing_options", () => {
  test("returns every filing object as a compact id/name map", async () => {
    const page = <T>(results: T[]) => ({ count: results.length, next: null, previous: null, results });
    const { server, tools } = createMockServer();
    registerSystemTools(server, createMockApi({
      getTags: async () => page([{ id: 2, name: "Steuer", is_inbox_tag: false, color: "#fff" }, { id: 1, name: "Neu", is_inbox_tag: true }]),
      getCorrespondents: async () => page([{ id: 7, name: "Finanzamt", match: "x" }]),
      getDocumentTypes: async () => page([{ id: 8, name: "Gutschrift" }, { id: 3, name: "Angebot" }]),
      getStoragePaths: async () => page([{ id: 1, name: "Archiv", path: "{title}" }]),
      getCustomFields: async () => page([{ id: 4, name: "Betrag", data_type: "monetary", extra_data: {} }]),
    }), confirmOnly);

    const body = getTextContent(await tools.get("get_filing_options")!.callback({}));

    assert.deepEqual(body, {
      tags: [{ id: 1, name: "Neu", is_inbox_tag: true }, { id: 2, name: "Steuer", is_inbox_tag: false }],
      correspondents: [{ id: 7, name: "Finanzamt" }],
      document_types: [{ id: 3, name: "Angebot" }, { id: 8, name: "Gutschrift" }],
      storage_paths: [{ id: 1, name: "Archiv" }],
      custom_fields: [{ id: 4, name: "Betrag", data_type: "monetary" }],
    });
  });
});

describe("get_system_status tool", () => {
  test("adds the MCP server's version, profile and approval mode to Paperless's status", async () => {
    const { server, tools } = createMockServer();
    registerSystemTools(
      server,
      createMockApi({ request: async (path: string) => (path === "/status/" ? { pngx_version: "3.5.1" } : {}) }),
      confirmOnly,
      { version: "9.9.9", profile: "organize", approval: "off" }
    );

    const result = await tools.get("get_system_status")!.callback({});

    assert.deepEqual(getTextContent(result), {
      pngx_version: "3.5.1",
      mcp_server: { version: "9.9.9", profile: "organize", approval: "off" },
    });
    assert.match(tools.get("get_system_status")!.description ?? "", /version, access profile and approval mode/);
  });

  test("createServer reports the package version and the options it was given", async () => {
    const { createServer } = await import("../server");
    const { version } = await import("../../package.json");
    const server = createServer(
      createMockApi({ request: async () => ({ pngx_version: "3.5.1" }) }),
      undefined,
      { profile: "read", approval: "off" }
    );
    const client = new Client({ name: "system-test", version: "0" }, { capabilities: {} });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    await client.connect(clientSide);
    try {
      const result = (await client.callTool({ name: "get_system_status", arguments: {} })) as { content: Array<{ text: string }> };
      assert.deepEqual(JSON.parse(result.content[0].text).mcp_server, { version, profile: "read", approval: "off" });
    } finally {
      await client.close();
    }
  });
});
