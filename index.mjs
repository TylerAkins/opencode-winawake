import { createWinAwake } from "./lib/winawake.mjs";

export default {
  id: "opencode-winawake",
  async setup(ctx) {
    // Test-only override so the subscribe path runs on any OS.
    // Production never sets this; platform support stays Windows-only.
    const platform = process.env.OPENCODE_WINAWAKE_PLATFORM ?? process.platform;
    if (platform !== "win32") return;

    const log = (message) => {
      try {
        console.error(`[opencode-winawake] ${message}`);
      } catch {
        // ignore logging failures
      }
    };

    const { controller, handleEvent } = createWinAwake({
      log,
      platform,
      // Test seam. Production never sets plugin options; tests pass fakes.
      spawnHolder: ctx.options?.spawnHolder,
      killHolder: ctx.options?.killHolder,
    });

    const subscribe = ctx?.event?.subscribe;
    if (typeof subscribe !== "function") {
      log("ctx.event.subscribe is unavailable; plugin is inactive");
      return () => {};
    }

    const abort = new AbortController();
    void (async () => {
      try {
        for await (const event of subscribe.call(ctx.event, {
          signal: abort.signal,
          types: [
            "session.execution.started",
            "session.execution.succeeded",
            "session.execution.failed",
            "session.execution.interrupted",
            "session.idle",
            "session.deleted",
            "location.shutdown",
          ],
        })) {
          handleEvent(event);
        }
      } catch (err) {
        if (!abort.signal.aborted) {
          log("event subscription ended unexpectedly: " + (err?.message ?? err));
          controller.releaseAll();
        }
      }
    })();

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      abort.abort();
      controller.releaseAll();
    };

    process.once("exit", cleanup);

    return () => {
      process.off("exit", cleanup);
      cleanup();
    };
  },
};
