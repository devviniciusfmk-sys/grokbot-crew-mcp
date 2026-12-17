import type { IncomingMessage } from "node:http";

/** Our forms are tiny. Anything bigger is refused before we read it all. */
export const MAX_FORM_BYTES = 16 * 1024;

export class BodyTooLarge extends Error {
  override name = "BodyTooLarge";
}

export async function readBody(req: IncomingMessage): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_FORM_BYTES) throw new BodyTooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}
