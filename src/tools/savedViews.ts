import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { PaperlessAPI } from "../api/PaperlessAPI";
import { Annotations } from "./utils/annotations";
import { arrayNotEmpty } from "./utils/empty";
import { withErrorHandling } from "./utils/middlewares";
import { buildQueryString } from "./utils/queryString";
import { deletedResponse, requireConfirm } from "./utils/responses";
import { paginationFields } from "./utils/schemas";

export function registerSavedViewTools(server: McpServer, api: PaperlessAPI) {
  server.registerTool(
    "list_saved_views",
    {
      description: "List all saved views with optional pagination. Saved views store filter/sort configurations for quick access.",
      inputSchema: z.object(paginationFields),
      annotations: Annotations.READ,
    },
    withErrorHandling(async (args) => {
      const queryString = buildQueryString(args);
      const response = await api.getSavedViews(queryString || undefined);
      return {
        content: [{ type: "text", text: JSON.stringify(response) }],
      };
    })
  );

  server.registerTool(
    "get_saved_view",
    {
      description: "Get a specific saved view by ID with full details including filter rules.",
      inputSchema: z.object({ id: z.number() }),
      annotations: Annotations.READ,
    },
    withErrorHandling(async (args) => {
      const response = await api.getSavedView(args.id);
      return {
        content: [{ type: "text", text: JSON.stringify(response) }],
      };
    })
  );

  server.registerTool(
    "create_saved_view",
    {
      description: "Create a new saved view with filter rules and sort configuration.",
      inputSchema: z.object({
        name: z.string(),
        show_on_dashboard: z.boolean().optional(),
        show_in_sidebar: z.boolean().optional(),
        sort_field: z.string().optional().describe("Field to sort by, e.g. 'created', 'title', 'correspondent__name'"),
        sort_reverse: z.boolean().optional(),
        filter_rules: z
          .array(
            z.object({
              rule_type: z.number().describe("The filter rule type ID"),
              value: z.string().describe("The filter value"),
            })
          )
          .optional()
          .transform(arrayNotEmpty),
      }),
      annotations: Annotations.CREATE,
    },
    withErrorHandling(async (args) => {
      const response = await api.createSavedView(args);
      return {
        content: [{ type: "text", text: JSON.stringify(response) }],
      };
    })
  );

  server.registerTool(
    "update_saved_view",
    {
      description: "Update fields on ONE saved view (PATCH — only fields you supply are changed). Editable fields: name, show_on_dashboard, show_in_sidebar, sort_field, sort_reverse, filter_rules. Supplying filter_rules replaces the entire rule array (not a merge).",
      inputSchema: z.object({
        id: z.number(),
        name: z.string().optional(),
        show_on_dashboard: z.boolean().optional(),
        show_in_sidebar: z.boolean().optional(),
        sort_field: z.string().optional(),
        sort_reverse: z.boolean().optional(),
        filter_rules: z
          .array(
            z.object({
              rule_type: z.number(),
              value: z.string(),
            })
          )
          .optional()
          .transform(arrayNotEmpty),
      }),
      annotations: Annotations.UPDATE,
    },
    withErrorHandling(async (args) => {
      const { id, ...data } = args;
      const response = await api.updateSavedView(id, data);
      return {
        content: [{ type: "text", text: JSON.stringify(response) }],
      };
    })
  );

  server.registerTool(
    "delete_saved_view",
    {
      description: "⚠️ DESTRUCTIVE: Permanently delete a saved view.",
      inputSchema: z.object({
        id: z.number(),
        confirm: z.boolean().describe("Must be true to confirm this destructive operation"),
      }),
      annotations: Annotations.DELETE,
    },
    withErrorHandling(async (args) => {
      requireConfirm(args.confirm);
      await api.deleteSavedView(args.id);
      return deletedResponse();
    })
  );
}
