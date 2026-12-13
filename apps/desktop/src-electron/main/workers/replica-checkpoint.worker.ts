import { parentPort, workerData } from "node:worker_threads";
import { encodeCheckpointPart } from "@tau/database-replication/checkpoint-transfer";

const part = encodeCheckpointPart(workerData);
const bytes = Uint8Array.from(part.bytes);
parentPort?.postMessage({ bytes, digest: part.digest }, [bytes.buffer]);
