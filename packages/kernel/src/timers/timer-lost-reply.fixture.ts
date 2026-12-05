import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { moduleEventMessageSchema } from "@chrona/contracts/steward";
import { connectLoopbackChannel } from "chrona/transport";

const { CHRONA_TEST_ENDPOINT: endpoint, CHRONA_TEST_IPC_TOKEN: token, CHRONA_TEST_APP_DATA: dataDir } = process.env;
if (!endpoint || !token || !dataDir) throw new Error("Timer test peer is missing its connection environment");

const connection = connectLoopbackChannel({ endpoint, token, onMessage(message) {
  const { event } = moduleEventMessageSchema.parse(message);
  if (event.trigger.kind !== "timer") throw new Error("Expected a timer event");
  appendFileSync(join(dataDir, "effects.ndjson"), JSON.stringify(event.trigger) + "\n");
  process.exit(0);
} });
await connection.ready;
