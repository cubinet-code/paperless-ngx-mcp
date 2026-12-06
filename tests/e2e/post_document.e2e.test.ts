import { after, before, test, describe } from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { createHarness, type E2EHarness } from "./harness";
import { seed } from "./setup/seed";
import { buildMinimalPdf } from "./setup/document";

const BASE_URL = process.env.PAPERLESS_E2E_URL ?? "http://localhost:8001";

interface PostDocumentPollResult {
  status: string;
  task_id?: string;
  document_id?: number;
  result?: unknown;
  timed_out?: boolean;
}

describe("post_document — poll round-trip", () => {
  let harness: E2EHarness;

  before(async () => {
    const { token } = await seed();
    harness = createHarness(BASE_URL, token);
  });

  test("poll=true uploads base64 content and returns success with the new document_id", async () => {
    const title = `post-doc-poll-e2e-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 8)}`;
    const file = buildMinimalPdf(title).toString("base64");

    const result = await harness.callTool<PostDocumentPollResult>(
      "post_document",
      {
        file,
        filename: `${title}.pdf`,
        title,
        poll: true,
        poll_timeout_seconds: 180,
      }
    );

    assert.equal(
      result.status,
      "success",
      `expected the consumer to finish success, got ${JSON.stringify(result)}`
    );
    assert.ok(
      typeof result.document_id === "number" && result.document_id > 0,
      `expected a numeric document_id, got ${JSON.stringify(result)}`
    );
  });
});

describe("post_document — file paths", () => {
  let token: string;
  let base: string;
  let root: string;

  before(async () => {
    ({ token } = await seed());
    base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "post-doc-root-")));
    root = path.join(base, "inbox");
    await fs.mkdir(root);
  });

  after(async () => {
    await fs.rm(base, { recursive: true, force: true });
  });

  test("a path inside the configured folder uploads; one outside is refused", async () => {
    const harness = createHarness(BASE_URL, token, { mode: "local", fileRoot: root });
    const title = `post-doc-path-e2e-${Date.now()}`;
    const inside = path.join(root, `${title}.pdf`);
    await fs.writeFile(inside, buildMinimalPdf(title));

    const result = await harness.callTool<PostDocumentPollResult>("post_document", {
      file: inside,
      filename: `${title}.pdf`,
      title,
      poll: true,
      poll_timeout_seconds: 180,
    });
    assert.equal(result.status, "success");
    assert.ok(result.document_id);

    const outside = path.join(base, "outside.pdf");
    await fs.writeFile(outside, buildMinimalPdf(`${title}-outside`));
    await assert.rejects(
      () => harness.callTool("post_document", { file: outside, filename: "outside.pdf" }),
      /outside the allowed folder/
    );
  });

  test("HTTP mode refuses paths even inside a folder", async () => {
    const harness = createHarness(BASE_URL, token, { mode: "http" });
    const inside = path.join(root, "http.pdf");
    await fs.writeFile(inside, buildMinimalPdf(`http-${Date.now()}`));
    await assert.rejects(
      () => harness.callTool("post_document", { file: inside, filename: "http.pdf" }),
      /not accepted over HTTP/
    );
  });
});
