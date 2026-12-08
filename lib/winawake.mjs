import { spawn } from "node:child_process";
import { Buffer } from "node:buffer";

export const ES_CONTINUOUS = 0x80000000;
export const ES_SYSTEM_REQUIRED = 0x00000001;
export const KEEP_AWAKE_FLAGS = 0x80000001; // ES_CONTINUOUS | ES_SYSTEM_REQUIRED (unsigned)

function isWindows(platform = process.platform) {
  return platform === "win32";
}

function sessionIdFromEvent(event) {
  // V2 envelope carries the payload under `data` with `sessionID`.
  // Accept legacy/alternate shapes defensively; unknown shapes return null.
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
    this._stderr = null;
    this.maxRespawnAttempts = options.maxRespawnAttempts ?? 10;
    this.setTimeoutFn = options.setTimeout ?? setTimeout;
    this.clearTimeoutFn = options.clearTimeout ?? clearTimeout;
    this.baseRespawnDelayMs = options.baseRespawnDelayMs ?? 1000;
    this.maxRespawnDelayMs = options.maxRespawnDelayMs ?? 30000;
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
    this._sync();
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
    this.respawnFailures = 0;
    this._clearRespawnTimer();
    this._releaseHolder();
  }

  _sync() {
    if (this.active.size > 0) this._ensureHolder();
    else {
      this.respawnFailures = 0;
      this._clearRespawnTimer();
      this._releaseHolder();
    }
  }

  _clearRespawnTimer() {
    if (this.respawnTimer) {
      this.clearTimeoutFn(this.respawnTimer);
      this.respawnTimer = null;
    }
  }

  _detachStderr() {
    const entry = this._stderr;
    this._stderr = null;
    if (!entry) return;
    try {
      if (typeof entry.target?.off === "function") entry.target.off("data", entry.handler);
      else if (typeof entry.target?.removeListener === "function") entry.target.removeListener("data", entry.handler);
    } catch {
      // Best effort. Listener dies with the child process.
    }
  }

  // Schedule first, then count the failure, so the delay for this respawn
  // is based on the failures before it.
  _recordFailureAndScheduleRespawn() {
    this._scheduleRespawn();
    this.respawnFailures += 1;
  }

  respawnDelay() {
    return Math.min(this.baseRespawnDelayMs * 2 ** this.respawnFailures, this.maxRespawnDelayMs);
  }

  _scheduleRespawn() {
    if (this.respawnTimer || this.active.size === 0 || this.holding) return;
    if (this.respawnFailures >= this.maxRespawnAttempts) {
      this.log("keep-awake holder failed too many times; stopping respawn attempts");
      return;
    }
    const delay = this.respawnDelay();
    this.respawnTimer = this.setTimeoutFn(() => {
      this.respawnTimer = null;
      if (this.active.size > 0 && !this.holding) this._ensureHolder();
    }, delay);
    if (typeof this.respawnTimer?.unref === "function") this.respawnTimer.unref();
  }

  _ensureHolder() {
    if (this.holding) return;
    if (typeof this.spawnHolder !== "function") return;
    try {
      const child = this.spawnHolder(this.pid);
      if (!child) {
        this.log("failed to enable keep-awake: holder not created");
        this._recordFailureAndScheduleRespawn();
        return;
      }
      this.holder = child;
      this._detachStderr();
      if (typeof child.unref === "function") {
        // Allow OpenCode to exit naturally; cleanup/parent-PID polling handles safety.
        child.unref();
      }
      if (child.stderr && typeof child.stderr.on === "function") {
        const onStderr = (chunk) => {
          const text = String(chunk ?? "").trim();
          if (text) this.log("keep-awake holder stderr: " + text);
        };
        child.stderr.on("data", onStderr);
        this._stderr = { target: child.stderr, handler: onStderr };
      }
      if (typeof child.on === "function") {
        let settled = false;
        const onGone = (message) => {
          if (settled) return;
          settled = true;
          if (this.holder !== child) return;
          this.holder = null;
          this._detachStderr();
          if (this.active.size > 0) {
            this.log(message);
            this._recordFailureAndScheduleRespawn();
          }
        };
        child.on("exit", () => onGone("keep-awake holder exited unexpectedly; scheduling respawn"));
        child.on("error", (err) => onGone("keep-awake holder failed: " + (err?.message ?? err)));
      }
      this.log("keep-awake enabled");
    } catch (err) {
      this.holder = null;
      this.log("failed to enable keep-awake: " + (err?.message ?? err));
      this._recordFailureAndScheduleRespawn();
    }
  }

  _releaseHolder() {
    const h = this.holder;
    if (!h) {
      this._detachStderr();
      return;
    }
    this.holder = null;
    this._detachStderr();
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

export function buildPowerShellScript(parentPid) {
  const pid = Number(parentPid);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error("invalid parent pid");
  }

  // Capture the parent start time so a recycled PID cannot keep sleep disabled.
  // Exit 1 when SetThreadExecutionState fails so the controller respawns/logs.
  return [
    "$ErrorActionPreference='Stop'",
    "try { $parent = Get-Process -Id " + pid + " -ErrorAction Stop; $parentStart = $parent.StartTime } catch { exit 0 }",
    "try {",
    "Add-Type -Namespace OpenCode -Name WinAwake -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint esFlags);'",
    "$prev = [OpenCode.WinAwake]::SetThreadExecutionState(" + KEEP_AWAKE_FLAGS + ")",
    "if ($prev -eq 0) { [Console]::Error.WriteLine('SetThreadExecutionState failed'); exit 1 }",
    "} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }",
    "$ErrorActionPreference='SilentlyContinue'",
    "while ($true) { Start-Sleep -Seconds 5; try { $p = Get-Process -Id " + pid + " -ErrorAction Stop; if ($p.StartTime -ne $parentStart) { exit 0 } } catch { exit 0 } }",
  ].join("; ");
}

export function createPowerShellHolder(pid) {
  const script = buildPowerShellScript(pid);

  const child = spawn(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-EncodedCommand", toEncodedPowerShellCommand(script)],
    {
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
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
    maxRespawnAttempts: options.maxRespawnAttempts,
    setTimeout: options.setTimeout,
    clearTimeout: options.clearTimeout,
    baseRespawnDelayMs: options.baseRespawnDelayMs,
    maxRespawnDelayMs: options.maxRespawnDelayMs,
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
