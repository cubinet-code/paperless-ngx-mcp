import { CallToolResult, ServerContext } from "@modelcontextprotocol/server";

export const withErrorHandling = <Args>(
  cb: (args: Args, ctx: ServerContext) => Promise<CallToolResult>
): ((args: Args, ctx: ServerContext) => Promise<CallToolResult>) => {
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
