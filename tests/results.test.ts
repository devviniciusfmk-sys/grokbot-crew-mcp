import { afterEach, expect, test, vi } from "vitest";
import { safely } from "../src/results.js";

afterEach(() => vi.restoreAllMocks());

test("unexpected errors log their name only, never their text", async () => {
  const writes: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    writes.push(String(chunk));
    return true;
  });
  const result = await safely(() => {
    throw new Error("OUTSIDE-TEXT-MARKER");
  })({});
  expect(writes.join("")).toContain("tool error: Error");
  expect(writes.join("")).not.toContain("OUTSIDE-TEXT-MARKER");
  expect(JSON.stringify(result)).not.toContain("OUTSIDE-TEXT-MARKER");
});
