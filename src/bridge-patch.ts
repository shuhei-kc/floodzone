/**
 * Prepares the usi-csa-bridge bundle that floodzone launches.
 *
 * The pinned bundle is used unmodified except for one statement. When a
 * Game_Summary's Position block contains moves, the original adds one
 * Increment per move to the remaining time. ShogiZone puts a prescribed
 * opening into Position and starts both clocks at Total_Time, so the original
 * would tell the engine it has more time than it really has. The patched
 * statement subtracts each Position move's elapsed time and never adds
 * Increment. The result is never larger than what either convention gives, so
 * a mismatch can only make the engine play faster, never lose on time.
 *
 * The patched copy is written next to the original so that its require()
 * calls resolve to exactly the same modules. Everything is verified by
 * SHA-256; on any mismatch floodzone refuses to start.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

export const BRIDGE_PACKAGE = "usi-csa-bridge";
export const BRIDGE_VERSION = "1.30.0";
export const BRIDGE_ORIGINAL_FILE = "index.js";
export const BRIDGE_ORIGINAL_SHA256 =
  "2b6bc129bcab4db4689bc4203b68822d52acbe3494eba5bf22f505259bc081e4";
/** Bump the number in the file name whenever the patch changes. */
export const BRIDGE_PATCHED_FILE = "index.floodzone-1.js";
export const BRIDGE_PATCHED_SHA256 =
  "67445edeb66c8da28d61049de9edde10e37a4571b6f51829a9894fdc2e537d48";

export const PATCH_SEARCH =
  "const t=(0,i.reverseColor)(e.nextColor);this.updateTime(t,e.elapsedMs)}this._state=n.READY";
export const PATCH_REPLACE =
  "const t=(0,i.reverseColor)(e.nextColor);this.playerStates[t].time=Math.max(this.playerStates[t].time-e.elapsedMs/this.gameSummary.players[t].time.timeUnitMs,0)}this._state=n.READY";

export class BridgePatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BridgePatchError";
  }
}

export function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) {
      return count;
    }
    count += 1;
    from = at + needle.length;
  }
}

/** Applies the patch to the bundle source. The target must occur exactly once. */
export function patchBridgeSource(source: string): string {
  const occurrences = countOccurrences(source, PATCH_SEARCH);
  if (occurrences !== 1) {
    throw new BridgePatchError(
      `patch target must occur exactly once in the bridge bundle, found ${occurrences}`,
    );
  }
  const at = source.indexOf(PATCH_SEARCH);
  return source.slice(0, at) + PATCH_REPLACE + source.slice(at + PATCH_SEARCH.length);
}

/** Directory of the installed usi-csa-bridge package. */
export function resolveBridgeDir(): string {
  const require = createRequire(import.meta.url);
  return path.dirname(require.resolve(`${BRIDGE_PACKAGE}/package.json`));
}

export type PreparedBridge = {
  /** Absolute path of the patched bundle to run with node. */
  scriptPath: string;
  version: string;
  /** False when a verified patched copy already existed. */
  created: boolean;
};

/**
 * Verifies the installed bridge and makes sure a verified patched copy exists.
 * Synchronous on purpose: it runs once at startup, before any session exists.
 */
export function prepareBridge(bridgeDir: string = resolveBridgeDir()): PreparedBridge {
  const packageJsonPath = path.join(bridgeDir, "package.json");
  let version: unknown;
  try {
    version = (JSON.parse(fs.readFileSync(packageJsonPath, "utf8")) as { version?: unknown })
      .version;
  } catch (e) {
    throw new BridgePatchError(`cannot read ${packageJsonPath}: ${String(e)}`);
  }
  if (version !== BRIDGE_VERSION) {
    throw new BridgePatchError(
      `${BRIDGE_PACKAGE} version must be ${BRIDGE_VERSION}, found ${String(version)} in ${bridgeDir}`,
    );
  }

  const originalPath = path.join(bridgeDir, BRIDGE_ORIGINAL_FILE);
  let original: Buffer;
  try {
    original = fs.readFileSync(originalPath);
  } catch (e) {
    throw new BridgePatchError(`cannot read ${originalPath}: ${String(e)}`);
  }
  const originalHash = sha256(original);
  if (originalHash !== BRIDGE_ORIGINAL_SHA256) {
    throw new BridgePatchError(
      `${originalPath} has unexpected sha256 ${originalHash} (expected ${BRIDGE_ORIGINAL_SHA256})`,
    );
  }

  const patchedPath = path.join(bridgeDir, BRIDGE_PATCHED_FILE);
  if (readHashOrNull(patchedPath) === BRIDGE_PATCHED_SHA256) {
    return { scriptPath: patchedPath, version: BRIDGE_VERSION, created: false };
  }

  const patched = Buffer.from(patchBridgeSource(original.toString("utf8")), "utf8");
  const patchedHash = sha256(patched);
  if (patchedHash !== BRIDGE_PATCHED_SHA256) {
    throw new BridgePatchError(
      `patched bundle has unexpected sha256 ${patchedHash} (expected ${BRIDGE_PATCHED_SHA256})`,
    );
  }

  // Write to a temporary file and rename, so a concurrent reader never sees a
  // half-written bundle.
  const tempPath = `${patchedPath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tempPath, patched, { mode: 0o644 });
    fs.renameSync(tempPath, patchedPath);
  } catch (e) {
    fs.rmSync(tempPath, { force: true });
    throw new BridgePatchError(`cannot write ${patchedPath}: ${String(e)}`);
  }
  const writtenHash = readHashOrNull(patchedPath);
  if (writtenHash !== BRIDGE_PATCHED_SHA256) {
    throw new BridgePatchError(
      `${patchedPath} has unexpected sha256 ${String(writtenHash)} after writing`,
    );
  }
  return { scriptPath: patchedPath, version: BRIDGE_VERSION, created: true };
}

function readHashOrNull(filePath: string): string | null {
  try {
    return sha256(fs.readFileSync(filePath));
  } catch {
    return null;
  }
}
