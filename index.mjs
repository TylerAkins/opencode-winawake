import { createWinAwake } from "./lib/winawake.mjs";

export default {
  id: "opencode-winawake",
  async setup(ctx) {
    if (process.platform !== "win32") return;

    const log = (message) => {
      try {
        console.error(`[opencode-winawake] ${message}`);
      } catch {
        // ignore logging failures
      }
    };

    const { controller, handleEvent } = createWinAwake({ log });
    const abort = new AbortController();

    const subscribe = ctx?.event?.subscribe;
    if (typeof subscribe === "function") {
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
    } else {
      log("ctx.event.subscribe is unavailable; plugin is inactive");
      return () => {};
    }

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      abort.abort();
      controller.releaseAll();
    };

    const onSigint = () => {
      cleanup();
      process.off("SIGINT", onSigint);
      process.kill(process.pid, "SIGINT");
    };
    const onSigterm = () => {
      cleanup();
      process.off("SIGTERM", onSigterm);
      process.kill(process.pid, "SIGTERM");
    };

    process.once("exit", cleanup);
    process.once("beforeExit", cleanup);
    process.once("SIGINT", onSigint);
    process.once("SIGTERM", onSigterm);

    return () => {
      process.off("exit", cleanup);
      process.off("beforeExit", cleanup);
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
      cleanup();
    };
  },
};
