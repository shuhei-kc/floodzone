import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BRIDGE_ORIGINAL_FILE,
  BRIDGE_ORIGINAL_SHA256,
  BRIDGE_PATCHED_FILE,
  BRIDGE_PATCHED_SHA256,
  BRIDGE_VERSION,
  BridgePatchError,
  PATCH_REPLACE,
  PATCH_SEARCH,
  patchBridgeSource,
  prepareBridge,
  resolveBridgeDir,
  sha256,
} from "../../src/bridge-patch.js";

let dir: string;

beforeEach(() => {
  // Work on a copy so the test never depends on, or leaves, state in node_modules.
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "floodzone-patch-"));
  const source = resolveBridgeDir();
  for (const name of ["package.json", BRIDGE_ORIGINAL_FILE]) {
    fs.copyFileSync(path.join(source, name), path.join(dir, name));
  }
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("patchBridgeSource", () => {
  it("replaces the single target", () => {
    expect(patchBridgeSource(`a;${PATCH_SEARCH};b`)).toBe(`a;${PATCH_REPLACE};b`);
  });

  it("refuses when the target is missing or ambiguous", () => {
    expect(() => patchBridgeSource("nothing here")).toThrow(BridgePatchError);
    expect(() => patchBridgeSource(PATCH_SEARCH + PATCH_SEARCH)).toThrow(BridgePatchError);
  });

  it("changes nothing but the target in the real bundle", () => {
    const original = fs.readFileSync(path.join(dir, BRIDGE_ORIGINAL_FILE), "utf8");
    const patched = patchBridgeSource(original);
    const at = original.indexOf(PATCH_SEARCH);
    expect(patched.slice(0, at)).toBe(original.slice(0, at));
    expect(patched.slice(at + PATCH_REPLACE.length)).toBe(original.slice(at + PATCH_SEARCH.length));
    expect(patched).not.toContain(PATCH_SEARCH);
    // The replacement no longer adds Increment for moves in the Position block.
    expect(PATCH_REPLACE).not.toContain("updateTime");
    expect(PATCH_REPLACE).not.toContain("increment");
  });
});

describe("prepareBridge", () => {
  it("the installed package is the pinned one", () => {
    expect(sha256(fs.readFileSync(path.join(dir, BRIDGE_ORIGINAL_FILE)))).toBe(BRIDGE_ORIGINAL_SHA256);
  });

  it("creates a verified copy next to the original and leaves the original alone", () => {
    const result = prepareBridge(dir);
    expect(result).toEqual({
      scriptPath: path.join(dir, BRIDGE_PATCHED_FILE),
      version: BRIDGE_VERSION,
      created: true,
    });
    expect(sha256(fs.readFileSync(result.scriptPath))).toBe(BRIDGE_PATCHED_SHA256);
    expect(sha256(fs.readFileSync(path.join(dir, BRIDGE_ORIGINAL_FILE)))).toBe(BRIDGE_ORIGINAL_SHA256);
    expect(fs.readdirSync(dir).sort()).toEqual([BRIDGE_PATCHED_FILE, BRIDGE_ORIGINAL_FILE, "package.json"].sort());
  });

  it("reuses an existing verified copy", () => {
    prepareBridge(dir);
    const before = fs.statSync(path.join(dir, BRIDGE_PATCHED_FILE)).mtimeMs;
    expect(prepareBridge(dir).created).toBe(false);
    expect(fs.statSync(path.join(dir, BRIDGE_PATCHED_FILE)).mtimeMs).toBe(before);
  });

  it("replaces a damaged copy", () => {
    fs.writeFileSync(path.join(dir, BRIDGE_PATCHED_FILE), "damaged");
    expect(prepareBridge(dir).created).toBe(true);
    expect(sha256(fs.readFileSync(path.join(dir, BRIDGE_PATCHED_FILE)))).toBe(BRIDGE_PATCHED_SHA256);
  });

  it("refuses another version", () => {
    const file = path.join(dir, "package.json");
    const pkg = JSON.parse(fs.readFileSync(file, "utf8")) as { version: string };
    pkg.version = "1.29.2";
    fs.writeFileSync(file, JSON.stringify(pkg));
    expect(() => prepareBridge(dir)).toThrow(/version must be 1\.30\.0/);
    expect(fs.existsSync(path.join(dir, BRIDGE_PATCHED_FILE))).toBe(false);
  });

  it("refuses a modified original, even when a good copy exists", () => {
    prepareBridge(dir);
    fs.appendFileSync(path.join(dir, BRIDGE_ORIGINAL_FILE), "\n// changed\n");
    expect(() => prepareBridge(dir)).toThrow(/unexpected sha256/);
  });

  it("refuses a missing package", () => {
    expect(() => prepareBridge(path.join(dir, "missing"))).toThrow(BridgePatchError);
  });
});
