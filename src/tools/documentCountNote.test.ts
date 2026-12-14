import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createMockApi, createMockServer } from "./test-helpers";
import { registerTagTools } from "./tags";
import { registerCorrespondentTools } from "./correspondents";
import { registerDocumentTypeTools } from "./documentTypes";
import { registerStoragePathTools } from "./storagePaths";
import { registerCustomFieldTools } from "./customFields";
import { registerDocumentVersionTools } from "./documentVersions";

// Paperless counts hidden version records in document_count, which
// list_documents never returns, and gives a newly uploaded version the inbox
// tag. Without saying so, an assistant reads the gap as missing permissions.
describe("document_count and versions are explained to the assistant", () => {
  const { server, tools } = createMockServer();
  const api = createMockApi({});
  registerTagTools(server, api);
  registerCorrespondentTools(server, api);
  registerDocumentTypeTools(server, api);
  registerStoragePathTools(server, api);
  registerCustomFieldTools(server, api);
  registerDocumentVersionTools(server, api);

  for (const name of ["list_tags", "list_correspondents", "list_document_types", "list_storage_paths", "list_custom_fields"]) {
    test(`${name} says document_count includes hidden versions`, () => {
      const description = String(tools.get(name)!.description);
      assert.match(description, /document_count also counts hidden older versions/);
      assert.match(description, /not a permissions problem/);
    });
  }

  for (const name of ["upload_document_version", "merge_documents_as_versions"]) {
    test(`${name} says how to clear the inbox tag from the version`, () => {
      const description = String(tools.get(name)!.description);
      assert.match(description, /inbox tag/);
      assert.match(description, /edit_documents_bulk method remove_tag/);
    });
  }
});
