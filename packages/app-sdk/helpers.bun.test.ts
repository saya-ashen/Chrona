import { expect, test } from "bun:test";
import { createApplicationCall, ModelError, readItems, type CallOptions, type CallTarget } from "./helpers";

test("readItems follows pages until null cursor and rejects non-advancing cursors", async () => {
  const calls: Record<string, unknown>[] = [];
  const items = await readItems<number>(async (_target, args) => {
    calls.push(args);
    return args.cursor ? { items: [2], nextCursor: null } : { items: [1], nextCursor: "next" };
  }, "modules.list", { limit: 1 });
  expect(items).toEqual([1, 2]);
  expect(calls).toEqual([{ limit: 1 }, { limit: 1, cursor: "next" }]);
  await expect(readItems(async () => ({ items: [], nextCursor: "same" }), "modules.list")).rejects.toThrow("cursor did not advance");
});

test("applicationCall resolves symbolic dependencies, preserves receipt query keys and rejects command-key aliases in args", async () => {
  const recorded: { target: CallTarget; args?: Record<string, unknown>; options?: CallOptions }[] = [];
  const deps: Record<string, string> = { web: "web-mod-id", notify: "notify-mod-id" };
  const applicationCall = createApplicationCall(async <T>(target: CallTarget, args?: Record<string, unknown>, options?: CallOptions) => {
    recorded.push({ target, args, options });
    return { target, args, options, items: [1], nextCursor: "more" } as T;
  }, () => deps);

  const page = await applicationCall<{ items: number[]; nextCursor: string }>("modules.list", { limit: 1 });
  expect(page.items).toEqual([1]);
  expect(page.nextCursor).toBe("more");

  expect(await applicationCall("web.catalog", { sdk: true })).toMatchObject({
    target: { moduleId: "web-mod-id", tool: "catalog" },
    args: { sdk: true },
  });

  expect(await applicationCall("modules.tools", { target: "notify.send" })).toMatchObject({
    target: "modules.tools",
    args: { target: { moduleId: "notify-mod-id", tool: "send" } },
  });

  const explicitTarget = { moduleId: "discovered-id", tool: "read" };
  expect(await applicationCall(explicitTarget, { requestKey: "business-key" }, { key: "explicit-key" })).toMatchObject({
    target: explicitTarget,
    args: { requestKey: "business-key" },
    options: { key: "explicit-key" },
  });

  // Querying durable receipts legitimately passes requestKey as query input.
  expect(await applicationCall("modules.receipt", { requestKey: "submission-1" })).toMatchObject({
    target: "modules.receipt",
    args: { requestKey: "submission-1" },
  });
  expect(await applicationCall("agent.recover", { requestKey: "run-1" })).toMatchObject({
    target: "agent.recover",
    args: { requestKey: "run-1" },
  });

  for (const alias of ["requestKey", "request-key", "commandKey", "command-key"]) {
    await expect(applicationCall("modules.submit", { [alias]: "conflict" }, { key: "explicit" })).rejects.toMatchObject({ code: "invalid" });
  }
  await expect(applicationCall("missing.tool", {})).rejects.toBeInstanceOf(ModelError);
  await expect(applicationCall("missing.tool", {})).rejects.toMatchObject({ code: "not_found" });
  expect(recorded).toHaveLength(6);

  const options = { expectedTarget: { moduleId: "pinned-id", hash: "pinned-version" }, key: "command" };
  await applicationCall("web.catalog.more", {}, options);
  await applicationCall("web");
  expect(recorded.slice(-2)).toEqual([
    { target: { moduleId: "pinned-id", tool: "catalog.more" }, args: {}, options },
    { target: { moduleId: "web-mod-id", tool: "" }, args: {}, options: {} },
  ]);
});

test("readItems preserves filters across empty pages and rejects a longer cursor cycle", async () => {
  const cursors: unknown[] = [];
  const args = { cursor: "initial", limit: 1 };
  const read = async (target: string, page: Record<string, unknown>) => {
    expect(target).toBe("modules.list");
    expect(page.limit).toBe(1);
    cursors.push(page.cursor);
    return page.cursor === "initial" ? { items: [], nextCursor: "a" }
      : page.cursor === "a" ? { items: [1], nextCursor: "b" } : { items: [], nextCursor: "a" };
  };
  await expect(readItems(read, "modules.list", args)).rejects.toThrow("cursor did not advance");
  expect(cursors).toEqual(["initial", "a", "b"]);
  expect(args).toEqual({ cursor: "initial", limit: 1 });
  await expect(readItems(async () => ({ items: [] }), "modules.list")).resolves.toEqual([]);
  const failure = new Error("directory unavailable");
  await expect(readItems(async () => { throw failure; }, "modules.list")).rejects.toBe(failure);
});
