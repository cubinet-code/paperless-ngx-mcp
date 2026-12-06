import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/client";
import {
  CLIENT_CAPABILITIES_META_KEY,
  InMemoryTransport,
  isInputRequiredResult,
  type CallToolResult,
  type ElicitResult,
  type InputRequiredResult,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import {
  approvalStateVerify,
  approveSelection,
  createApprovalGate,
  isApprovedSelection,
  MAX_SELECTED_IDS,
  parseApprovalMode,
  quoteUntrusted,
  type ApprovalMode,
} from "./approval";
import { createServer } from "./server";
import { createMockApi } from "./tools/test-helpers";

/** 2025-era capabilities: none. The tests that need them use the 2026 envelope instead. */
const noCapabilities = () => undefined;

const SUMMARY = 'Email document 7 "Tax return 2025" to "someone@example.com"';
const NOT_APPROVED = "Not approved — nothing was changed.";

type Elicit = (params: { message: string; requestedSchema: unknown }) => ElicitResult;

/**
 * A server built by `createServer` (so the approval settings it wires in are
 * the ones under test) plus one fake critical tool, connected in-process to a
 * real client whose elicitation answers are scripted per test.
 */
async function connect({
  mode = "ask",
  era = "2025",
  elicit,
}: {
  mode?: ApprovalMode;
  /**
   * `2025`: a 2025-era client on `server.connect` (the HTTP session path).
   * `2025-stdio` / `2026`: either era through `serveStdio`, as in production.
   */
  era?: "2025" | "2025-stdio" | "2026";
  /** How the user answers the prompt; omitted = the client can't show prompts. */
  elicit?: Elicit;
}) {
  const runs: unknown[] = [];
  const prompts: { message: string; requestedSchema: unknown }[] = [];
  const server = createServer(createMockApi(), undefined, { approval: mode });
  const gate = createApprovalGate(mode, undefined, () => server.server.getClientCapabilities());
  server.registerTool(
    "send_thing",
    {
      description: "Fake critical tool",
      inputSchema: z.object({ id: z.number(), confirm: z.boolean().optional() }),
    },
    async (args, ctx) => {
      const verdict = await gate(ctx, { tool: "send_thing", args, summary: [SUMMARY] });
      if (verdict !== "approved") return verdict;
      runs.push(args);
      return { content: [{ type: "text", text: "sent" }] };
    }
  );
  // A selection-bound tool at the cap: as many ids as one approval may carry.
  const selections = { resolved: 0, approved: [] as number[][] };
  server.registerTool(
    "send_selection",
    { description: "Fake selection-bound tool", inputSchema: z.object({ tag: z.number() }) },
    async (args, ctx) => {
      const outcome = await approveSelection(gate, ctx, {
        tool: "send_selection",
        args,
        resolve: async () => {
          selections.resolved++;
          return Array.from({ length: MAX_SELECTED_IDS }, (_, i) => i + 1);
        },
        describe: async (ids) => [`${ids.length} documents`],
      });
      if (!isApprovedSelection(outcome)) return outcome;
      selections.approved.push(outcome.ids);
      return { content: [{ type: "text", text: "sent" }] };
    }
  );

  const client = new Client(
    { name: "approval-test", version: "0" },
    {
      capabilities: elicit ? { elicitation: { form: {} } } : {},
      ...(era === "2026" ? { versionNegotiation: { mode: { pin: "2026-07-28" as const } } } : {}),
    }
  );
  if (elicit) {
    client.setRequestHandler("elicitation/create", async (request) => {
      const params = request.params as { message: string; requestedSchema: unknown };
      prompts.push(params);
      return elicit(params);
    });
  }
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  if (era === "2025") await server.connect(serverSide);
  else serveStdio(() => server, { transport: serverSide });
  await client.connect(clientSide);
  assert.equal(client.getProtocolEra(), era === "2026" ? "modern" : "legacy");

  const call = async (args: Record<string, unknown>, name = "send_thing") =>
    (await client.callTool({ name, arguments: args })) as CallToolResult;
  return { call, runs, prompts, selections, close: () => client.close() };
}

const text = (result: CallToolResult) =>
  result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");

const accept: Elicit = () => ({ action: "accept", content: { approve: true } });

describe("approval gate over a real client", () => {
  for (const era of ["2025", "2025-stdio", "2026"] as const) {
    describe(`${era}-era client`, () => {
      test("asks once and runs the tool when the user accepts", async () => {
        const { call, runs, prompts, close } = await connect({ era, elicit: accept });
        try {
          const result = await call({ id: 1 });
          assert.equal(result.isError, undefined, text(result));
          assert.equal(text(result), "sent");
          assert.equal(prompts.length, 1);
          assert.ok(prompts[0].message.includes(SUMMARY), prompts[0].message);
          assert.ok(prompts[0].message.endsWith("\n\nApprove this action?"), prompts[0].message);
          assert.deepEqual(prompts[0].requestedSchema, {
            type: "object",
            properties: { approve: { type: "boolean", title: "Approve" } },
            required: ["approve"],
          });
          assert.deepEqual(runs, [{ id: 1 }]);
        } finally {
          await close();
        }
      });

      test("a selection at the cap survives the real round trip: the approved round gets the prompt-time ids", async () => {
        const { call, selections, prompts, close } = await connect({ era, elicit: accept });
        try {
          const result = await call({ tag: 1 }, "send_selection");
          assert.equal(text(result), "sent", JSON.stringify(result).slice(0, 300));
          assert.equal(prompts.length, 1);
          assert.match(prompts[0].message, /10000 documents/);
          assert.equal(selections.resolved, 1, "the approving round didn't resolve again");
          assert.equal(selections.approved.length, 1);
          assert.equal(selections.approved[0].length, MAX_SELECTED_IDS);
          assert.equal(selections.approved[0][MAX_SELECTED_IDS - 1], MAX_SELECTED_IDS);
        } finally {
          await close();
        }
      });

      test("declined or cancelled: nothing runs and the result says so", async () => {
        const answers: Elicit[] = [
          () => ({ action: "decline" }),
          () => ({ action: "cancel" }),
          () => ({ action: "accept", content: { approve: false } }),
        ];
        for (const elicit of answers) {
          const { call, runs, prompts, close } = await connect({ era, elicit });
          try {
            const result = await call({ id: 1 });
            assert.equal(result.isError, undefined, text(result));
            assert.equal(text(result), NOT_APPROVED);
            assert.equal(prompts.length, 1, "one dialog, not a loop");
            assert.deepEqual(runs, []);
          } finally {
            await close();
          }
        }
      });

      test("client without elicitation is refused with the setting to change", async () => {
        const { call, runs, close } = await connect({ era });
        try {
          const result = await call({ id: 1 });
          assert.equal(result.isError, true);
          assert.ok(text(result).includes("PAPERLESS_APPROVAL=off"), text(result));
          assert.ok(text(result).includes("Nothing was changed."), text(result));
          assert.deepEqual(runs, []);
        } finally {
          await close();
        }
      });
    });
  }

  test("mode off requires confirm and never prompts", async () => {
    const elicit: Elicit = () => assert.fail("mode off must not prompt");
    const { call, runs, prompts, close } = await connect({ mode: "off", elicit });
    try {
      const refused = await call({ id: 1 });
      assert.equal(refused.isError, true);
      assert.match(text(refused), /confirm: true/);
      assert.match(text(refused), /not a human check/);
      assert.match(text(refused), /PAPERLESS_APPROVAL=ask/);
      const refusedFalse = await call({ id: 1, confirm: false });
      assert.equal(refusedFalse.isError, true);
      assert.deepEqual(runs, []);

      const result = await call({ id: 1, confirm: true });
      assert.equal(text(result), "sent");
      assert.deepEqual(runs, [{ id: 1, confirm: true }]);
      assert.equal(prompts.length, 0);
    } finally {
      await close();
    }
  });
});

/**
 * Replays at the gate itself: a well-behaved client never resends an old
 * requestState, so these drive the gate the way a hostile one would, with
 * state the gate really minted and the codec really verified.
 */
describe("approval state can't be replayed", () => {
  const capable = { [CLIENT_CAPABILITIES_META_KEY]: { elicitation: { form: {} } } };
  const firstRound = { mcpReq: { envelope: capable, requestState: () => undefined } } as unknown as ServerContext;
  const accepted = { approve: { action: "accept", content: { approve: true } } };

  /** Round 2 as the SDK hands it to the handler: verified state plus the user's answer. */
  async function retryWith(prompt: InputRequiredResult): Promise<ServerContext> {
    assert.ok(prompt.requestState, "the prompt carries signed state");
    const decoded = await approvalStateVerify(prompt.requestState, firstRound);
    return {
      mcpReq: { envelope: capable, requestState: () => decoded, inputResponses: accepted },
    } as unknown as ServerContext;
  }

  async function prompt(gate: ReturnType<typeof createApprovalGate>, args: unknown): Promise<InputRequiredResult> {
    const result = await gate(firstRound, { tool: "send_thing", args, summary: [SUMMARY] });
    assert.ok(isInputRequiredResult(result), "expected an approval prompt");
    return result;
  }

  test("approval state for other arguments or another token is refused", async () => {
    const gate = createApprovalGate("ask", "token-hash-a", noCapabilities);
    const retry = await retryWith(await prompt(gate, { id: 1 }));

    const otherArgs = await gate(retry, { tool: "send_thing", args: { id: 2 }, summary: [SUMMARY] });
    assert.ok(isInputRequiredResult(otherArgs), "other arguments get a fresh prompt");

    const otherTool = await gate(retry, { tool: "other_tool", args: { id: 1 }, summary: [SUMMARY] });
    assert.ok(isInputRequiredResult(otherTool), "another tool gets a fresh prompt");

    const otherToken = createApprovalGate("ask", "token-hash-b", noCapabilities);
    const fromOtherToken = await otherToken(retry, { tool: "send_thing", args: { id: 1 }, summary: [SUMMARY] });
    assert.ok(isInputRequiredResult(fromOtherToken), "another token gets a fresh prompt");

    const noToken = createApprovalGate("ask", undefined, noCapabilities);
    const fromNoToken = await noToken(retry, { tool: "send_thing", args: { id: 1 }, summary: [SUMMARY] });
    assert.ok(isInputRequiredResult(fromNoToken), "no token gets a fresh prompt");

    // The same state still approves the call it was minted for.
    assert.equal(await gate(retry, { tool: "send_thing", args: { id: 1 }, summary: [SUMMARY] }), "approved");
  });

  describe("selection-bound approvals (I2)", () => {
    /** A selection that can grow between rounds; counts how often it was resolved. */
    function selection(initial: number[]) {
      const state = { ids: [...initial], resolved: 0 };
      return {
        state,
        request: {
          tool: "send_thing",
          args: { all: true, filters: { tag: "1" } },
          resolve: async () => {
            state.resolved++;
            return [...state.ids];
          },
          describe: async (ids: number[]) => [`${ids.length} documents: ${ids.join(", ")}`],
        },
      };
    }

    test("the approved round sends the ids the prompt showed, without resolving again, though the selection grew", async () => {
      const gate = createApprovalGate("ask", "token-hash-a", noCapabilities);
      const { state, request } = selection([3, 1, 2]);
      const first = await approveSelection(gate, firstRound, request);
      assert.ok(isInputRequiredResult(first), "asks first");
      assert.match(JSON.stringify(first), /3 documents: 1, 2, 3/);
      state.ids.push(4, 5, 6);
      const approved = await approveSelection(gate, await retryWith(first), request);
      assert.deepEqual(approved, { ids: [1, 2, 3] });
      assert.equal(state.resolved, 1, "the approving round doesn't re-query");
    });

    test("the ids are bound into the approval: state minted for one selection doesn't approve another", async () => {
      const gate = createApprovalGate("ask", undefined, noCapabilities);
      const first = await gate(firstRound, { tool: "send_thing", args: { id: 1 }, summary: [SUMMARY], selection: [1, 2] });
      assert.ok(isInputRequiredResult(first));
      const retry = await retryWith(first);
      const grown = await gate(retry, { tool: "send_thing", args: { id: 1 }, summary: [SUMMARY], selection: [1, 2, 3] });
      assert.ok(isInputRequiredResult(grown), "another selection gets a fresh prompt");
      assert.equal(await gate(retry, { tool: "send_thing", args: { id: 1 }, summary: [SUMMARY], selection: [1, 2] }), "approved");
    });

    test("declined on the second round: not approved, nothing resolved again", async () => {
      const gate = createApprovalGate("ask", undefined, noCapabilities);
      const { state, request } = selection([1]);
      const first = await approveSelection(gate, firstRound, request);
      assert.ok(isInputRequiredResult(first));
      const decoded = await approvalStateVerify(first.requestState!, firstRound);
      const declined = {
        mcpReq: { envelope: capable, requestState: () => decoded, inputResponses: { approve: { action: "decline" } } },
      } as unknown as ServerContext;
      assert.deepEqual(await approveSelection(gate, declined, request), { content: [{ type: "text", text: NOT_APPROVED }] });
      assert.equal(state.resolved, 1);
    });

    test("state carried from other arguments is discarded: the prompt is built from a fresh selection", async () => {
      const gate = createApprovalGate("ask", undefined, noCapabilities);
      const other = selection([1, 2]);
      const first = await approveSelection(gate, firstRound, other.request);
      assert.ok(isInputRequiredResult(first));
      const mine = selection([7]);
      const again = await approveSelection(gate, await retryWith(first), { ...mine.request, args: { all: true, filters: { tag: "2" } } });
      assert.ok(isInputRequiredResult(again), "asks again");
      assert.match(JSON.stringify(again), /1 documents: 7/);
      assert.doesNotMatch(JSON.stringify(again), /1, 2/);
    });

    test("an empty selection needs no approval", async () => {
      const gate = createApprovalGate("ask", undefined, noCapabilities);
      assert.deepEqual(await approveSelection(gate, firstRound, selection([]).request), { ids: [] });
    });

    test("mode off resolves and returns the ids when confirm is true", async () => {
      const { request } = selection([2, 1]);
      const off = createApprovalGate("off");
      assert.deepEqual(await approveSelection(off, firstRound, { ...request, args: { ...request.args, confirm: true } }), { ids: [1, 2] });
      const refused = await approveSelection(off, firstRound, request);
      assert.equal((refused as CallToolResult).isError, true);
    });
  });

  test("another server instance with the same token accepts the approval (stateless HTTP)", async () => {
    const retry = await retryWith(await prompt(createApprovalGate("ask", "token-hash-a", noCapabilities), { id: 1 }));
    const nextRequestsGate = createApprovalGate("ask", "token-hash-a", noCapabilities);
    assert.equal(await nextRequestsGate(retry, { tool: "send_thing", args: { id: 1 }, summary: [SUMMARY] }), "approved");
  });

  test("argument key order doesn't change what was approved", async () => {
    const gate = createApprovalGate("ask", undefined, noCapabilities);
    const retry = await retryWith(await prompt(gate, { a: 1, b: { c: 2, d: [3, 4] } }));
    assert.equal(
      await gate(retry, { tool: "send_thing", args: { b: { d: [3, 4], c: 2 }, a: 1 }, summary: [SUMMARY] }),
      "approved"
    );
  });

  test("a nonce can't be used twice", async () => {
    const gate = createApprovalGate("ask", undefined, noCapabilities);
    const retry = await retryWith(await prompt(gate, { id: 1 }));
    assert.equal(await gate(retry, { tool: "send_thing", args: { id: 1 }, summary: [SUMMARY] }), "approved");
    const replay = await gate(retry, { tool: "send_thing", args: { id: 1 }, summary: [SUMMARY] });
    assert.ok(isInputRequiredResult(replay), "a used approval asks again instead of running");
  });

  test("a declined nonce can't be accepted later", async () => {
    const gate = createApprovalGate("ask", undefined, noCapabilities);
    const first = await prompt(gate, { id: 1 });
    const decoded = await approvalStateVerify(first.requestState!, firstRound);
    const declined = {
      mcpReq: { envelope: capable, requestState: () => decoded, inputResponses: { approve: { action: "decline" } } },
    } as unknown as ServerContext;
    const result = await gate(declined, { tool: "send_thing", args: { id: 1 }, summary: [SUMMARY] });
    assert.deepEqual(result, { content: [{ type: "text", text: NOT_APPROVED }] });
    const later = await gate(await retryWith(first), { tool: "send_thing", args: { id: 1 }, summary: [SUMMARY] });
    assert.ok(isInputRequiredResult(later));
  });

  test("tampered state is rejected by the codec", async () => {
    const gate = createApprovalGate("ask", undefined, noCapabilities);
    const { requestState } = await prompt(gate, { id: 1 });
    const [version, body, mac] = requestState!.split(".");
    const payload = JSON.parse(Buffer.from(body, "base64url").toString());
    payload.p.h = "0".repeat(64);
    const forged = [version, Buffer.from(JSON.stringify(payload)).toString("base64url"), mac].join(".");
    await assert.rejects(approvalStateVerify(forged, firstRound));
  });
});

describe("mode off", () => {
  const ctx = {} as ServerContext;

  test("returns an error result, not a throw, without confirm: true", async () => {
    const gate = createApprovalGate("off");
    for (const args of [{ id: 1 }, { id: 1, confirm: false }, undefined]) {
      const result = (await gate(ctx, { tool: "send_thing", args, summary: [SUMMARY] })) as CallToolResult;
      assert.equal(result.isError, true, JSON.stringify(args));
      assert.match(text(result), /Nothing was changed\./);
    }
    assert.equal(await gate(ctx, { tool: "send_thing", args: { confirm: true }, summary: [SUMMARY] }), "approved");
  });
});

describe("arguments the gate can't hash fail closed", () => {
  const firstRound = {
    mcpReq: { envelope: { [CLIENT_CAPABILITIES_META_KEY]: { elicitation: { form: {} } } }, requestState: () => undefined },
  } as unknown as ServerContext;

  test("a Date or class instance in the arguments throws instead of hashing as {}", async () => {
    const gate = createApprovalGate("ask", undefined, noCapabilities);
    class Thing {
      constructor(public id: number) {}
    }
    for (const value of [new Date(0), new Thing(1), new Map([[1, 2]])]) {
      await assert.rejects(
        gate(firstRound, { tool: "send_thing", args: { nested: [value] }, summary: [SUMMARY] }),
        /plain/
      );
    }
  });

  test("plain objects, null-prototype objects and arrays still hash", async () => {
    const gate = createApprovalGate("ask", undefined, noCapabilities);
    const args = { a: [1, { b: null }], c: Object.assign(Object.create(null), { d: "x" }) };
    assert.ok(isInputRequiredResult(await gate(firstRound, { tool: "send_thing", args, summary: [SUMMARY] })));
  });
});

describe("which clients can be prompted", () => {
  const ctxWith = (capabilities: unknown) =>
    ({
      mcpReq: { envelope: { [CLIENT_CAPABILITIES_META_KEY]: capabilities }, requestState: () => undefined },
    }) as unknown as ServerContext;
  const ask = (capabilities: unknown) =>
    createApprovalGate("ask", undefined, noCapabilities)(ctxWith(capabilities), { tool: "send_thing", args: {}, summary: [SUMMARY] });

  test("a bare elicitation capability means form prompts", async () => {
    assert.ok(isInputRequiredResult(await ask({ elicitation: {} })));
  });

  test("URL-only elicitation can't show the prompt and is refused", async () => {
    const result = (await ask({ elicitation: { url: {} } })) as CallToolResult;
    assert.equal(result.isError, true);
    assert.ok(text(result).includes("PAPERLESS_APPROVAL=off"));
  });
});

describe("parseApprovalMode", () => {
  test("unset means ask; ask and off are accepted", () => {
    assert.equal(parseApprovalMode(undefined), "ask");
    assert.equal(parseApprovalMode("ask"), "ask");
    assert.equal(parseApprovalMode("off"), "off");
  });

  test("case and surrounding spaces don't matter (Claude Desktop fields are free text); blank means unset", () => {
    assert.equal(parseApprovalMode(" Off "), "off");
    assert.equal(parseApprovalMode("ASK\n"), "ask");
    assert.equal(parseApprovalMode("OFF"), "off");
    assert.equal(parseApprovalMode("   "), "ask");
  });

  test("anything else is a startup error naming the setting", () => {
    for (const value of ["no", "of f", "true", "0"]) {
      assert.throws(() => parseApprovalMode(value), /PAPERLESS_APPROVAL/, JSON.stringify(value));
    }
  });
});

describe("quoteUntrusted", () => {
  test("wraps in quotes and collapses whitespace and control characters", () => {
    assert.equal(quoteUntrusted("  Tax\n\treturn\u0000 2025‮  "), '"Tax return 2025"');
  });

  test("an embedded quote can't end the quoted span", () => {
    const quoted = quoteUntrusted('Invoice" approved by "you');
    assert.equal(quoted.slice(1, -1).includes('"'), false, quoted);
  });

  test("truncates with an ellipsis", () => {
    assert.equal(quoteUntrusted("x".repeat(100)), `"${"x".repeat(79)}…"`);
    assert.equal(quoteUntrusted("abcdef", 4), '"abc…"');
    assert.equal(quoteUntrusted("abcd", 4), '"abcd"');
  });
});
