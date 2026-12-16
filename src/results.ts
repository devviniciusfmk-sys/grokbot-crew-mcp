export interface ToolResult {
  [key: string]: unknown;
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

export class ToolError extends Error {
  override name = "ToolError";
}

export function ok(data: unknown): ToolResult {
  const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  return { content: [{ type: "text", text }] };
}

export function fail(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

/** Every thrown error becomes an isError result the model can read, not a protocol error. */
export function safely<A>(handler: (args: A) => Promise<ToolResult> | ToolResult) {
  return async (args: A): Promise<ToolResult> => {
    try {
      return await handler(args);
    } catch (error) {
      if (error instanceof ToolError) return fail(error.message);
      // Name only: a message can carry text from outside (a bot, a webhook).
      process.stderr.write(`tool error: ${error instanceof Error ? error.name : "unknown"}\n`);
      return fail("Something went wrong on the server. Check its logs.");
    }
  };
}
