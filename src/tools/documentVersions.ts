import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { PaperlessAPI } from "../api/PaperlessAPI";
import { Annotations } from "./utils/annotations";
import {
  DEFAULT_FILE_INPUT_POLICY,
  FILE_INPUT_DESCRIPTION,
  FileInputPolicy,
  fileRootOf,
  readFileInput,
} from "./utils/fileInput";
import { withErrorHandling } from "./utils/middlewares";
import { deletedResponse, requireConfirm } from "./utils/responses";
import { awaitBulkTask, isTerminalTaskStatus, pollConsumeTask } from "./utils/tasks";
import { VERSION_TAGS_NOTE } from "./utils/descriptions";

export function registerDocumentVersionTools(
  server: McpServer,
  api: PaperlessAPI,
  fileInput: FileInputPolicy = DEFAULT_FILE_INPUT_POLICY
) {
  server.registerTool(
    "upload_document_version",
    {
      description: "Add a new file version to an EXISTING document instead of creating a new document — e.g. a corrected scan, a signed copy, or an unlocked PDF. The new file becomes the current version: content, search and downloads follow it, and earlier versions stay listed in the document's `versions` (see get_document). Processing is asynchronous like post_document; set poll=true to wait. To strip a PDF password you don't need to re-upload: use edit_documents_bulk method remove_password with update_document=true." + VERSION_TAGS_NOTE,
      inputSchema: z.object({
        id: z.number().describe("The document to add the version to"),
        file: z.string().describe(FILE_INPUT_DESCRIPTION),
        filename: z.string().describe("Filename including extension, e.g. 'contract-signed.pdf'"),
        version_label: z.string().optional().describe("Short label shown in the versions list, e.g. 'signed'"),
        poll: z.boolean().optional().describe("Wait for processing to finish (default false)"),
        poll_timeout_seconds: z.number().int().min(1).max(300).optional().describe("Max seconds to wait when poll=true (default 30)"),
      }),
      annotations: Annotations.CREATE,
    },
    withErrorHandling(async (args) => {
      const document = await readFileInput(args.file, fileInput);
      const response = await api.uploadDocumentVersion(
        args.id,
        document,
        args.filename,
        args.version_label
      );
      const taskUuid = response.replace(/"/g, "").trim();
      const json = (obj: unknown) => ({
        content: [{ type: "text" as const, text: JSON.stringify(obj) }],
      });
      if (!args.poll) return json({ task_id: taskUuid });

      const timeoutMs = (args.poll_timeout_seconds ?? 30) * 1000;
      const task = await pollConsumeTask(api, taskUuid, timeoutMs);
      if (!task || !isTerminalTaskStatus(task.status)) {
        return json({
          task_id: taskUuid,
          status: task?.status ?? "pending",
          timed_out: true,
          message: `Processing did not finish within ${timeoutMs / 1000}s. Use list_tasks with this task_id to keep tracking.`,
        });
      }
      if (task.status === "success") {
        // Paperless's task result names the new version `document_id`.
        const versionId = (task.result_data as { document_id?: number } | null)?.document_id;
        return json({
          task_id: taskUuid,
          status: task.status,
          document_id: args.id,
          version_id: versionId,
        });
      }
      return json({ task_id: taskUuid, status: task.status, result: task.result_data });
    }, { fileRoot: fileRootOf(fileInput) })
  );

  server.registerTool(
    "update_document_version",
    {
      description: "Rename a version of a document (change its version_label). Version IDs are listed in get_document's `versions`.",
      inputSchema: z.object({
        id: z.number().describe("The document ID"),
        version_id: z.number().describe("The version ID from the document's `versions`"),
        version_label: z.string().describe("New label"),
      }),
      annotations: Annotations.UPDATE,
    },
    withErrorHandling(async (args) => {
      const response = await api.request(
        `/documents/${args.id}/versions/${args.version_id}/`,
        { method: "PATCH", body: JSON.stringify({ version_label: args.version_label }) }
      );
      return {
        content: [{ type: "text", text: JSON.stringify(response) }],
      };
    })
  );

  server.registerTool(
    "delete_document_version",
    {
      description: "⚠️ DESTRUCTIVE: Permanently delete one non-root version of a document. The root (original) version can't be deleted — delete the document instead.",
      inputSchema: z.object({
        id: z.number().describe("The document ID"),
        version_id: z.number().describe("The version ID from the document's `versions` (is_root must be false)"),
        confirm: z.boolean().describe("Must be true to confirm this destructive operation"),
      }),
      annotations: Annotations.DELETE,
    },
    withErrorHandling(async (args) => {
      requireConfirm(args.confirm);
      await api.request(`/documents/${args.id}/versions/${args.version_id}/`, {
        method: "DELETE",
      });
      return deletedResponse();
    })
  );

  server.registerTool(
    "merge_documents_as_versions",
    {
      description: "⚠️ Fold other documents into one document as its versions: each document in merge_documents stops existing as a separate document and becomes a version of root_document_id. Use it when the same paper arrived twice (e.g. a scan and a later emailed copy). Paperless runs it as a background task; the tool waits for it (up to 60 s) and reports its status." + VERSION_TAGS_NOTE,
      inputSchema: z.object({
        root_document_id: z.number().describe("The document that keeps existing and receives the versions"),
        merge_documents: z.array(z.number()).min(1).describe("Documents to turn into versions of the root"),
        version_label: z.string().max(64).optional().describe("Label for the new versions"),
        confirm: z.boolean().describe("Must be true — merged documents no longer exist as separate documents"),
      }),
      annotations: Annotations.BULK_EDIT,
    },
    withErrorHandling(async (args) => {
      requireConfirm(args.confirm);
      // Upstream wants the root inside `documents` alongside the ones to fold in.
      const documents = [
        ...new Set([args.root_document_id, ...args.merge_documents]),
      ];
      const response = await api.request<{ result: string; task_id?: string }>(
        "/documents/merge_as_versions/",
        {
          method: "POST",
          body: JSON.stringify({
            root_document_id: args.root_document_id,
            documents,
            version_label: args.version_label,
          }),
        }
      );
      const outcome = await awaitBulkTask(api, response);
      return {
        content: [{ type: "text", text: JSON.stringify(outcome) }],
      };
    })
  );
}
