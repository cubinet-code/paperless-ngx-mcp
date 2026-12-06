import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { registerSystemTools } from "./system";
import { createMockServer, createMockApi, getTextContent } from "./test-helpers";

describe("delete_document tool", () => {
  test("requires confirm=true", async () => {
    const { server, tools } = createMockServer();
    const api = createMockApi({
      deleteDocument: async () => {},
    });
    registerSystemTools(server, api);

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
    registerSystemTools(server, api);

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
    registerSystemTools(server, api);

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
    registerSystemTools(server, api);

    const tool = tools.get("delete_document_note")!;
    await tool.callback({ id: 5, note_id: 10, confirm: true });

    // Should use path segment, NOT query parameter
    assert.equal(calledPath, "/documents/5/notes/10/");
    assert.ok(!calledPath!.includes("?id="), "Should not use query param for note_id");
  });
});

describe("empty_trash tool", () => {
  test("requires confirm=true", async () => {
    const { server, tools } = createMockServer();
    const api = createMockApi();
    registerSystemTools(server, api);

    const tool = tools.get("empty_trash")!;
    await assert.rejects(
      () => tool.callback({ confirm: false }),
      (err: Error) => {
        assert.match(err.message, /[Cc]onfirmation required/);
        return true;
      }
    );
  });

  test("uses 'empty' action (not 'delete')", async () => {
    let sentBody: any;
    const { server, tools } = createMockServer();
    const api = createMockApi({
      request: async (_path: string, opts: any) => {
        sentBody = JSON.parse(opts.body);
        return {};
      },
    });
    registerSystemTools(server, api);

    const tool = tools.get("empty_trash")!;
    await tool.callback({ documents: [1, 2], confirm: true });

    assert.equal(sentBody.action, "empty");
    assert.notEqual(sentBody.action, "delete");
  });

  test("allows omitting documents array (empty entire trash)", async () => {
    let sentBody: any;
    const { server, tools } = createMockServer();
    const api = createMockApi({
      request: async (_path: string, opts: any) => {
        sentBody = JSON.parse(opts.body);
        return {};
      },
    });
    registerSystemTools(server, api);

    const tool = tools.get("empty_trash")!;
    await tool.callback({ confirm: true });

    assert.equal(sentBody.action, "empty");
    assert.equal(sentBody.documents, undefined);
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
    registerSystemTools(server, api);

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
    registerSystemTools(server, api);
    const tool = tools.get("list_tasks")!;

    const result = await tool.callback({ limit: 5 });
    await tool.callback({});

    assert.deepEqual(getTextContent(result), tasks);
    assert.ok(paths[0].includes("page_size=5"), paths[0]);
    assert.ok(paths[1].includes("page_size=25"), paths[1]);
  });

  test("task_type accepts apply_ai_suggestions and the 2.x-only filters are gone", () => {
    const { server, tools } = createMockServer();
    registerSystemTools(server, createMockApi({}));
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
    }));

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
    }));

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
    }));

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
