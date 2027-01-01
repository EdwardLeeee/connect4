// The app and edge website import this worker client on their first AI game.
import type { AiEngine } from "./localGame";

export function createWorkerEngine(): AiEngine {
  let worker: Worker;
  try {
    worker = new Worker(new URL("./ai.worker.ts", import.meta.url), {
      type: "module",
    });
  } catch (error) {
    return { bestMove: () => Promise.reject(error), dispose: () => {} };
  }
  let failed: Error | null = null;
  const pending = new Map<
    number,
    { resolve: (column: number) => void; reject: (error: Error) => void }
  >();
  let next = 0;

  const failAll = (error: Error) => {
    failed = error;
    for (const { reject } of pending.values()) reject(error);
    pending.clear();
  };
  worker.onmessage = ({
    data,
  }: MessageEvent<{ id: number; column?: number; error?: string }>) => {
    const request = pending.get(data.id);
    if (!request) return;
    pending.delete(data.id);
    if (typeof data.column === "number") request.resolve(data.column);
    else request.reject(new Error(data.error ?? "solver unavailable"));
  };
  worker.onerror = (event) =>
    failAll(new Error(event.message || "solver unavailable"));

  return {
    bestMove(history: string): Promise<number> {
      if (failed) return Promise.reject(failed);
      const id = next++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        worker.postMessage({ id, history });
      });
    },
    dispose(): void {
      worker.terminate();
      failAll(new Error("the AI engine was closed"));
    },
  };
}
