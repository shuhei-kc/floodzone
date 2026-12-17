#!/usr/bin/env node
// A minimal USI engine for tests.
//
// MOCK_ENGINE_MODE=resign (default): answers every `go` with `bestmove resign`.
// MOCK_ENGINE_MODE=move: answers the first `go` with `bestmove 7g7f`, later ones with resign.
// MOCK_ENGINE_READY_MS: delay before `readyok` (default 0).
// MOCK_ENGINE_LOG: file that receives one line per started engine and per command.
import fs from "node:fs";
import readline from "node:readline";

const mode = process.env.MOCK_ENGINE_MODE ?? "resign";
const readyMs = Number(process.env.MOCK_ENGINE_READY_MS ?? "0");
const logPath = process.env.MOCK_ENGINE_LOG;
const log = (text) => {
  if (logPath) {
    fs.appendFileSync(logPath, `${process.pid} ${text}\n`);
  }
};
const out = (text) => process.stdout.write(`${text}\n`);

log("start");
let goCount = 0;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  log(`< ${line}`);
  if (line === "usi") {
    out("id name MockEngine");
    out("id author floodzone tests");
    out("option name USI_Hash type spin default 16 min 1 max 1024");
    out("option name USI_Ponder type check default false");
    out("usiok");
  } else if (line === "isready") {
    setTimeout(() => out("readyok"), readyMs);
  } else if (line.startsWith("go") && !line.startsWith("go ponder")) {
    goCount += 1;
    out(mode === "move" && goCount === 1 ? "bestmove 7g7f" : "bestmove resign");
  } else if (line === "quit") {
    log("quit");
    process.exit(0);
  }
});
rl.on("close", () => {
  log("stdin closed");
  process.exit(0);
});
process.on("SIGTERM", () => {
  log("SIGTERM");
  process.exit(0);
});
