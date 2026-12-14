import { before, test, describe } from "node:test";
import assert from "node:assert/strict";
import axios from "axios";
import fs from "node:fs/promises";
import path from "node:path";
import { createHarness, type E2EHarness } from "./harness";
import { seed, ensureCustomField, type CustomField } from "./setup/seed";
import { eventually, seedDocument, uploadDocument } from "./setup/document";

const BASE_URL = process.env.PAPERLESS_E2E_URL ?? "http://localhost:8001";

async function fetchDocument(
  token: string,
  id: number
): Promise<{
  owner: number | null;
  correspondent: number | null;
  custom_fields: Array<{ field: number; value: unknown }>;
}> {
  const res = await axios.get(`${BASE_URL}/api/documents/${id}/`, {
    headers: { Authorization: `Token ${token}` },
    timeout: 10_000,
  });
  return res.data as {
    owner: number | null;
    correspondent: number | null;
    custom_fields: Array<{ field: number; value: unknown }>;
  };
}

describe("edit_documents_bulk (e2e) — payload shapes accepted by current Paperless", () => {
  let harness: E2EHarness;
  let token: string;
  let docId: number;
  let stringField: CustomField;

  before(async () => {
    ({ token } = await seed());
    harness = createHarness(BASE_URL, token);
    [{ id: docId }, stringField] = await Promise.all([
      seedDocument(token, "bulk-edit-e2e"),
      ensureCustomField(token, "e2e-string-field", "string"),
    ]);
  });

  test("modify_custom_fields adds a custom-field value to the document", async () => {
    await harness.callTool("edit_documents_bulk", {
      documents: [docId],
      method: "modify_custom_fields",
      add_custom_fields: [{ field: stringField.id, value: "hello-from-e2e" }],
    });

    const doc = await fetchDocument(token, docId);
    const matched = doc.custom_fields.find((cf) => cf.field === stringField.id);
    assert.ok(matched, "custom field was not assigned to the document");
    assert.equal(matched!.value, "hello-from-e2e");
  });

  test("modify_custom_fields removes the custom-field value", async () => {
    await harness.callTool("edit_documents_bulk", {
      documents: [docId],
      method: "modify_custom_fields",
      remove_custom_fields: [stringField.id],
    });

    const doc = await fetchDocument(token, docId);
    const matched = doc.custom_fields.find((cf) => cf.field === stringField.id);
    assert.equal(matched, undefined, "custom field should have been removed");
  });

  test("set_permissions changes the document owner", async () => {
    const before = await fetchDocument(token, docId);
    const newOwner = before.owner === 1 ? null : 1;

    await harness.callTool("edit_documents_bulk", {
      documents: [docId],
      method: "set_permissions",
      set_permissions: {
        view: { users: [], groups: [] },
        change: { users: [], groups: [] },
      },
      owner: newOwner,
      merge: false,
    });

    const after = await fetchDocument(token, docId);
    assert.equal(after.owner, newOwner);
  });

  test("set_permissions with merge sets the owner only where there is none, and says so; list_documents filters by owner", async () => {
    const auth = { headers: { Authorization: `Token ${token}` }, timeout: 10_000 };
    const newOwner = (await axios.post<{ id: number }>(
      `${BASE_URL}/api/users/`,
      { username: `e2e-owner-${Date.now()}`, password: "e2e-owner-pw-1234", is_staff: false, is_superuser: false },
      auth
    )).data.id;
    const [{ id: owned }, { id: unowned }] = await Promise.all([
      seedDocument(token, "owner-merge-owned"),
      seedDocument(token, "owner-merge-unowned"),
    ]);
    const originalOwner = (await fetchDocument(token, owned)).owner;
    assert.notEqual(originalOwner, null, "a document uploaded by a user is owned by that user");
    const noGrants = { view: { users: [], groups: [] }, change: { users: [], groups: [] } };
    await harness.callTool("edit_documents_bulk", {
      documents: [unowned], method: "set_permissions", set_permissions: noGrants, owner: null, merge: false,
    });

    const merged = await harness.callTool<{ note?: string }>("edit_documents_bulk", {
      documents: [owned, unowned], method: "set_permissions", set_permissions: noGrants, owner: newOwner, merge: true,
    });
    assert.match(String(merged.note), /only on documents that have no owner/);
    assert.equal((await fetchDocument(token, owned)).owner, originalOwner, "merge keeps an existing owner");
    assert.equal((await fetchDocument(token, unowned)).owner, newOwner, "merge sets the owner where there was none");

    await harness.callTool("edit_documents_bulk", {
      documents: [owned], method: "set_permissions", set_permissions: noGrants, owner: newOwner, merge: false,
    });
    assert.equal((await fetchDocument(token, owned)).owner, newOwner, "merge: false replaces the owner");

    type Page = { results: Array<{ id: number }> };
    const byOwner = await harness.callTool<Page>("list_documents", { owner: newOwner, ids: [owned, unowned], fields: ["id"] });
    assert.deepEqual(byOwner.results.map((d) => d.id).sort(), [owned, unowned].sort());
    await harness.callTool("edit_documents_bulk", {
      documents: [unowned], method: "set_permissions", set_permissions: noGrants, owner: null, merge: false,
    });
    const withoutOwner = await harness.callTool<Page>("list_documents", { has_owner: false, ids: [owned, unowned], fields: ["id"] });
    assert.deepEqual(withoutOwner.results.map((d) => d.id), [unowned]);
    const withOwner = await harness.callTool<Page>("list_documents", { has_owner: true, ids: [owned, unowned], fields: ["id"] });
    assert.deepEqual(withOwner.results.map((d) => d.id), [owned]);
  });

  test("all + filters reassigns every document of one correspondent to another", async () => {
    const stamp = Date.now();
    const make = async (name: string) =>
      (await axios.post<{ id: number }>(`${BASE_URL}/api/correspondents/`, { name }, {
        headers: { Authorization: `Token ${token}` },
        timeout: 10_000,
      })).data.id;
    const from = await make(`e2e-merge-from-${stamp}`);
    const to = await make(`e2e-merge-to-${stamp}`);
    const [{ id: a }, { id: b }, { id: bystander }] = await Promise.all([
      seedDocument(token, "bulk-filter-a"),
      seedDocument(token, "bulk-filter-b"),
      seedDocument(token, "bulk-filter-bystander"),
    ]);
    await harness.callTool("edit_documents_bulk", { documents: [a, b], method: "set_correspondent", correspondent: from });

    await harness.callTool("edit_documents_bulk", {
      all: true,
      filters: { correspondent__id: from },
      method: "set_correspondent",
      correspondent: to,
    });

    const moved = await eventually(async () => {
      const [da, db] = await Promise.all([fetchDocument(token, a), fetchDocument(token, b)]);
      return da.correspondent === to && db.correspondent === to ? true : undefined;
    });
    assert.equal(moved, true);
    // Negative control: a document outside the filter keeps its correspondent.
    assert.equal((await fetchDocument(token, bystander)).correspondent, null);
  });

  test("all + filters refuses keys and values Paperless would silently ignore", async () => {
    const { id } = await seedDocument(token, "bulk-filter-guard");

    await assert.rejects(
      () => harness.callTool("edit_documents_bulk", { all: true, filters: { tag: 1 }, method: "add_tag", tag: 1 }),
      /'tag'/
    );
    await assert.rejects(
      () => harness.callTool("edit_documents_bulk", { all: true, filters: { correspondent__id: "abc" }, method: "add_tag", tag: 1 }),
      /HTTP 400/
    );
    // Paperless ignores an empty value, so this would otherwise select every document.
    await assert.rejects(
      () => harness.callTool("edit_documents_bulk", { all: true, filters: { tags__id__all: "" }, method: "add_tag", tag: 1 }),
      /Filter 'tags__id__all' is empty; Paperless would ignore it and change every document\./
    );
    // `3,` is unparseable to Paperless, which drops the filter: the same "every document".
    await assert.rejects(
      () => harness.callTool("edit_documents_bulk", { all: true, filters: { tags__id__all: "3," }, method: "add_tag", tag: 1 }),
      /Filter 'tags__id__all' is not a list of ids; Paperless would ignore it and change every document\./
    );
    await assert.rejects(
      () => harness.callTool("edit_documents_bulk", { all: true, filters: { is_tagged: "maybe" }, method: "add_tag", tag: 1 }),
      /Filter 'is_tagged' is not true or false/
    );
    // is_in_inbox takes exactly "true" and "false"; Paperless ignores "1" and "True", which selects everything.
    await assert.rejects(
      () => harness.callTool("edit_documents_bulk", { all: true, filters: { is_in_inbox: "1" }, method: "add_tag", tag: 1 }),
      /Filter 'is_in_inbox' is not true or false/
    );
    // A JSON true is sent as "true", exactly what the preview used, so the selection is the same documents
    // (combined with an id that matches nothing, so the call changes nothing).
    const noInbox = await harness.callTool<{ matched_documents: number }>("edit_documents_bulk", {
      all: true,
      filters: { is_in_inbox: true, id__in: "999999" },
      method: "add_tag",
      tag: 1,
    });
    assert.equal(noInbox.matched_documents, 0);
    const tagged = await axios.get<{ tags: number[] }>(`${BASE_URL}/api/documents/${id}/`, {
      headers: { Authorization: `Token ${token}` },
      timeout: 10_000,
    });
    assert.deepEqual(tagged.data.tags, [], "a refused call must not have changed anything");
  });

  test("remove_password with update_document stores an unlocked version", async () => {
    const bytes = await fs.readFile(path.resolve("tests/e2e/fixtures/encrypted-e2e-pass.pdf"));
    const docId = await uploadDocument(token, bytes, `bulk-remove-pw-${Date.now()}.pdf`);

    await harness.callTool("edit_documents_bulk", {
      documents: [docId],
      method: "remove_password",
      password: "e2e-pass",
      update_document: true,
    });

    const versions = await eventually(async () => {
      const res = await axios.get<{ versions: unknown[] }>(`${BASE_URL}/api/documents/${docId}/`, {
        headers: { Authorization: `Token ${token}` },
        timeout: 10_000,
      });
      return res.data.versions.length === 2 ? res.data.versions : undefined;
    }, 60_000);
    assert.equal(versions.length, 2);
  });
});
