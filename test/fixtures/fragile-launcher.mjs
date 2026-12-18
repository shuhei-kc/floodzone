#!/usr/bin/env node
// Stands in for the Windows launcher in tests: starts the real bridge as an
// ordinary child and passes its exit code on. A test can kill this process on
// its own (its pid is written to FRAGILE_LAUNCHER_PIDFILE), which leaves the
// bridge running and connected, like a launcher that dies in the middle of a
// game.
import { spawn } from "node:child_process";
import fs from "node:fs";

const bridge = process.env.FRAGILE_LAUNCHER_BRIDGE;
const pidFile = process.env.FRAGILE_LAUNCHER_PIDFILE;
if (!bridge || !pidFile) {
  process.stderr.write("fragile-launcher: FRAGILE_LAUNCHER_BRIDGE and FRAGILE_LAUNCHER_PIDFILE are required\n");
  process.exit(2);
}
fs.writeFileSync(pidFile, String(process.pid));
const child = spawn(process.execPath, [bridge, ...process.argv.slice(2)], { stdio: "inherit" });
child.on("error", () => process.exit(1));
child.on("exit", (code) => process.exit(code === null ? 1 : code));
