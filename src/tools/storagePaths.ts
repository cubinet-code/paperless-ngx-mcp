import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { PaperlessAPI } from "../api/PaperlessAPI";
import {
  enhanceMatchingAlgorithm,
  enhanceMatchingAlgorithmArray,
} from "../api/utils";
import { Annotations } from "./utils/annotations";
import { withErrorHandling } from "./utils/middlewares";
import { buildQueryString } from "./utils/queryString";
import { deletedResponse, requireConfirm } from "./utils/responses";
import {
  matchingAlgorithmField,
  nameFilterFields,
  paginationFields,
} from "./utils/schemas";
import { DOCUMENT_COUNT_NOTE } from "./utils/descriptions";

export function registerStoragePathTools(
  server: McpServer,
  api: PaperlessAPI
) {
  server.registerTool(
    "list_storage_paths",
    {
      description: "List all storage paths with optional filtering and pagination. Storage paths define where documents are stored on disk." + DOCUMENT_COUNT_NOTE,
      inputSchema: z.object({
        ...paginationFields,
        ...nameFilterFields,
        ordering: z.string().optional(),
      }),
      annotations: Annotations.READ,
    },
    withErrorHandling(async (args) => {
      const queryString = buildQueryString(args);
      const response = await api.getStoragePaths(queryString || undefined);
      const enhancedResults = enhanceMatchingAlgorithmArray(
        response.results || []
      );
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              ...response,
              results: enhancedResults,
            }),
          },
        ],
      };
    })
  );

  server.registerTool(
    "get_storage_path",
    {
      description: "Get a specific storage path by ID with full details including matching rules.",
      inputSchema: z.object({ id: z.number() }),
      annotations: Annotations.READ,
    },
    withErrorHandling(async (args) => {
      const response = await api.getStoragePath(args.id);
      return {
        content: [{ type: "text", text: JSON.stringify(enhanceMatchingAlgorithm(response)) }],
      };
    })
  );

  server.registerTool(
    "create_storage_path",
    {
      description: "Create a new storage path with a name, path template, and optional matching rules.",
      inputSchema: z.object({
        name: z.string(),
        path: z.string().describe("The path template, e.g. '{{ created_year }}/{{ correspondent }}/{{ title }}'"),
        match: z.string().optional(),
        matching_algorithm: matchingAlgorithmField,
        is_insensitive: z.boolean().optional().describe("Whether matching is case-insensitive"),
      }),
      annotations: Annotations.CREATE,
    },
    withErrorHandling(async (args) => {
      const response = await api.createStoragePath(args);
      return {
        content: [{ type: "text", text: JSON.stringify(enhanceMatchingAlgorithm(response)) }],
      };
    })
  );

  server.registerTool(
    "update_storage_path",
    {
      description: "Update fields on ONE storage path (PATCH — only fields you supply are changed). Editable fields: name, path (path template), match (matching pattern), matching_algorithm, is_insensitive. To assign this storage path to documents, use edit_documents_bulk with method 'set_storage_path' or update_document instead.",
      inputSchema: z.object({
        id: z.number(),
        name: z.string().optional(),
        path: z.string().optional().describe("The path template"),
        match: z.string().optional(),
        matching_algorithm: matchingAlgorithmField,
        is_insensitive: z.boolean().optional().describe("Whether matching is case-insensitive"),
      }),
      annotations: Annotations.UPDATE,
    },
    withErrorHandling(async (args) => {
      const { id, ...data } = args;
      const response = await api.updateStoragePath(id, data);
      return {
        content: [{ type: "text", text: JSON.stringify(enhanceMatchingAlgorithm(response)) }],
      };
    })
  );

  server.registerTool(
    "delete_storage_path",
    {
      description: "⚠️ DESTRUCTIVE: Permanently delete a storage path from the entire system. This will affect ALL documents that use this storage path.",
      inputSchema: z.object({
        id: z.number(),
        confirm: z
          .boolean()
          .describe("Must be true to confirm this destructive operation"),
      }),
      annotations: Annotations.DELETE,
    },
    withErrorHandling(async (args) => {
      requireConfirm(args.confirm);
      await api.deleteStoragePath(args.id);
      return deletedResponse();
    })
  );

  server.registerTool(
    "test_storage_path",
    {
      description: "Test a storage path template to see how it would resolve for documents. Useful for validating path templates before creating or updating storage paths.",
      inputSchema: z.object({
        name: z.string().describe("Storage path name"),
        path: z
          .string()
          .describe(
            "The path template to test, e.g. '{{ created_year }}/{{ correspondent }}/{{ title }}'"
          ),
        match: z.string().optional(),
        matching_algorithm: matchingAlgorithmField,
        is_insensitive: z.boolean().optional(),
      }),
      annotations: Annotations.READ,
    },
    withErrorHandling(async (args) => {
      const response = await api.request("/storage_paths/test/", {
        method: "POST",
        body: JSON.stringify(args),
      });
      return {
        content: [{ type: "text", text: JSON.stringify(response) }],
      };
    })
  );
}
