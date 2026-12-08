import test from "node:test";
import assert from "node:assert/strict";
import { createWinAwake, KeepAwakeController, KEEP_AWAKE_FLAGS, ES_CONTINUOUS, ES_SYSTEM_REQUIRED } from "../lib/winawake.mjs";

function fakeChild() {
  const handlers = {};
  return {
    exitCode: null,
    killed: false,
    on(event, fn) { handlers[event] = fn; },
    emit(event, ...args) { handlers[event]?.(...args); },
    kill() { this.killed = true; this.exitCode = 0; this.emit("exit", 0); },
  };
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

test("holder crash triggers respawn while session active", async () => {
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

  // Wait for the initial 1s respawn timer to fire.
  await new Promise((resolve) => setTimeout(resolve, 1500));

  assert.equal(spawned, 2);
  assert.equal(c.holding, true);
  // One unexpected exit is counted; releasing all sessions resets the count.
  assert.equal(c.respawnFailures, 1);
  c.releaseAll();
  assert.equal(c.respawnFailures, 0);
});

test("max respawn attempts stops retrying after repeated holder exits", () => {
  let spawned = 0;
  let child;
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
    log: () => {},
  });

  c.acquire("s1");

  // Drive holder exits. Clearing the timer and calling _ensureHolder stands
  // in for the respawn timer firing, without waiting out the real delays.
  for (let i = 0; i < 10; i++) {
    child.exitCode = 1;
    child.emit("exit", 1);
    if (!c.respawnTimer) break;
    c._clearRespawnTimer();
    c._ensureHolder();
  }

  assert.equal(spawned, 4);
  assert.equal(c.respawnTimer, null);
  assert.equal(c.holding, false);
});

test("holder spawn error stops holding and schedules respawn", async () => {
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
  });

  c.acquire("s1");
  assert.equal(c.holding, true);

  child.emit("error", new Error("spawn powershell.exe ENOENT"));
  assert.equal(c.holding, false);

  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(spawned, 2);
  assert.equal(c.holding, true);
  c.releaseAll();
});

test("keep-awake flags include continuous and system required", () => {
  assert.equal((KEEP_AWAKE_FLAGS & ES_CONTINUOUS) !== 0, true);
  assert.equal((KEEP_AWAKE_FLAGS & ES_SYSTEM_REQUIRED) !== 0, true);
  assert.equal(KEEP_AWAKE_FLAGS, ES_CONTINUOUS + ES_SYSTEM_REQUIRED);
});
