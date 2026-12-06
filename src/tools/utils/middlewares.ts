import { CallToolResult, InputRequiredResult, ServerContext } from "@modelcontextprotocol/server";
import { realpathSync } from "node:fs";
import path from "node:path";
import { scrubCredentials } from "../../api/utils";
import { FileInputError, isInside } from "./fileInput";

/** A tool's result: the answer, or (for tools behind the approval gate) a prompt. */
export type ToolResult = CallToolResult | InputRequiredResult;

export interface ErrorHandlingOptions {
  /** The tool's file folder (PAPERLESS_FILE_ROOT): paths inside it stay in error text. */
  fileRoot?: string;
}

/**
 * An absolute path: quoted (may hold spaces), or standing on its own after
 * the start, a space, "(", "=" or ",". A path right after an HTTP method is
 * a Paperless API path ("(GET /tags/)") and is kept; so are URLs and words
 * like "and/or", whose slash isn't at the start of a token.
 */
const ABSOLUTE_PATH =
  /(['"`])((?:\/|[A-Za-z]:[\\/])[^'"`]*)\1|(?<=^|[\s(=,])(?<!\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) )((?:\/|[A-Za-z]:[\\/])[^\s'"`,;)]+)/g;

/** Hides local paths outside `fileRoot` in text shown to the client. */
export function scrubPaths(text: string, fileRoot?: string): string {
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
  return text.replace(ABSOLUTE_PATH, (match, quote: string | undefined, quoted: string | undefined, bare: string | undefined) => {
      const p = quoted ?? bare ?? "";
      if (keep(p)) return match;
      return quote ? `${quote}<path>${quote}` : "<path>";
    });
}

/**
 * Errors our own code raised about local files: file input refusals and
 * Node's file-system errors. Only these have local paths worth hiding;
 * Paperless's answers keep theirs (e.g. "/{created_year}/{title}").
 */
const isLocalError = (error: Error) =>
  error instanceof FileInputError || typeof (error as { syscall?: unknown }).syscall === "string";

/**
 * Wraps every tool callback. A thrown error becomes the tool's error result
 * (the SDK does that); here its text loses credentials, and local paths
 * outside `fileRoot`, first. (PaperlessAPI already replaced the client's own
 * token in the errors it raises.)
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
      let message = scrubCredentials(error.message);
      if (isLocalError(error)) message = scrubPaths(message, fileRoot);
      if (message === error.message) throw error;
      try {
        error.message = message;
      } catch {
        // a getter-only or frozen message; replaced below
      }
      throw error.message === message ? error : new Error(message);
    }
  };
};
