import { expect, test } from "bun:test";
import { once } from "node:events";
import { createConnection, createServer } from "node:net";
import fc from "fast-check";
import { moduleWireMessageSchema, moduleWireTransport } from "../contracts/src/steward/module-wire";
import { connectLoopbackChannel, createLoopbackChannel, type LoopbackChannel } from "./transport";

const frame = (value: unknown) => Buffer.from(`${JSON.stringify(value)}\n`);
const auth = (channel: LoopbackChannel) => ({ type: "auth", version: 1, token: channel.token });
const peer = (channel: LoopbackChannel) => createConnection({ host: "127.0.0.1", port: Number(new URL(channel.endpoint).port) });

test("generated legal wire frames survive byte splits and joins with no loss, duplication or reordering", async () => {
  const message = fc.oneof(
    fc.uuid().map(id => ({ id, ping: true as const })),
    fc.tuple(fc.uuid(), fc.jsonValue({ maxDepth: 2 })).map(([id, output]) => ({ id, result: { result: { text: "雪🙂\n", output } } })),
  );
  await fc.assert(fc.asyncProperty(
    fc.array(message, { minLength: 1, maxLength: 6 }),
    fc.uniqueArray(fc.nat(2000), { maxLength: 10 }),
    async (messages, offsets) => {
      const received: unknown[] = [];
      const complete = Promise.withResolvers<void>();
      const marker = { id: "end-of-sample", ping: true };
      const channel = await createLoopbackChannel({ onMessage(value) {
        received.push(value);
        if ((value as { id?: string }).id === marker.id) complete.resolve();
      } });
      const socket = peer(channel);
      try {
        await once(socket, "connect");
        for (const value of messages) expect(moduleWireMessageSchema.safeParse(value).success).toBe(true);
        const bytes = Buffer.concat([frame(auth(channel)), ...messages.map(frame), frame(marker)]);
        const unicode = bytes.indexOf(Buffer.from("🙂"));
        const cuts = [...new Set([...offsets, 1, ...(unicode < 0 ? [] : [unicode + 1])])]
          .filter(offset => offset > 0 && offset < bytes.length).sort((a, b) => a - b);
        let start = 0;
        for (const end of [...cuts, bytes.length]) {
          await new Promise<void>((resolve, reject) => socket.write(bytes.subarray(start, end), error => error ? reject(error) : resolve()));
          start = end;
        }
        await Promise.race([complete.promise, channel.closedWithError.then(error => { throw error; })]);
        // JSON encodes -0 as 0; compare with the values on the wire.
        expect(received).toEqual(JSON.parse(JSON.stringify([...messages, marker])));
      } finally { socket.destroy(); await channel.close(); }
    },
  ), { numRuns: 25 });
});

test("generated invalid handshakes cannot claim the channel and malformed frames stop delivery", async () => {
  const invalid = fc.oneof(
    fc.integer({ min: 2, max: 100 }).map(version => ({ version })),
    fc.string({ maxLength: 63 }).map(token => ({ token })),
    fc.uuid().map(extra => ({ extra })),
    fc.constant({ type: "ready" }),
  );
  const malformed = fc.constantFrom("\n", "{\n", "{bad}\n", "[1,]\n");
  await fc.assert(fc.asyncProperty(invalid, malformed, async (patch, badFrame) => {
    const received: unknown[] = [], disconnects: Error[] = [];
    const channel = await createLoopbackChannel({ onMessage: value => received.push(value), onDisconnect: error => disconnects.push(error) });
    const rejected = peer(channel);
    let accepted: ReturnType<typeof peer> | undefined;
    try {
      await once(rejected, "connect");
      const invalidAuth = { ...auth(channel), ...patch };
      expect(moduleWireMessageSchema.safeParse(invalidAuth).success).toBe(false);
      const rejectedClosed = once(rejected, "close");
      rejected.write(Buffer.concat([frame(invalidAuth), frame({ id: "forged", ping: true })]));
      await Promise.race([rejectedClosed, channel.ready.then(() => { throw new Error("Invalid handshake reached readiness"); })]);
      expect(channel.connected()).toBe(false);
      expect(disconnects).toEqual([]);
      expect(received).toEqual([]);

      accepted = peer(channel);
      await once(accepted, "connect");
      const good = { id: "delivered", ping: true };
      accepted.write(Buffer.concat([frame(auth(channel)), frame(good), Buffer.from(badFrame), frame({ id: "too-late", ping: true })]));
      await channel.ready;
      await expect(channel.closedWithError).resolves.toMatchObject({ message: "Invalid channel message" });
      await expect(channel.httpReady).rejects.toThrow("Invalid channel message");
      expect(received).toEqual([good]);
      expect(disconnects).toHaveLength(1);
    } finally { rejected.destroy(); accepted?.destroy(); await channel.close(); }
  }), {
    numRuns: 20,
    // Replay the strict-auth mutation with seed -1991319149 and path "0:0:0:0:0".
    examples: [[{ extra: "00000000-0000-1000-8000-000000000000" }, "\n"]],
  });
});

test("pre-ACK sends flush in order, HTTP readiness is single-use, and disconnect fires once per side", async () => {
  const serverMessages: unknown[] = [], clientMessages: unknown[] = [];
  const serverErrors: Error[] = [], clientErrors: Error[] = [];
  const clientReceived = Promise.withResolvers<void>();
  const sent = [null, [], { text: "多字节\n" }];
  const serverReceived = Promise.withResolvers<void>();
  const channel = await createLoopbackChannel({
    onMessage(value) { serverMessages.push(value); if (serverMessages.length === sent.length) serverReceived.resolve(); },
    onDisconnect: error => serverErrors.push(error),
  });
  const client = connectLoopbackChannel({
    endpoint: channel.endpoint, token: channel.token,
    onMessage(value) { clientMessages.push(value); clientReceived.resolve(); },
    onDisconnect: error => clientErrors.push(error),
  });
  try {
    expect(() => channel.send("too soon")).toThrow("Module disconnected");
    expect(() => client.send(undefined)).toThrow("Invalid or oversized channel message");
    for (const payload of sent) client.send(payload);
    await Promise.all([channel.ready, client.ready, serverReceived.promise]);
    expect(serverMessages).toEqual(sent);
    channel.send({ ok: true });
    await clientReceived.promise;
    expect(clientMessages).toEqual([{ ok: true }]);
    const endpoint = "http://127.0.0.1:65535";
    client.send({ type: "http-ready", endpoint });
    await expect(channel.httpReady).resolves.toEqual({ endpoint, token: channel.token });
    client.send({ type: "http-ready", endpoint });
    await expect(channel.closedWithError).resolves.toMatchObject({ message: "Invalid channel message" });
  } finally { await Promise.all([client.close(), client.close(), channel.close(), channel.close()]); }
  expect(serverErrors).toHaveLength(1);
  expect(clientErrors).toHaveLength(1);
  expect(channel.connected()).toBe(false);
  expect(() => client.send(null)).toThrow("Module disconnected");
  expect(() => channel.send(null)).toThrow("Module disconnected");
});

test("frame and pre-ACK queue limits use UTF-8 bytes and exclude LF from the frame size", async () => {
  const received = Promise.withResolvers<number>();
  const channel = await createLoopbackChannel({ onMessage: value => received.resolve(Buffer.byteLength(value as string)) });
  const client = connectLoopbackChannel({ endpoint: channel.endpoint, token: channel.token, onMessage() {} });
  try {
    const limit = moduleWireTransport.maxLineBytes;
    const exact = "é".repeat((limit - 2) / 2);
    expect(() => client.send(`${exact}x`)).toThrow("Invalid or oversized channel message");
    client.send(exact);
    expect(() => client.send(null)).toThrow("Channel send queue exceeded");
    await expect(received.promise).resolves.toBe(limit - 2);
  } finally { await Promise.all([client.close(), channel.close()]); }
});

test("a malformed ready ACK drops queued application frames without writing them", async () => {
  const received = Promise.withResolvers<string>();
  const server = createServer(socket => {
    let wire = "", answered = false;
    socket.on("data", (chunk: Buffer) => {
      wire += chunk.toString();
      if (!answered && wire.includes("\n")) {
        answered = true;
        socket.write(frame({ type: "ready", version: 1, extra: true }));
      }
    });
    socket.on("close", () => received.resolve(wire));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
  const token = "a".repeat(64);
  const client = connectLoopbackChannel({ endpoint: `tcp://127.0.0.1:${address.port}`, token, onMessage() {} });
  try {
    client.send({ id: "queued", ping: true });
    await expect(client.ready).rejects.toThrow("Invalid channel message");
    expect(await received.promise).toBe(frame({ type: "auth", version: 1, token }).toString());
  } finally {
    await client.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("invalid endpoints, handshake limits and idle peers cannot establish readiness", async () => {
  const onMessage = () => { throw new Error("unexpected message"); };
  for (const options of [{ authTimeoutMs: 0 }, { authTimeoutMs: Infinity }, { maxPendingConnections: 0 }, { maxPendingConnections: 1.5 }]) {
    await expect(createLoopbackChannel({ onMessage, ...options })).rejects.toThrow("Invalid channel limits");
  }
  const token = "a".repeat(64);
  for (const endpoint of ["http://127.0.0.1:1", "tcp://localhost:1", "tcp://127.0.0.1:0", "tcp://127.0.0.1:65536", "tcp://127.0.0.1:1/"]) {
    expect(() => connectLoopbackChannel({ endpoint, token, onMessage })).toThrow("Invalid loopback endpoint");
  }
  const channel = await createLoopbackChannel({ onMessage, authTimeoutMs: 500, maxPendingConnections: 1 });
  const idle = peer(channel);
  try {
    expect(() => connectLoopbackChannel({ endpoint: channel.endpoint, token: "invalid", onMessage })).toThrow("Invalid channel token");
    await once(idle, "close");
    expect(channel.connected()).toBe(false);
  } finally { idle.destroy(); await channel.close(); }
  await expect(channel.ready).rejects.toThrow("Module channel closed");
  await expect(channel.httpReady).rejects.toThrow("Module channel closed");
});
