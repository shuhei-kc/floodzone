/**
 * Single-instance lock. Two floodzone processes using the same account would
 * log each other out, possibly in the middle of a game.
 */
import fs from "node:fs";

export class LockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LockError";
  }
}

function isProcessGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    // Only "no such process" proves the owner is gone. EPERM means it exists.
    return (e as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** The pid of the running floodzone that holds the lock, or null when there is none. */
export function lockHolder(lockPath: string): number | null {
  let owner: string;
  try {
    owner = fs.readFileSync(lockPath, "utf8").trim();
  } catch {
    return null;
  }
  const pid = /^[0-9]+$/.test(owner) ? Number(owner) : Number.NaN;
  if (!Number.isInteger(pid) || pid <= 0 || isProcessGone(pid)) {
    return null;
  }
  return pid;
}

/**
 * Creates the lock file and returns a function that removes it.
 * An existing lock is taken over only when its owner provably no longer exists.
 * Synchronous: it runs once at startup, before any session.
 */
export function acquireLock(lockPath: string): () => void {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.writeFileSync(lockPath, `${process.pid}\n`, { flag: "wx", mode: 0o644 });
      let released = false;
      return () => {
        if (released) {
          return;
        }
        released = true;
        try {
          if (fs.readFileSync(lockPath, "utf8").trim() === String(process.pid)) {
            fs.unlinkSync(lockPath);
          }
        } catch {
          // Already gone.
        }
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") {
        throw new LockError(`cannot create ${lockPath}: ${(e as Error).message}`);
      }
    }
    let owner: string;
    try {
      owner = fs.readFileSync(lockPath, "utf8").trim();
    } catch {
      continue; // Removed in the meantime; try again.
    }
    const pid = /^[0-9]+$/.test(owner) ? Number(owner) : Number.NaN;
    if (Number.isInteger(pid) && pid > 0 && isProcessGone(pid)) {
      fs.rmSync(lockPath, { force: true });
      continue;
    }
    throw new LockError(
      `another floodzone seems to be running (pid ${owner || "unknown"}, lock file ${lockPath}). ` +
        "If it is not, delete the lock file.",
    );
  }
  throw new LockError(`cannot acquire ${lockPath}`);
}
