import { describe, expect, it } from "vitest";
import { parseProcessList, ProcessTree, type ProcessTable } from "../../src/win-process.js";

/** A process table from `pid ppid created name` rows. */
function table(...rows: Array<[number, number, number, string]>): ProcessTable {
  return parseProcessList(rows.map((r) => r.join(" ")).join("\r\n"));
}

const pidsAlive = (tree: ProcessTree, t: ProcessTable) =>
  tree
    .alive(t)
    .map((e) => e.pid)
    .sort((a, b) => a - b);

describe("parseProcessList", () => {
  it("reads pid, parent, creation time and a name with spaces; skips anything else", () => {
    const t = parseProcessList("0 0 0 System Idle Process\r\n\r\nnoise\r\n812 4 134105000000000000 My Engine.exe\r\n");
    expect([...t.keys()]).toEqual([0, 812]);
    expect(t.get(812)).toEqual({ pid: 812, ppid: 4, created: 134105000000000000n, name: "My Engine.exe" });
  });
});

describe("ProcessTree", () => {
  it("collects the whole chain below the root, and nothing beside it", () => {
    const t = table(
      [100, 1, 10, "node.exe"], // the launcher
      [101, 100, 11, "node.exe"], // the bridge
      [102, 101, 12, "cmd.exe"],
      [103, 102, 13, "python.exe"],
      [104, 103, 14, "engine.exe"],
      [200, 1, 5, "explorer.exe"],
      [201, 200, 20, "notepad.exe"],
    );
    const tree = new ProcessTree(100);
    tree.update(t, true);
    expect(pidsAlive(tree, t)).toEqual([100, 101, 102, 103, 104]);
  });

  it("does not adopt the root pid's current owner once the root is no longer held", () => {
    const tree = new ProcessTree(100);
    // Never seen while running; pid 100 now belongs to somebody else.
    const t = table([100, 1, 50, "stranger.exe"], [150, 100, 51, "strangers-child.exe"]);
    tree.update(t, false);
    expect(pidsAlive(tree, t)).toEqual([]);
  });

  it("still knows an engine whose parents have exited", () => {
    const tree = new ProcessTree(100);
    tree.update(table([100, 1, 10, "node.exe"], [101, 100, 11, "node.exe"], [102, 101, 12, "cmd.exe"], [103, 102, 13, "python.exe"]), true);
    const later = table([103, 102, 13, "python.exe"], [104, 103, 30, "engine.exe"]);
    tree.update(later, false);
    // python is remembered, and the engine it started since then is found through it.
    expect(pidsAlive(tree, later)).toEqual([103, 104]);
  });

  it("does not mistake a process that reuses a pid for a member", () => {
    const tree = new ProcessTree(100);
    tree.update(table([100, 1, 10, "node.exe"], [101, 100, 11, "node.exe"], [102, 101, 12, "cmd.exe"]), true);
    // Everything of ours is gone; pid 102 was handed to a new, unrelated process.
    const later = table([102, 900, 40, "chrome.exe"]);
    tree.update(later, false);
    expect(pidsAlive(tree, later)).toEqual([]);
    expect(tree.pids()).toContain(102); // The pid is in use, which is why the table has to be consulted.
  });

  it("does not adopt the children of a process that reuses a member's pid", () => {
    const tree = new ProcessTree(100);
    tree.update(table([100, 1, 10, "node.exe"], [101, 100, 11, "node.exe"], [102, 101, 12, "cmd.exe"]), true);
    const later = table(
      [102, 900, 40, "chrome.exe"], // reuses the pid of our cmd.exe
      [300, 102, 41, "chrome.exe"], // its child: created after the reuse
      [103, 102, 13, "python.exe"], // ours: created before the reuse, by the old 102
    );
    tree.update(later, false);
    expect(pidsAlive(tree, later)).toEqual([103]);
  });

  it("ignores a process that is older than the member it names as parent", () => {
    const tree = new ProcessTree(100);
    // pid 100 belonged to another process before; its old child is still around.
    const t = table([100, 1, 50, "node.exe"], [77, 100, 20, "old-orphan.exe"]);
    tree.update(t, true);
    expect(pidsAlive(tree, t)).toEqual([100]);
  });
});
