import { expect, mock, test } from "bun:test";
import type { ProviderAdapter } from "@chrona/contracts/steward";
import { providerStartGate } from "./provider-start";

const outcome = { outcome: "finished", sessionId: null, error: null } as const;

function provider() {
  const finished = Promise.withResolvers<Awaited<ReturnType<ProviderAdapter["start"]>["done"]>>();
  return { handle: { done: finished.promise, inject: mock(async () => {}), abort: mock(async () => {}) }, finished };
}

test("startup gate forwards pending input and the attached Provider's outcome", async () => {
  const gate = providerStartGate();
  const { handle, finished } = provider();
  const images = [{ mime: "image/png", base64: "AA==" }];
  const injected = gate.handle.inject("supplement", images);
  expect(handle.inject).toHaveBeenCalledTimes(0);
  gate.attach(handle);
  await injected;
  expect(handle.inject).toHaveBeenCalledTimes(1);
  expect(handle.inject).toHaveBeenCalledWith("supplement", images);
  await gate.handle.abort();
  expect(gate.stopped()).toBe(true);
  expect(handle.abort).toHaveBeenCalledTimes(1);
  await expect(gate.handle.inject("late")).rejects.toThrow("Provider launch is not active");
  expect(handle.inject).toHaveBeenCalledTimes(1);
  finished.resolve(outcome);
  expect(await gate.handle.done).toEqual(outcome);
});

test("attaching a late Provider preserves cancellation and never sends pending input", async () => {
  const gate = providerStartGate();
  const { handle, finished } = provider();
  const injected = gate.handle.inject("pending");
  await gate.handle.abort();
  gate.attach(handle);
  finished.resolve(outcome);
  expect(gate.stopped()).toBe(true);
  await expect(injected).rejects.toThrow("Provider launch is not active");
  expect(handle.inject).toHaveBeenCalledTimes(0);
  expect(await gate.handle.done).toMatchObject({ outcome: "failed", sessionId: null });
});

test.each(["abort", "fail"] as const)("startup %s releases pending input without delivering to a Provider", async action => {
  const gate = providerStartGate();
  const injected = gate.handle.inject("supplement");
  if (action === "abort") await gate.handle.abort();
  else gate.fail();
  expect(gate.stopped()).toBe(action === "abort");
  await expect(injected).rejects.toThrow("Provider launch is not active");
  expect(await gate.handle.done).toMatchObject({ outcome: "failed", sessionId: null });
});
