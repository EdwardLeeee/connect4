import { test } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { unstable_dev } from "wrangler";

test("production website plays against the real Worker and WebAssembly", async () => {
  const worker = await unstable_dev("src/index.ts", {
    local: true,
    port: 0,
    experimental: { disableExperimentalWarning: true },
    logLevel: "error",
    persist: false,
  });
  try {
    const base = "http://" + worker.address + ":" + worker.port;
    for (const engine of ["chromium", "webkit"]) {
      console.log(
        (
          await promisify(execFile)(
            process.execPath,
            ["../frontend/edge-smoke.mjs", base, engine],
            { timeout: 160000 },
          )
        ).stdout,
      );
    }
  } finally {
    await worker.stop();
  }
});
