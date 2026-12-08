import { spawn } from "node:child_process";
import { Buffer } from "node:buffer";

export const ES_CONTINUOUS = 0x80000000;
export const ES_SYSTEM_REQUIRED = 0x00000001;
export const KEEP_AWAKE_FLAGS = 0x80000001; // ES_CONTINUOUS | ES_SYSTEM_REQUIRED (unsigned)

function isWindows(platform = process.platform) {
  return platform === "win32";
}

function sessionIdFromEvent(event) {
  const id = event?.data?.sessionID ?? event?.data?.session?.id ?? event?.data?.sessionId;
  return typeof id === "string" && id.length > 0 ? id : null;
}

export class KeepAwakeController {
  constructor(options = {}) {
    this.platform = options.platform ?? process.platform;
    this.pid = options.pid ?? process.pid;
    this.spawnHolder = options.spawnHolder;
    this.killHolder = options.killHolder;
    this.log = options.log ?? (() => {});
    this.active = new Map();
    this.holder = null;
    this.respawnTimer = null;
    this.respawnFailures = 0;
    this.maxRespawnAttempts = 10;
  }

  get activeCount() {
    return this.active.size;
  }

  get holding() {
    return !!(this.holder && this.holder.exitCode === null && !this.holder.killed);
  }

  acquire(sessionId) {
    if (!isWindows(this.platform) || !sessionId) return;
    const current = this.active.get(sessionId) ?? 0;
    this.active.set(sessionId, current + 1);
    if (current === 0) this._sync();
    else this._ensureHolder();
  }

  release(sessionId) {
    if (!isWindows(this.platform) || !sessionId) return;
    const current = this.active.get(sessionId);
    if (!current) return;
    if (current <= 1) this.active.delete(sessionId);
    else this.active.set(sessionId, current - 1);
    this._sync();
  }

  clearSession(sessionId) {
    if (!isWindows(this.platform) || !sessionId) return;
    if (!this.active.has(sessionId)) return;
    this.active.delete(sessionId);
    this._sync();
  }

  releaseAll() {
    this.active.clear();
    this._clearRespawnTimer();
    this._releaseHolder();
  }

  _sync() {
    if (this.active.size > 0) this._ensureHolder();
    else {
      this._clearRespawnTimer();
      this._releaseHolder();
    }
  }

  _clearRespawnTimer() {
    if (this.respawnTimer) {
      clearTimeout(this.respawnTimer);
      this.respawnTimer = null;
    }
  }

  _scheduleRespawn() {
    if (this.respawnTimer || this.active.size === 0 || this.holding) return;
    if (this.respawnFailures >= this.maxRespawnAttempts) {
      this.log("keep-awake holder failed too many times; stopping respawn attempts");
      return;
    }
    const delay = Math.min(1000 * 2 ** this.respawnFailures, 30000);
    this.respawnTimer = setTimeout(() => {
      this.respawnTimer = null;
      if (this.active.size > 0 && !this.holding) this._ensureHolder();
    }, delay);
    if (typeof this.respawnTimer.unref === "function") this.respawnTimer.unref();
  }

  _ensureHolder() {
    if (this.holding) return;
    if (typeof this.spawnHolder !== "function") return;
    try {
      this.holder = this.spawnHolder(this.pid);
      if (!this.holder) {
        this.respawnFailures += 1;
        this.log("failed to enable keep-awake: holder not created");
        this._scheduleRespawn();
        return;
      }
      if (typeof this.holder.unref === "function") {
        // Allow OpenCode to exit naturally; cleanup/parent-PID polling handles safety.
        this.holder.unref();
      }
      if (typeof this.holder.on === "function") {
        this.holder.on("exit", () => {
          const current = this.holder;
          if (current && current.exitCode !== null) {
            if (this.holder === current) this.holder = null;
            if (this.active.size > 0) {
              this.log("keep-awake holder exited unexpectedly; scheduling respawn");
              this._scheduleRespawn();
            }
          }
        });
      }
      this.respawnFailures = 0;
      this.log("keep-awake enabled");
    } catch (err) {
      this.holder = null;
      this.respawnFailures += 1;
      this.log("failed to enable keep-awake: " + (err?.message ?? err));
      this._scheduleRespawn();
    }
  }

  _releaseHolder() {
    const h = this.holder;
    if (!h) return;
    this.holder = null;
    try {
      if (typeof this.killHolder === "function") this.killHolder(h);
      else if (h.exitCode === null && !h.killed) h.kill();
    } catch (err) {
      this.log("failed to release keep-awake holder: " + (err?.message ?? err));
    }
    this.log("keep-awake disabled");
  }
}

function toEncodedPowerShellCommand(script) {
  // PowerShell -EncodedCommand expects UTF-16LE.
  return Buffer.from(script, "utf16le").toString("base64");
}

export function createPowerShellHolder(pid) {
  const parentPid = Number(pid);
  if (!Number.isInteger(parentPid) || parentPid <= 0) {
    throw new Error("invalid parent pid");
  }

  // Uses SetThreadExecutionState on a dedicated process.
  // ES_SYSTEM_REQUIRED | ES_CONTINUOUS prevents system sleep but allows display off/lock.
  // The process polls the parent PID and exits if the parent is gone (crash safety).
  // When killed or exited, Windows releases the execution state for that process/thread.
  const script = [
    "$ErrorActionPreference='SilentlyContinue'",
    "Add-Type -Namespace OpenCode -Name WinAwake -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint esFlags);'",
    "[void][OpenCode.WinAwake]::SetThreadExecutionState(" + KEEP_AWAKE_FLAGS + ")",
    "while (Get-Process -Id " + parentPid + " -ErrorAction SilentlyContinue) { Start-Sleep -Seconds 5 }",
  ].join("; ");

  const child = spawn(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-EncodedCommand", toEncodedPowerShellCommand(script)],
    {
      windowsHide: true,
      stdio: "ignore",
      detached: false,
    },
  );
  return child;
}

export function killHolder(child) {
  if (!child) return;
  try {
    if (child.exitCode === null && !child.killed) child.kill();
  } catch {
    // Best effort. Holder also exits when parent PID disappears.
  }
}

export function createWinAwake(options = {}) {
  const controller = new KeepAwakeController({
    platform: options.platform ?? process.platform,
    pid: options.pid ?? process.pid,
    spawnHolder: options.spawnHolder ?? createPowerShellHolder,
    killHolder: options.killHolder ?? killHolder,
    log: options.log ?? (() => {}),
  });

  const handleEvent = (event) => {
    const type = event?.type;
    const id = sessionIdFromEvent(event);
    switch (type) {
      case "session.execution.started":
        if (id) controller.acquire(id);
        break;
      case "session.execution.succeeded":
      case "session.execution.failed":
      case "session.execution.interrupted":
        if (id) controller.release(id);
        break;
      case "session.idle":
      case "session.deleted":
        if (id) controller.clearSession(id);
        break;
      case "location.shutdown":
        controller.releaseAll();
        break;
      default:
        break;
    }
  };

  return { controller, handleEvent };
}
