// One-time migration. Only change triggers on the new, dedicated Worker.
// Never edit DNS, detach another Worker or stop the previous service.
import { execFileSync } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import assert from "node:assert/strict";
if (typeof import.meta.main !== "boolean") throw Error("Use Node.js 24.2+");
if (import.meta.main) process.chdir(import.meta.dirname);
const site = "https://connect4.oraclelee.com";
const links = "https://connect4-app.oraclelee.com";
const probe = "/api/edge-readiness";
const [mode, preview] = process.argv.slice(2);
const revision = import.meta.main ? run("git", ["rev-parse", "HEAD"]) : "";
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
const routes = [site + "/*", links + "/*"];
const readiness = site + probe + "*";
const worker = "connect4-edge";
export function migrationRoutes(all, preflight = false) {
  const allowed = new Set([...routes, readiness]);
  if (preflight) {
    assert.ok(
      !all.some((r) => r.script === worker || allowed.has(r.pattern)),
      "Worker or migration patterns already in use. Inspect before proceeding.",
    );
  }
  return all.filter((r) => r.script === worker && allowed.has(r.pattern));
}

// Wrangler skips publishing an empty routes array. Remove only the exact
// routes owned by this script, then verify both the API and public traffic.
async function checkRoutes(remove = false) {
  const token = run(wrangler, ["auth", "token"]);
  async function api(path, method = "GET") {
    const response = await fetch(
      "https://api.cloudflare.com/client/v4" + path,
      {
        method,
        headers: { Authorization: "Bearer " + token },
        signal: AbortSignal.timeout(15000),
        redirect: "error",
      },
    );
    const data = await response.json();
    if (!response.ok || !data.success)
      throw Error("Cloudflare route operation failed, HTTP " + response.status);
    return data.result;
  }
  const zones = await api("/zones?name=oraclelee.com");
  assert.equal(zones.length, 1);
  assert.equal(zones[0].name, "oraclelee.com");
  const path = "/zones/" + zones[0].id + "/workers/routes";
  const owned = migrationRoutes(await api(path), !remove);
  if (!remove) console.log("No conflicting migration routes");
  if (remove) {
    for (const route of owned) {
      assert.match(route.id, /^[a-f0-9]{32}$/i);
      await api(path + "/" + route.id, "DELETE");
      console.log("Detached", route.pattern);
    }
    assert.equal(migrationRoutes(await api(path)).length, 0);
  }
}
async function rollback() {
  await checkRoutes(true);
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
  triggers(routes, true);
  await checkRoutes();
  let touched = false;
  try {
    touched = true;
    triggers([readiness]);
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
    await checkRoutes();
    assert.ok(legacy(await health()));
    idle();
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
if (import.meta.main) {
  if (mode === "rollback") await rollback();
  else if (mode === "preflight") await checkRoutes();
  else if (mode === "rehearse" || mode === "switch") await switchSite();
  else throw Error("Use preflight, rehearse <url>, switch <url> or rollback");
}
