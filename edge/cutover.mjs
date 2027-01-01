// One-time migration. Only change triggers on the new, dedicated Worker.
// Never edit DNS, detach another Worker or stop the previous service.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import assert from "node:assert/strict";
process.chdir(fileURLToPath(new URL(".", import.meta.url)));
const site = "https://connect4.oraclelee.com";
const links = "https://connect4-app.oraclelee.com";
const probe = "/api/edge-readiness";
const [mode, preview] = process.argv.slice(2);
const revision = run("git", ["rev-parse", "HEAD"]);
const wrangler = "node_modules/.bin/wrangler";

function run(program, args, timeout = 90000) {
  return execFileSync(program, args, {
    encoding: "utf8",
    timeout,
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
}
function triggers(routes, dry = false) {
  const args = ["triggers", "deploy", "--name", "connect4-edge", "--show-diff"];
  if (dry) args.push("--dry-run");
  for (const pattern of routes) args.push("--route", pattern);
  const result = run(wrangler, args);
  console.log(result);
  return result;
}
async function health(path = "/api/health") {
  const r = await fetch(site + path + "?check=" + Date.now(), {
    cache: "no-store",
    signal: AbortSignal.timeout(6500),
  });
  assert.equal(r.status, 200);
  return r.json();
}
async function until(description, check) {
  let last;
  for (let i = 0; i < 18; i++) {
    try {
      if (await check()) {
        console.log(description);
        return;
      }
    } catch (error) {
      last = error;
    }
    await wait(2500);
  }
  throw Error(description + " failed", { cause: last });
}
function legacy(h) {
  return (
    h.status === "ok" &&
    !h.backend &&
    h.solver?.ready &&
    h.solver?.reply_table?.loaded
  );
}
async function rollback() {
  triggers([]);
  await until("Legacy origin restored", async () => legacy(await health()));
}
function idle() {
  const n = run("ssh", [
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=6",
    "-o",
    "StrictHostKeyChecking=yes",
    "production",
    `set -eo pipefail; systemctl --user is-active --quiet connect4.service; ss -Htn state established "( sport = :55555 )" | wc -l`,
  ]);
  assert.equal(
    n,
    "0",
    "Active connections or unavailable origin. Keep serving the previous version.",
  );
}
async function verify(base) {
  console.log(
    run(process.execPath, ["test/smoke.mjs", base, revision], 100000),
  );
  console.log(
    run(
      process.execPath,
      ["../frontend/edge-smoke.mjs", base, "chromium"],
      180000,
    ),
  );
}

async function switchSite() {
  assert.match(
    preview ?? "",
    /^https:\/\/connect4-edge\.[a-z0-9-]+\.workers\.dev$/,
  );
  const version = JSON.parse(
    run("git", ["show", "HEAD:frontend/package.json"]),
  ).version;
  assert.equal(run("git", ["rev-parse", "v" + version + "^{}"]), revision);
  assert.equal(run("git", ["status", "--porcelain"]), "");
  const ci = JSON.parse(
    run("gh", [
      "api",
      "repos/EdwardLeeee/connect4/actions/workflows/ci.yml/runs?event=push&branch=v" +
        version,
    ]),
  );
  assert.ok(
    ci.workflow_runs.some(
      (r) =>
        r.head_sha === revision &&
        r.conclusion === "success" &&
        r.head_branch === "v" + version,
    ),
    "A successful tag build is required",
  );
  assert.ok(legacy(await health()));
  await verify(preview);
  const routes = [site + "/*", links + "/*"];
  triggers(routes, true);
  let touched = false;
  try {
    touched = true;
    triggers([site + probe + "*"]);
    await until(
      "Isolated route reaches this revision",
      async () => (await health(probe)).revision === revision,
    );
    assert.ok(legacy(await health()));
    await rollback();
    touched = false;
    await until("Probe route removed", async () => {
      const response = await fetch(site + probe + "?check=" + Date.now(), {
        signal: AbortSignal.timeout(6500),
      });
      return (
        response.status === 200 &&
        response.headers.get("content-type")?.includes("text/html")
      );
    });
    if (mode === "rehearse") return;
    // One complete reconnect window with no origin sockets. Never split a match by percentage.
    for (let i = 0; i <= 7; i++) {
      idle();
      if (i < 7) await wait(5000);
    }
    assert.ok(legacy(await health()));
    touched = true;
    triggers(routes);
    await until(
      "Live revision matches",
      async () => (await health()).revision === revision,
    );
    await verify(site);
    const aasa = await fetch(
      links + "/.well-known/apple-app-site-association",
      { redirect: "error", signal: AbortSignal.timeout(10000) },
    );
    const detail = (await aasa.json()).applinks.details[0];
    assert.equal(detail.appIDs[0], "J89WNJYJ63.com.oraclelee.connect4");
    assert.ok(detail.components.some((c) => c["/"] === "/open"));
    const redirect = await fetch(links + "/open", {
      redirect: "manual",
      signal: AbortSignal.timeout(10000),
    });
    assert.equal(redirect.status, 302);
    assert.equal(
      redirect.headers.get("location"),
      "https://apps.apple.com/app/id6816204087",
    );
    for (let i = 0; i < 6; i++) {
      await wait(5000);
      const h = await health();
      assert.equal(h.revision, revision);
      assert.equal(h.status, "ok");
    }
    touched = false;
    console.log(
      "New site verified. Keep the old service running for rollback.",
    );
  } finally {
    if (touched) await rollback();
  }
}
if (mode === "rollback") await rollback();
else if (mode === "rehearse" || mode === "switch") await switchSite();
else
  throw Error("Use rehearse <preview-url>, switch <preview-url> or rollback");
