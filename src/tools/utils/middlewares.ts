import { CallToolResult, InputRequiredResult, ServerContext } from "@modelcontextprotocol/server";

/** A tool's result: the answer, or (for tools behind the approval gate) a prompt. */
export type ToolResult = CallToolResult | InputRequiredResult;

export const withErrorHandling = <Args>(
  cb: (args: Args, ctx: ServerContext) => Promise<ToolResult>
): ((args: Args, ctx: ServerContext) => Promise<ToolResult>) => {
  return async (args, ctx) => {
    try {
      return await cb(args, ctx);
    } catch (err: unknown) {
      if (err instanceof Error) {
        throw err;
      }
      throw new Error(String(err));
    }
  };
};
