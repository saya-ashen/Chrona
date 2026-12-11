import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterDatabaseCommit, DatabasePostCommitError, db, withDatabaseTransaction } from "./index";

let root: string;
let databasePath: string;
let originalDatabaseUrl: string | undefined;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "chrona-transaction-test-"));
  databasePath = join(root, "test.db");
  originalDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = `file:${databasePath}`;
});

function persistedWorkspaceIds(prefix: string): string[] {
  const reader = new Database(databasePath, { readonly: true });
  try {
    return reader.query<{ id: string }, [string]>('SELECT id FROM "Workspace" WHERE id LIKE ? ORDER BY id')
      .all(`${prefix}-%`).map(({ id }) => id);
  } finally {
    reader.close();
  }
}

function workspace(id: string) {
  return { id, name: id };
}

afterAll(async () => {
  try {
    await db.$disconnect();
  } finally {
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
    rmSync(root, { recursive: true, force: true });
  }
});

test("nested interactive and batch work commits once before receipts run", async () => {
  const receipts: Array<{ source: string; visible: string[] }> = [];
  const receipt = (source: string) => () => receipts.push({ source, visible: persistedWorkspaceIds("compose") });

  const result = await withDatabaseTransaction(async () => {
    await db.workspace.create({ data: workspace("compose-outer") });
    afterDatabaseCommit(receipt("outer"));
    const nested = await db.$transaction(async (tx) => {
      expect(await tx.workspace.findUnique({ where: { id: "compose-outer" } })).toMatchObject({ id: "compose-outer" });
      await withDatabaseTransaction(async () => {
        await db.$transaction([
          db.workspace.create({ data: workspace("compose-a") }),
          db.workspace.create({ data: workspace("compose-b") }),
        ]);
        afterDatabaseCommit(receipt("nested"));
      });
      return "composed";
    });
    expect(persistedWorkspaceIds("compose")).toEqual([]);
    expect(receipts).toEqual([]);
    return nested;
  });

  const visible = ["compose-a", "compose-b", "compose-outer"];
  expect(result).toBe("composed");
  expect(persistedWorkspaceIds("compose")).toEqual(visible);
  expect(receipts).toEqual([{ source: "outer", visible }, { source: "nested", visible }]);
  afterDatabaseCommit(receipt("no transaction"));
  expect(receipts).toHaveLength(3);
  expect(receipts.at(-1)).toEqual({ source: "no transaction", visible });
});

test("an outer fault rolls back completed nested work and discards its receipts before retry", async () => {
  let receipts = 0;
  const register = () => afterDatabaseCommit(() => { receipts += 1; });
  const run = (fail: boolean) => db.$transaction(async (tx) => {
    await tx.workspace.create({ data: workspace("rollback-outer") });
    await withDatabaseTransaction(async () => {
      register();
      await db.workspace.create({ data: workspace("rollback-inner") });
    });
    register();
    if (fail) throw new Error("injected before commit");
  });

  await expect(run(true)).rejects.toThrow("injected before commit");
  expect(persistedWorkspaceIds("rollback")).toEqual([]);
  expect(receipts).toBe(0);

  await run(false);
  expect(persistedWorkspaceIds("rollback")).toEqual(["rollback-inner", "rollback-outer"]);
  expect(receipts).toBe(2);
});

test("an overlapping transaction and root write survive rollback independently", async () => {
  const written = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const receipts: string[] = [];
  const aborted = withDatabaseTransaction(async () => {
    await db.workspace.create({ data: workspace("parallel-aborted") });
    afterDatabaseCommit(() => receipts.push("aborted"));
    written.resolve();
    await release.promise;
    throw new Error("abort first transaction");
  });
  const failure = aborted.catch((error: unknown) => error);
  try {
    await Promise.race([written.promise, aborted]);
    let outsideFinished = false;
    let secondEntered = false;
    const outsideWrite = db.workspace.create({ data: workspace("parallel-root") }).then(() => { outsideFinished = true; });
    const second = withDatabaseTransaction(async () => {
      secondEntered = true;
      const stale = await db.workspace.findUnique({ where: { id: "parallel-aborted" } });
      expect(stale).toBeNull();
      await db.workspace.create({ data: workspace("parallel-next") });
      afterDatabaseCommit(() => receipts.push("next"));
    });
    const done = Promise.all([outsideWrite, second]);
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(outsideFinished).toBe(false);
      expect(secondEntered).toBe(false);
      expect(persistedWorkspaceIds("parallel")).toEqual([]);
      expect(receipts).toEqual([]);
    } finally {
      release.resolve();
      await done;
    }
    expect(persistedWorkspaceIds("parallel")).toEqual(["parallel-next", "parallel-root"]);
    expect(receipts).toEqual(["next"]);
  } finally {
    release.resolve();
    expect(await failure).toEqual(new Error("abort first transaction"));
  }
});

test.each(["commit", "rollback"] as const)("late work inherited from a scope is rejected after %s", async (outcome) => {
  const release = Promise.withResolvers<void>();
  const prefix = `late-${outcome}`;
  function spawnLateWork() {
    return release.promise.then(() => {
      expect(() => db.workspace.create({ data: workspace(`${prefix}-write`) }))
        .toThrow("transaction scope has already closed");
      expect(() => db.$transaction(async () => undefined))
        .toThrow("transaction scope has already closed");
      expect(() => afterDatabaseCommit(() => { throw new Error("late receipt ran"); }))
        .toThrow("Cannot schedule work after a closed database transaction");
    });
  }
  const late: Promise<void>[] = [];
  const run = withDatabaseTransaction(async () => {
    await db.workspace.create({ data: workspace(`${prefix}-on-time`) });
    late.push(spawnLateWork());
    if (outcome === "rollback") throw new Error("rollback scope");
  });
  try {
    if (outcome === "rollback") await expect(run).rejects.toThrow("rollback scope");
    else await run;
  } finally {
    release.resolve();
    await Promise.all(late);
  }
  expect(persistedWorkspaceIds(prefix)).toEqual(outcome === "commit" ? [`${prefix}-on-time`] : []);
});

for (const outcome of ["commit", "rollback"] as const) {
  test(`[DB-041] a retained delegate cannot write after scope ${outcome}`, async () => {
    const delegate = db.workspace;
    const prefix = `retained-${outcome}`;
    const release = Promise.withResolvers<void>();
    const late: Promise<unknown>[] = [];
    const run = withDatabaseTransaction(async () => {
      await delegate.create({ data: workspace(`${prefix}-on-time`) });
      late.push(release.promise.then(async () => {
        await delegate.create({ data: workspace(`${prefix}-write`) });
      }).catch((error: unknown) => error));
      if (outcome === "rollback") throw new Error("rollback retained scope");
    });
    try {
      if (outcome === "rollback") await expect(run).rejects.toThrow("rollback retained scope");
      else await run;
    } finally {
      release.resolve();
    }
    const [result] = await Promise.all(late);
    expect(persistedWorkspaceIds(prefix)).toEqual(outcome === "commit" ? [`${prefix}-on-time`] : []);
    expect(result).toMatchObject({ message: "Database transaction scope has already closed" });
  });
}

test("[DB-040] a receipt failure is reported after the database commit has become durable", async () => {
  const visibleAtReceipt: string[][] = [];
  const run = withDatabaseTransaction(async () => {
    await db.workspace.create({ data: workspace("receipt-durable") });
    afterDatabaseCommit(() => {
      visibleAtReceipt.push(persistedWorkspaceIds("receipt"));
      throw new Error("injected receipt failure");
    });
  });

  await expect(run).rejects.toBeInstanceOf(DatabasePostCommitError);
  await expect(run).rejects.toMatchObject({ committed: true, cause: new Error("injected receipt failure") });
  expect(visibleAtReceipt).toEqual([["receipt-durable"]]);
  expect(persistedWorkspaceIds("receipt")).toEqual(["receipt-durable"]);
});

test("[DB-042] direct transaction entry rejects work inherited from a closed scope", async () => {
  const release = Promise.withResolvers<void>();
  const late: Promise<void>[] = [];
  try {
    await withDatabaseTransaction(async () => {
      late.push(release.promise.then(async () => {
        await expect(withDatabaseTransaction(async () => {
          await db.workspace.create({ data: workspace("closed-reopened") });
        })).rejects.toThrow("transaction scope has already closed");
      }));
    });
  } finally {
    release.resolve();
    await Promise.all(late);
  }
  expect(persistedWorkspaceIds("closed")).toEqual([]);
});

test("[DB-043] a throwing receipt does not suppress a separately registered receipt", async () => {
  const receipts: string[] = [];
  const run = withDatabaseTransaction(async () => {
    await db.workspace.create({ data: workspace("callbacks-durable") });
    afterDatabaseCommit(() => {
      receipts.push("first");
      throw new Error("first receipt failed");
    });
    afterDatabaseCommit(() => receipts.push("second"));
  });

  await expect(run).rejects.toThrow("first receipt failed");
  expect(persistedWorkspaceIds("callbacks")).toEqual(["callbacks-durable"]);
  expect(receipts).toEqual(["first", "second"]);
});

test("[DB-045] standalone Prisma reads see committed data during a long write", async () => {
  await db.workspace.create({ data: workspace("wal-before") });
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const write = db.$transaction(async tx => {
    await tx.workspace.create({ data: workspace("wal-during") });
    expect(await tx.workspace.count({ where: { id: { startsWith: "wal-" } } })).toBe(2);
    entered.resolve();
    await release.promise;
  });
  try {
    await Promise.race([entered.promise, write]);
    const read = db.workspace.findMany({ where: { id: { startsWith: "wal-" } }, select: { id: true } });
    const probe = db.$queryRaw<Array<{ ok: bigint }>>`SELECT 1 AS ok`;
    const timeout = Symbol("read blocked by writer");
    const result = await Promise.race([Promise.all([read, probe]), Bun.sleep(1_000).then(() => timeout)]);
    expect(result).toEqual([[{ id: "wal-before" }], [{ ok: 1n }]]);
  } finally {
    release.resolve();
    await write;
  }
  expect(await db.workspace.count({ where: { id: { startsWith: "wal-" } } })).toBe(2);
});
