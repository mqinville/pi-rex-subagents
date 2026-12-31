/** A parent pi in its own process, for CommsLab.crashDuring(): makes one tool call and stays until it is killed. */
import { readFileSync } from "node:fs";
import { CommsLab } from "./comms-lab.ts";

const { sessionId, dir, entries, name, params } = JSON.parse(readFileSync(process.argv[2], "utf8"));
setInterval(() => {}, 1000);
const lab = new CommsLab(sessionId);
await lab.takeOver(dir, entries);
await lab.tool(name, params);
