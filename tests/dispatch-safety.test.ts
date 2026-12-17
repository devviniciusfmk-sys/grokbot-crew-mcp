import { afterEach, describe, expect, test } from "vitest";
import { ADMIN, type Board, isError, jsonOf, startBoard, textOf } from "./support/board.js";

let board: Board;
afterEach(async () => board?.close());

const job = {
  bot: "vagas",
  title: "Find junior roles",
  instructions: "SECRET-INSTRUCTIONS-MARKER",
};
const dispatch = (args: Record<string, unknown>) =>
  board
    .connect(ADMIN)
    .then((admin) => admin.callTool({ name: "dispatch_task", arguments: { ...job, ...args } }));

describe("limits and duplicates (M-016 review)", () => {
  test("the same clientKey sent twice at the same time calls the webhook once", async () => {
    board = await startBoard();
    board.webhook.state.delayMs = 100;
    const results = await Promise.all([
      dispatch({ clientKey: "same" }),
      dispatch({ clientKey: "same" }),
    ]);
    expect(board.webhook.calls).toHaveLength(1);
    expect(results.filter(isError)).toHaveLength(1);
    expect(textOf(results.find(isError))).toMatch(/being sent right now/);
  });

  test("two keys racing for the last slot: only one gets through", async () => {
    board = await startBoard({ dailyDispatchLimit: 1 });
    board.webhook.state.delayMs = 100;
    await Promise.all([dispatch({ clientKey: "a" }), dispatch({ clientKey: "b" })]);
    expect(board.webhook.calls).toHaveLength(1);
  });

  test("a failed try counts toward the limit", async () => {
    board = await startBoard({ dailyDispatchLimit: 2 });
    board.webhook.state.status = 500;
    await dispatch({ clientKey: "k" });
    board.webhook.state.status = 200;
    await dispatch({ clientKey: "k" });
    const third = await dispatch({ clientKey: "other" });
    expect(textOf(third)).toMatch(/Daily limit of 2/);
    expect(board.webhook.calls).toHaveLength(2);
  });

  test("no answer in time is uncertain: a retry waits for confirmResend", async () => {
    board = await startBoard();
    board.webhook.state.delayMs = 800;
    const first = await dispatch({ clientKey: "slow" });
    expect(textOf(first)).toMatch(/may have started.*confirmResend/s);
    board.webhook.state.delayMs = 0;
    const retry = await dispatch({ clientKey: "slow" });
    expect(textOf(retry)).toMatch(/no clear answer/);
    expect(board.webhook.calls).toHaveLength(1);
    const forced = jsonOf(await dispatch({ clientKey: "slow", confirmResend: true }));
    expect(forced.task.delivery).toBe("sent");
    expect(board.webhook.calls).toHaveLength(2);
  });

  test("a task cancelled after a failure is never sent again", async () => {
    board = await startBoard();
    const admin = await board.connect(ADMIN);
    board.webhook.state.status = 503;
    await dispatch({ clientKey: "c" });
    const [task] = board.store.list();
    await admin.callTool({ name: "cancel_task", arguments: { id: task?.id } });
    board.webhook.state.status = 200;
    const again = await dispatch({ clientKey: "c" });
    expect(textOf(again)).toMatch(/is cancelled/);
    expect(board.webhook.calls).toHaveLength(1);
  });
});

describe("what goes out and what comes back", () => {
  test("the webhook body has exactly the id, title, mission, role and how to answer", async () => {
    board = await startBoard();
    await dispatch({ mission: "M-016-x" });
    expect(Object.keys(board.webhook.calls[0]?.body ?? {}).sort()).toEqual([
      "how_to_answer",
      "mission",
      "role",
      "task_id",
      "title",
    ]);
    expect(JSON.stringify(board.webhook.calls[0]?.body)).not.toContain(
      "SECRET-INSTRUCTIONS-MARKER",
    );
  });

  test("a redirect is refused, not followed", async () => {
    board = await startBoard();
    board.webhook.state.status = 307;
    board.webhook.state.location = "https://example.com/elsewhere";
    const result = await dispatch({});
    expect(textOf(result)).toMatch(/redirect \(HTTP 307\)\. Not followed/);
    expect(board.webhook.calls).toHaveLength(1);
  });

  test("the answer is a short summary, also when the key repeats after done", async () => {
    board = await startBoard();
    const first = jsonOf(await dispatch({ clientKey: "d" }));
    expect(Object.keys(first.task).sort()).toEqual([
      "bot",
      "delivery",
      "dispatchedAt",
      "id",
      "status",
    ]);
    board.store.setStatus(first.task.id, "done", "RESULT-MARKER");
    const again = await dispatch({ clientKey: "d" });
    expect(textOf(again)).not.toContain("SECRET-INSTRUCTIONS-MARKER");
    expect(textOf(again)).not.toContain("RESULT-MARKER");
  });
});
