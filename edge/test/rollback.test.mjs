import { test } from "node:test";
import assert from "node:assert/strict";
import { migrationRoutes } from "../cutover.mjs";

test("rollback only owns this worker's two HTTPS routes and probe", () => {
  const patterns = [
    "https://connect4.oraclelee.com/*",
    "https://connect4-app.oraclelee.com/*",
    "https://connect4.oraclelee.com/api/edge-readiness*",
  ];
  const own = patterns.map((pattern, id) => ({
    id,
    pattern,
    script: "connect4-edge",
  }));
  assert.deepEqual(migrationRoutes(own), own);
  assert.deepEqual(migrationRoutes([]), []);
  const other = { ...own[0], script: "another-app" };
  const extra = { ...own[1], pattern: "https://other.oraclelee.com/*" };
  assert.deepEqual(migrationRoutes([other, extra, own[2]]), [own[2]]);
  assert.throws(() => migrationRoutes([other], true));
  assert.throws(() => migrationRoutes([extra], true));
  assert.throws(() => migrationRoutes([own[0]], true));
  assert.deepEqual(migrationRoutes([{ ...extra, script: "other" }], true), []);
});
