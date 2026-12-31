import assert from "node:assert/strict";
import { playPrivate } from "./players.mjs";

const [url, revision] = process.argv.slice(2);
if (!url || !revision) throw Error("Pass a test URL and expected Git revision");
const base = new URL(url).origin;
const check = await fetch(base + "/api/health", { cache: "no-store" });
assert.equal(check.status, 200);
const health = await check.json();
assert.equal(health.backend, "durable-object");
assert.equal(health.status, "ok");
assert.equal(health.revision, revision);
const link = await fetch(base + "/.well-known/apple-app-site-association", {
  redirect: "error",
});
assert.match(link.headers.get("content-type"), /^application\/json/);
assert.deepEqual((await link.json()).applinks.details[0].appIDs, [
  "J89WNJYJ63.com.oraclelee.connect4",
]);
for (const path of ["/", "/play", "/r/ABC234"]) {
  const page = await fetch(base + path);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /id="app"/);
}
await playPrivate(base);
console.log(
  "OK",
  health.version,
  health.revision,
  "health, routes, iOS association, web/app private game, reconnect, takeover, rematch",
);
