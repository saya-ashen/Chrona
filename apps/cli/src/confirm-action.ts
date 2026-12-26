import { createInterface } from "node:readline/promises";

export async function confirmAction(message: string, yes = false) {
  console.log(message);
  if (yes) return;
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Review this operation and confirm with --yes");
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    if (!/^y(es)?$/i.test((await terminal.question("Continue? [y/N] ")).trim())) throw new Error("Operation cancelled");
  } finally { terminal.close(); }
}
