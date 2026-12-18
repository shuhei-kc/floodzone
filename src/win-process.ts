/**
 * Windows only: which processes belong to a session.
 *
 * Windows has no process group that can be asked "is anyone left?" or
 * signalled as a whole, and a child does not disappear with its parent. So
 * the processes of a session are found by walking the process table from the
 * bridge downwards, and remembered together with their creation times. A pid
 * alone proves nothing, because Windows reuses pids; pid plus creation time
 * identifies a process.
 */
import { execFile } from "node:child_process";
import path from "node:path";

export type ProcessEntry = {
  pid: number;
  ppid: number;
  /** Creation time as a Windows file time. 0 when the system does not tell. */
  created: bigint;
  name: string;
};

export type ProcessTable = Map<number, ProcessEntry>;

const LIST_SCRIPT =
  "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,Name | ForEach-Object { " +
  "'{0} {1} {2} {3}' -f $_.ProcessId, $_.ParentProcessId, " +
  "$(if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() } else { 0 }), $_.Name }";

function powershellPath(): string {
  const root = process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows";
  return path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

export function parseProcessList(text: string): ProcessTable {
  const table: ProcessTable = new Map();
  for (const line of text.split(/\r?\n/)) {
    const match = /^([0-9]+) ([0-9]+) ([0-9]+) (.*)$/.exec(line.trim());
    if (match === null) {
      continue;
    }
    const pid = Number(match[1]);
    table.set(pid, {
      pid,
      ppid: Number(match[2]),
      created: BigInt(match[3] as string),
      name: match[4] as string,
    });
  }
  return table;
}

/** The current process table, or null when it cannot be read. Never rejects. */
export function listProcesses(timeoutMs = 20_000): Promise<ProcessTable | null> {
  return new Promise((resolve) => {
    try {
      execFile(
        powershellPath(),
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", LIST_SCRIPT],
        { windowsHide: true, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
        (error, stdout) => {
          if (error !== null) {
            resolve(null);
            return;
          }
          const table = parseProcessList(stdout);
          // An empty answer is a failed query, not an empty machine.
          resolve(table.size === 0 ? null : table);
        },
      );
    } catch {
      resolve(null);
    }
  });
}

/** True when no process has this pid. */
export function isPidFree(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ESRCH";
  }
}

type Member = { pid: number; created: bigint };

/** The processes of one session, collected from successive process tables. */
export class ProcessTree {
  private readonly members: Member[] = [];

  constructor(private readonly rootPid: number) {}

  private has(pid: number, created: bigint): boolean {
    return this.members.some((m) => m.pid === pid && m.created === created);
  }

  /**
   * Adds every process of the table that descends from a known member.
   *
   * `rootRunning` must be true only while the caller holds the root process
   * (its pid cannot have been reused then), so that the table's entry for the
   * root pid is certain to be the root itself.
   *
   * A process counts as the child of a member when it names the member's pid
   * as its parent and was created after the member. If that pid has since
   * been taken over by another process, only processes older than the new
   * owner can still be the member's children.
   */
  update(table: ProcessTable, rootRunning: boolean): void {
    if (rootRunning) {
      const root = table.get(this.rootPid);
      if (root !== undefined && !this.has(root.pid, root.created)) {
        this.members.push({ pid: root.pid, created: root.created });
      }
    }
    let grown = true;
    while (grown) {
      grown = false;
      for (const entry of table.values()) {
        if (entry.pid === 0 || this.has(entry.pid, entry.created)) {
          continue;
        }
        const holder = table.get(entry.ppid);
        const isChild = this.members.some((parent) => {
          if (parent.pid !== entry.ppid || entry.created < parent.created) {
            return false;
          }
          const reused = holder !== undefined && holder.created !== parent.created;
          return !reused || entry.created < (holder as ProcessEntry).created;
        });
        if (isChild) {
          this.members.push({ pid: entry.pid, created: entry.created });
          grown = true;
        }
      }
    }
  }

  /** Pids of everything ever seen in the tree, the root included. */
  pids(): number[] {
    return [...new Set(this.members.map((m) => m.pid))];
  }

  /** Members that the table still shows: same pid and same creation time. */
  alive(table: ProcessTable): ProcessEntry[] {
    const result: ProcessEntry[] = [];
    for (const member of this.members) {
      const entry = table.get(member.pid);
      if (entry !== undefined && entry.created === member.created) {
        result.push(entry);
      }
    }
    return result;
  }
}
