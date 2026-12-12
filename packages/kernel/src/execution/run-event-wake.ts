import { afterDatabaseCommit } from "@chrona/db";

const listeners = new Map<string, Set<() => void>>();

export function wakeRunReaders(runId: string) {
  afterDatabaseCommit(() => {
    for (const wake of listeners.get(runId) ?? []) wake();
  });
}

/** Subscribe before reading the database so a concurrent commit cannot be missed. */
export function watchRunEvents(runId: string, waitMs: number) {
  const signal = Promise.withResolvers<boolean>();
  const wake = () => signal.resolve(true);
  const group = listeners.get(runId) ?? new Set();
  group.add(wake);
  listeners.set(runId, group);
  const timeout = setTimeout(() => signal.resolve(false), waitMs);
  return {
    changed: signal.promise,
    close() {
      clearTimeout(timeout);
      group.delete(wake);
      if (!group.size) listeners.delete(runId);
    },
  };
}
