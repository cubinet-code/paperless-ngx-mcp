import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { createServer } from "./server";
import { createMockApi } from "./tools/test-helpers";

describe("createServer limits", () => {
  test("a tool call with more than 10,000 argument elements is refused before the tool runs", async () => {
    let listed = 0;
    const api = createMockApi({
      getTags: async () => {
        listed++;
        return { count: 0, next: null, previous: null, results: [] };
      },
    });
    const server = createServer(api, undefined);
    const client = new Client({ name: "limits-test", version: "0" }, { capabilities: {} });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    await client.connect(clientSide);
    try {
      // An unknown key is stripped by the schema, so only the element limit can refuse this.
      const message = await client
        .callTool({ name: "list_tags", arguments: { junk: new Array(10_001).fill(0) } })
        .then(
          (result) => JSON.stringify(result),
          (err: Error) => err.message
        );
      assert.match(message, /more than the maximum of 10000 elements/);
      assert.equal(listed, 0, "the tool must not run");

      const ok = await client.callTool({ name: "list_tags", arguments: { junk: new Array(100).fill(0) } });
      assert.equal(ok.isError, undefined, JSON.stringify(ok));
    } finally {
      await client.close();
    }
  });
});
