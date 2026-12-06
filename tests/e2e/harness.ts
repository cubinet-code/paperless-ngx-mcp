import { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { PaperlessAPI } from "../../src/api/PaperlessAPI";
import { registerCorrespondentTools } from "../../src/tools/correspondents";
import { registerCustomFieldTools } from "../../src/tools/customFields";
import { registerDocumentTools } from "../../src/tools/documents";
import { registerDocumentVersionTools } from "../../src/tools/documentVersions";
import { registerDocumentTypeTools } from "../../src/tools/documentTypes";
import { registerSavedViewTools } from "../../src/tools/savedViews";
import { registerShareLinkTools } from "../../src/tools/shareLinks";
import { registerStoragePathTools } from "../../src/tools/storagePaths";
import { registerSystemTools } from "../../src/tools/system";
import { registerTagTools } from "../../src/tools/tags";
import { registerMailTools } from "../../src/tools/mail";
import { registerWorkflowTools } from "../../src/tools/workflows";
import type { FileInputPolicy } from "../../src/tools/utils/fileInput";

interface RegisteredTool {
  name: string;
  schema: unknown;
  callback: (args: Record<string, unknown>, extra?: unknown) => Promise<CallToolResult>;
}

export interface E2EHarness {
  callTool: <T = unknown>(name: string, args?: Record<string, unknown>) => Promise<T>;
  /** The whole tool result, for tools that return images or files instead of text. */
  callToolRaw: (name: string, args?: Record<string, unknown>) => Promise<CallToolResult>;
  api: PaperlessAPI;
}

export function createHarness(
  baseUrl: string,
  token: string,
  fileInput?: FileInputPolicy
): E2EHarness {
  const api = new PaperlessAPI(baseUrl, token);
  const tools = new Map<string, RegisteredTool>();

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const server: any = {
    registerTool(
      name: string,
      config: { description?: string; inputSchema?: { shape: unknown } },
      callback: RegisteredTool["callback"]
    ) {
      // Tests treat the schema as the raw Zod shape, as v1 registered it.
      tools.set(name, {
        name,
        schema: config.inputSchema?.shape ?? {},
        callback,
      });
    },
  };

  registerDocumentTools(server, api, fileInput);
  registerDocumentVersionTools(server, api, fileInput);
  registerTagTools(server, api);
  registerCorrespondentTools(server, api);
  registerDocumentTypeTools(server, api);
  registerCustomFieldTools(server, api);
  registerStoragePathTools(server, api);
  registerSavedViewTools(server, api);
  registerShareLinkTools(server, api);
  registerWorkflowTools(server, api);
  registerMailTools(server, api);
  registerSystemTools(server, api);

  async function callToolRaw(name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
    const tool = tools.get(name);
    if (!tool) throw new Error(`Tool not registered: ${name}`);
    // Apply the tool's Zod schema like the real MCP SDK does, so e2e tests
    // exercise the full input pipeline (schema validation + body + API).
    const validated = z.object(tool.schema as z.ZodRawShape).parse(args);
    return tool.callback(validated as Record<string, unknown>);
  }

  return {
    api,
    callToolRaw,
    async callTool<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
      const result = await callToolRaw(name, args);
      const textItem = result.content.find((c) => c.type === "text");
      if (!textItem || !("text" in textItem)) {
        throw new Error(`Tool ${name} returned no text content`);
      }
      return JSON.parse(textItem.text) as T;
    },
  };
}
