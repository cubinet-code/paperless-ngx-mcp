import { CallToolResult, InputRequiredResult, ServerContext } from "@modelcontextprotocol/server";
import { realpathSync } from "node:fs";
import path from "node:path";
import { isInside } from "./fileInput";

/** A tool's result: the answer, or (for tools behind the approval gate) a prompt. */
export type ToolResult = CallToolResult | InputRequiredResult;

export interface ErrorHandlingOptions {
  /** The tool's file folder (PAPERLESS_FILE_ROOT): paths inside it stay in error text. */
  fileRoot?: string;
}

const CREDENTIAL = /\b(?:Token|Bearer)\s+[^\s'"`,;)]+/g;
/**
 * An absolute path: quoted (may hold spaces), or standing on its own after
 * the start, a space, "(", "=" or ",". A path right after an HTTP method is
 * a Paperless API path ("(GET /tags/)") and is kept; so are URLs and words
 * like "and/or", whose slash isn't at the start of a token.
 */
const ABSOLUTE_PATH =
  /(['"`])((?:\/|[A-Za-z]:[\\/])[^'"`]*)\1|(?<=^|[\s(=,])(?<!\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) )((?:\/|[A-Za-z]:[\\/])[^\s'"`,;)]+)/g;

/** Hides credentials, and local paths outside `fileRoot`, in text shown to the client. */
export function scrubErrorText(text: string, fileRoot?: string): string {
  const roots: string[] = [];
  if (fileRoot) {
    roots.push(path.resolve(fileRoot));
    try {
      roots.push(realpathSync(fileRoot));
    } catch {
      // the lexical root still applies
    }
  }
  const keep = (p: string) => roots.some((root) => p === root || isInside(root, p));
  return text
    .replace(CREDENTIAL, "Token ***")
    .replace(ABSOLUTE_PATH, (match, quote: string | undefined, quoted: string | undefined, bare: string | undefined) => {
      const p = quoted ?? bare ?? "";
      if (keep(p)) return match;
      return quote ? `${quote}<path>${quote}` : "<path>";
    });
}

/**
 * Wraps every tool callback. A thrown error becomes the tool's error result
 * (the SDK does that); here its text loses tokens and local paths first.
 */
export const withErrorHandling = <Args>(
  cb: (args: Args, ctx: ServerContext) => Promise<ToolResult>,
  { fileRoot }: ErrorHandlingOptions = {}
): ((args: Args, ctx: ServerContext) => Promise<ToolResult>) => {
  return async (args, ctx) => {
    try {
      return await cb(args, ctx);
    } catch (err: unknown) {
      const error = err instanceof Error ? err : new Error(String(err));
      error.message = scrubErrorText(error.message, fileRoot);
      throw error;
    }
  };
};
