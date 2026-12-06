import { before, test, describe } from "node:test";
import assert from "node:assert/strict";
import { isInputRequiredResult, type CallToolResult, type ServerContext } from "@modelcontextprotocol/server";
import { approvalStateVerify, createApprovalGate } from "../../src/approval";
import { createHarness, type E2EHarness } from "./harness";
import { seed } from "./setup/seed";
import { seedDocument } from "./setup/document";

const BASE_URL = process.env.PAPERLESS_E2E_URL ?? "http://localhost:8001";
const NOT_APPROVED = "Not approved — nothing was changed.";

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
    assert.ok(prompt.includes(`Document ${doc.id}: "${doc.title}"`), prompt);
    assert.ok(prompt.includes("Expires: never"), prompt);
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
