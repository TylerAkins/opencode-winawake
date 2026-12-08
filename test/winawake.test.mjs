import test from "node:test";
import assert from "node:assert/strict";
import { createWinAwake, KeepAwakeController, KEEP_AWAKE_FLAGS, ES_CONTINUOUS, ES_SYSTEM_REQUIRED, buildPowerShellScript } from "../lib/winawake.mjs";

function fakeChild() {
  const handlers = {};
  return {
    exitCode: null,
    killed: false,
    stderr: { on() {} },
    on(event, fn) { handlers[event] = fn; },
    emit(event, ...args) { handlers[event]?.(...args); },
    kill() { this.killed = true; this.exitCode = 0; this.emit("exit", 0); },
  };
}

function fakeTimers() {
  const pending = new Map();
  let nextId = 1;
  const setTimeout = (fn, delay) => {
    const id = nextId++;
    const timer = {
      id,
      delay,
      fn,
      unref() { return timer; },
    };
    pending.set(id, timer);
    return timer;
  };
  const clearTimeout = (timer) => {
    if (timer && typeof timer === "object" && "id" in timer) pending.delete(timer.id);
  };
  const runAll = () => {
    const timers = [...pending.values()].sort((a, b) => a.delay - b.delay);
    pending.clear();
    for (const t of timers) t.fn();
  };
  return { setTimeout, clearTimeout, pending, runAll };
}

test("acquires and releases around execution lifecycle", () => {
  let spawned = 0;
  let killed = 0;
  const child = fakeChild();
  const c = new KeepAwakeController({
    platform: "win32",
    pid: 123,
    spawnHolder: () => { spawned++; return child; },
    killHolder: (h) => { killed++; h.kill(); },
    log: () => {},
  });

  c.acquire("s1");
  assert.equal(c.activeCount, 1);
  assert.equal(spawned, 1);
  assert.equal(c.holding, true);

  c.acquire("s1"); // re-entrant start increments depth
  assert.equal(spawned, 1);
  assert.equal(c.activeCount, 1);

  c.release("s1");
  assert.equal(c.activeCount, 1);
  assert.equal(killed, 0);

  c.release("s1");
  assert.equal(c.activeCount, 0);
  assert.equal(killed, 1);
  assert.equal(c.holding, false);
});

test("tracks multiple concurrent sessions", () => {
  let spawned = 0;
  let killed = 0;
  const child = fakeChild();
  const c = new KeepAwakeController({
    platform: "win32",
    pid: 1,
    spawnHolder: () => { spawned++; return child; },
    killHolder: (h) => { killed++; h.kill(); },
    log: () => {},
  });

  c.acquire("a");
  c.acquire("b");
  c.acquire("c");
  assert.equal(c.activeCount, 3);
  assert.equal(spawned, 1);

  c.release("a");
  assert.equal(c.activeCount, 2);
  assert.equal(killed, 0);

  c.release("b");
  c.release("c");
  assert.equal(c.activeCount, 0);
  assert.equal(killed, 1);
});

test("releaseAll cleans up", () => {
  const child = fakeChild();
  let killed = 0;
  const c = new KeepAwakeController({
    platform: "win32",
    pid: 1,
    spawnHolder: () => child,
    killHolder: (h) => { killed++; h.kill(); },
    log: () => {},
  });
  c.acquire("a");
  c.acquire("b");
  c.releaseAll();
  assert.equal(c.activeCount, 0);
  assert.equal(killed, 1);
});

test("no-op outside Windows", () => {
  let spawned = 0;
  const c = new KeepAwakeController({
    platform: "linux",
    pid: 1,
    spawnHolder: () => { spawned++; return fakeChild(); },
    log: () => {},
  });
  c.acquire("a");
  assert.equal(c.activeCount, 0);
  assert.equal(spawned, 0);
});

test("handles event mapping including cleanup events", () => {
  const child = fakeChild();
  const { controller, handleEvent } = createWinAwake({
    platform: "win32",
    pid: 1,
    spawnHolder: () => child,
    killHolder: (h) => h.kill(),
    log: () => {},
  });

  handleEvent({ type: "session.execution.started", data: { sessionID: "s1" } });
  assert.equal(controller.activeCount, 1);

  handleEvent({ type: "session.execution.failed", data: { sessionID: "s1" } });
  assert.equal(controller.activeCount, 0);

  handleEvent({ type: "session.execution.started", data: { sessionID: "s2" } });
  handleEvent({ type: "location.shutdown", data: {} });
  assert.equal(controller.activeCount, 0);
});

test("delete and idle events clear session", () => {
  const child = fakeChild();
  const { controller, handleEvent } = createWinAwake({
    platform: "win32",
    pid: 1,
    spawnHolder: () => child,
    killHolder: (h) => h.kill(),
    log: () => {},
  });

  handleEvent({ type: "session.execution.started", data: { sessionID: "s1" } });
  handleEvent({ type: "session.execution.started", data: { sessionID: "s1" } }); // nested
  handleEvent({ type: "session.execution.started", data: { sessionID: "s2" } });
  handleEvent({ type: "session.deleted", data: { sessionID: "s1" } });
  assert.equal(controller.activeCount, 1);
  handleEvent({ type: "session.idle", data: { sessionID: "s2" } });
  assert.equal(controller.activeCount, 0);
});

test("holder crash triggers respawn while session active", () => {
  const timers = fakeTimers();
  let spawned = 0;
  let child;
  const c = new KeepAwakeController({
    platform: "win32",
    pid: 123,
    spawnHolder: () => {
      spawned++;
      child = fakeChild();
      return child;
    },
    killHolder: (h) => { h.kill(); },
    log: () => {},
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });

  c.acquire("s1");
  assert.equal(c.activeCount, 1);
  assert.equal(spawned, 1);
  assert.equal(c.holding, true);

  // Simulate the PowerShell holder crashing while a session is active.
  child.exitCode = 1;
  child.emit("exit", 1);
  assert.equal(c.holding, false);
  assert.equal(c.holder, null);

  assert.equal(timers.pending.size, 1);
  timers.runAll();

  assert.equal(spawned, 2);
  assert.equal(c.holding, true);
  // One unexpected exit is counted; releasing all sessions resets the count.
  assert.equal(c.respawnFailures, 1);
  c.releaseAll();
  assert.equal(c.respawnFailures, 0);
});

test("max respawn attempts stops retrying after repeated holder exits", () => {
  const timers = fakeTimers();
  let spawned = 0;
  let child;
  const logs = [];
  const c = new KeepAwakeController({
    platform: "win32",
    pid: 123,
    maxRespawnAttempts: 3,
    spawnHolder: () => {
      spawned++;
      child = fakeChild();
      return child;
    },
    killHolder: (h) => { h.kill(); },
    log: (message) => { logs.push(message); },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });

  c.acquire("s1");

  // Drive holder exits through the respawn timers without real waiting.
  for (let i = 0; i < 10; i++) {
    child.exitCode = 1;
    child.emit("exit", 1);
    if (timers.pending.size === 0) break;
    timers.runAll();
  }

  assert.equal(spawned, 4);
  assert.equal(timers.pending.size, 0);
  assert.equal(c.holding, false);
  assert.ok(logs.some((message) => message.includes("too many times")));
});

test("holder spawn error stops holding and schedules respawn", () => {
  const timers = fakeTimers();
  let spawned = 0;
  let child;
  const c = new KeepAwakeController({
    platform: "win32",
    pid: 123,
    spawnHolder: () => {
      spawned++;
      child = fakeChild();
      return child;
    },
    killHolder: (h) => { h.kill(); },
    log: () => {},
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });

  c.acquire("s1");
  assert.equal(c.holding, true);

  child.emit("error", new Error("spawn powershell.exe ENOENT"));
  assert.equal(c.holding, false);

  assert.equal(timers.pending.size, 1);
  timers.runAll();
  assert.equal(spawned, 2);
  assert.equal(c.holding, true);
  c.releaseAll();
});

test("keep-awake flags include continuous and system required", () => {
  assert.equal((KEEP_AWAKE_FLAGS & ES_CONTINUOUS) !== 0, true);
  assert.equal((KEEP_AWAKE_FLAGS & ES_SYSTEM_REQUIRED) !== 0, true);
  assert.equal(KEEP_AWAKE_FLAGS, ES_CONTINUOUS + ES_SYSTEM_REQUIRED);
});

test("malformed events are ignored", () => {
  let spawned = 0;
  const { controller, handleEvent } = createWinAwake({
    platform: "win32",
    pid: 1,
    spawnHolder: () => { spawned++; return fakeChild(); },
    killHolder: (h) => h.kill(),
    log: () => {},
  });

  handleEvent(undefined);
  handleEvent(null);
  handleEvent({});
  handleEvent({ type: "session.execution.started" });
  handleEvent({ type: "session.execution.started", data: {} });
  handleEvent({ type: "session.execution.started", data: { sessionID: 123 } });
  handleEvent({ type: "session.execution.started", data: { sessionID: "" } });
  handleEvent({ type: "unknown.type", data: { sessionID: "s1" } });
  assert.equal(controller.activeCount, 0);
  assert.equal(spawned, 0);
});

test("null holder schedules a respawn", () => {
  const timers = fakeTimers();
  let spawned = 0;
  const logs = [];
  const c = new KeepAwakeController({
    platform: "win32",
    pid: 1,
    spawnHolder: () => { spawned++; return null; },
    log: (message) => { logs.push(message); },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });

  c.acquire("s1");
  assert.equal(spawned, 1);
  assert.equal(c.holding, false);
  assert.equal(timers.pending.size, 1);
  assert.ok(logs.some((message) => message.includes("holder not created")));
  timers.runAll();
  assert.equal(spawned, 2);
  c.releaseAll();
});

test("throwing spawnHolder schedules a respawn", () => {
  const timers = fakeTimers();
  let spawned = 0;
  const logs = [];
  const c = new KeepAwakeController({
    platform: "win32",
    pid: 1,
    spawnHolder: () => { spawned++; throw new Error("spawn failed"); },
    log: (message) => { logs.push(message); },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });

  c.acquire("s1");
  assert.equal(spawned, 1);
  assert.equal(c.holding, false);
  assert.equal(timers.pending.size, 1);
  assert.ok(logs.some((message) => message.includes("failed to enable keep-awake")));
  timers.runAll();
  assert.equal(spawned, 2);
  c.releaseAll();
});
test("holder script guards recycled PIDs and checks the API result", () => {
  const script = buildPowerShellScript(4242);
  assert.match(script, /Get-Process -Id 4242/);
  assert.match(script, /StartTime/);
  assert.match(script, /SetThreadExecutionState/);
  assert.match(script, /\$prev -eq 0/);
  assert.equal(script.includes("ES_DISPLAY_REQUIRED"), false);
});

test("holder stderr output is logged", () => {
  const logs = [];
  let stderrHandler;
  const child = fakeChild();
  child.stderr = { on: (_event, fn) => { stderrHandler = fn; } };
  const c = new KeepAwakeController({
    platform: "win32",
    pid: 1,
    spawnHolder: () => child,
    killHolder: (h) => h.kill(),
    log: (message) => { logs.push(message); },
  });

  c.acquire("s1");
  assert.ok(typeof stderrHandler === "function");
  stderrHandler(Buffer.from("SetThreadExecutionState failed\n"));
  assert.ok(logs.some((message) => message.includes("stderr") && message.includes("SetThreadExecutionState failed")));
  c.releaseAll();
});

test("respawn delay backs off and is capped", () => {
  const c = new KeepAwakeController({ platform: "win32", pid: 1, log: () => {} });
  assert.equal(c.respawnDelay(), 1000);
  c.respawnFailures = 1;
  assert.equal(c.respawnDelay(), 2000);
  c.respawnFailures = 10;
  assert.equal(c.respawnDelay(), 30000);
});
