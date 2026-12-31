import { afterEach, expect, it, vi } from "vitest";
import { createWorkerEngine } from "../../src/local/aiClient";

afterEach(() => {
  vi.unstubAllGlobals();
});

it("reports a worker load failure even when the human has not moved yet", async () => {
  let worker!: Worker;
  vi.stubGlobal(
    "Worker",
    class {
      constructor() {
        worker = this as unknown as Worker;
      }
      postMessage() {
        throw Error("a failed worker should not be used");
      }
      terminate() {}
    },
  );
  const engine = createWorkerEngine();
  worker.onerror?.(new ErrorEvent("error", { message: "asset load failed" }));
  await expect(engine.bestMove("4")).rejects.toThrow("asset load failed");
  engine.dispose();
});
