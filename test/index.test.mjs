import test from "node:test";
import assert from "node:assert/strict";
import plugin from "../index.mjs";

const EXPECTED_TYPES = [
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.idle",
  "session.deleted",
  "location.shutdown",
];

test.before(() => {
  process.env.OPENCODE_WINAWAKE_PLATFORM = "win32";
});

test.after(() => {
  delete process.env.OPENCODE_WINAWAKE_PLATFORM;
});

test("plugin id is opencode-winawake", () => {
  assert.equal(plugin.id, "opencode-winawake");
});

function fakeHolder() {
  const handlers = {};
  return {
    exitCode: null,
    killed: false,
    on(event, fn) { handlers[event] = fn; },
    kill() { this.killed = true; this.exitCode = 0; },
  };
}

test("setup subscribes to session events and teardown aborts", async () => {
  let captured;
  let spawned = 0;
  let killed = 0;
  const ctx = {
    options: {
      spawnHolder: () => { spawned++; return fakeHolder(); },
      killHolder: (h) => { killed++; h.kill(); },
    },
    event: {
      subscribe: async function* (options) {
        captured = options;
        yield { type: "session.execution.started", data: { sessionID: "s1" } };
        yield { type: "session.idle", data: { sessionID: "s1" } };
        await new Promise((resolve) => {
          options.signal.addEventListener("abort", resolve, { once: true });
        });
      },
    },
  };

  const cleanup = await plugin.setup(ctx);
  assert.equal(typeof cleanup, "function");

  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual([...captured.types].sort(), [...EXPECTED_TYPES].sort());
  assert.equal(captured.signal.aborted, false);
  // Hermetic holder: started acquires, idle releases, no real powershell.
  assert.equal(spawned, 1);
  assert.equal(killed, 1);

  cleanup();
  assert.equal(captured.signal.aborted, true);
});

test("setup without subscribe returns a no-op teardown", async () => {
  const cleanup = await plugin.setup({ event: {} });
  assert.equal(typeof cleanup, "function");
  cleanup();
});
