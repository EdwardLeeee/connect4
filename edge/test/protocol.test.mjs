import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const directory = mkdtempSync(join(tmpdir(), "c4-test-"));
import assert from "node:assert/strict";
import { test, before, after } from "node:test";
import { unstable_dev } from "wrangler";
import { connect, identity, playPrivate } from "./players.mjs";

let worker, base;
before(async () => {
  // Never run queue tests against the live pool.
  if (process.env.STAGING_ORIGIN) {
    assert.match(
      process.env.STAGING_ORIGIN,
      /^https:\/\/connect4-edge-staging\.[a-z0-9-]+\.workers\.dev$/,
    );
    base = process.env.STAGING_ORIGIN;
    return;
  }
  await startWorker();
});
async function startWorker() {
  worker = await unstable_dev("src/index.ts", {
    local: true,
    port: 0,
    experimental: { disableExperimentalWarning: true },
    persistTo: directory,
    logLevel: "error",
  });
  base = "http://" + worker.address + ":" + worker.port;
}
after(async () => {
  await worker?.stop();
  rmSync(directory, { recursive: true, force: true });
});

test("web and app profiles follow the same nickname and locale rules", async () => {
  const initial = await fetch(base + "/api/session");
  assert.equal(initial.status, 200);
  const {
    nickname,
    default_number: number,
    created,
    token,
  } = await initial.json();
  assert.equal(created, true);
  assert.equal(token, undefined);
  assert.equal(nickname, "玩家 " + number);
  const cookie = initial.headers.get("set-cookie");
  assert.match(cookie, /HttpOnly/i);
  const update = await fetch(base + "/api/session", {
    method: "PATCH",
    headers: { Cookie: cookie.split(";")[0] },
    body: JSON.stringify({ nickname, locale: "en" }),
  });
  assert.deepEqual(await update.json(), {
    nickname: "Player " + number,
    locale: "en",
    default_number: number,
    created: false,
  });
  const app = await fetch(base + "/api/session", {
    headers: { Origin: "capacitor://localhost" },
  });
  assert.equal(app.headers.get("set-cookie"), null);
  assert.equal(
    app.headers.get("access-control-allow-origin"),
    "capacitor://localhost",
  );
  assert.ok((await app.json()).token);
});
test("web and app play, reconnect, replace a tab and alternate the first move", () =>
  playPrivate(base));

test("offline players keep their place but cannot be paired until reconnect", async () => {
  const id = await identity(base, "https://localhost");
  const one = await connect(id);
  const two = await connect(await identity(base));
  try {
    await one.state();
    await two.state();
    one.send("queue.join");
    assert.equal((await one.state()).queue.searching, true);
    await one.disconnect();
    two.send("queue.join");
    assert.equal((await two.state()).queue.searching, true);
    const back = await connect(id);
    try {
      const a = await back.state();
      const b = await two.state();
      assert.equal(a.room.mode, "matchmaking");
      assert.equal(a.room.id, b.room.id);
      assert.notEqual(a.game.you, b.game.you);
      back.send("game.leave");
      await two.state((s) => s.game?.result_reason === "left");
    } finally {
      await back.disconnect();
    }
  } finally {
    await one.disconnect();
    await two.disconnect();
  }
});

test("the first disconnected player forfeits once and a disconnected search expires", async () => {
  const peer = await connect(await identity(base));
  const absent = await connect(await identity(base, "https://localhost"));
  const queued = await identity(base);
  const away = await connect(queued);
  try {
    await peer.state();
    await absent.state();
    await away.state();
    away.send("queue.join");
    await away.state((s) => s.queue.searching);
    await away.disconnect();
    peer.send("room.create");
    const { room } = await peer.state();
    absent.send("room.join", { code: room.code });
    await peer.state((s) => s.game?.status === "playing");
    await absent.disconnect();
    await peer.state((s) => s.game?.status === "paused");
    const end = await peer.state((s) => s.game?.status === "finished", 37000);
    assert.equal(end.game.result_reason, "forfeit");
    assert.equal(end.game.series.you, 1);
    const again = await connect(queued);
    try {
      assert.equal((await again.state()).queue.searching, false);
    } finally {
      await again.disconnect();
    }
  } finally {
    await Promise.all([
      peer.disconnect(),
      absent.disconnect(),
      away.disconnect(),
    ]);
  }
});

test("app preflight, session replacement and web origin checks", async () => {
  const origin = "capacitor://localhost";
  const preflight = await fetch(base + "/api/session", {
    method: "OPTIONS",
    headers: {
      Origin: origin,
      "Access-Control-Request-Method": "PATCH",
      "Access-Control-Request-Headers": "authorization,content-type",
    },
  });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get("access-control-allow-methods"), /PATCH/);
  const user = await identity(base, origin);
  const profile = await fetch(base + "/api/session", {
    method: "PATCH",
    headers: { Origin: origin, Authorization: "Bearer " + user.token },
    body: JSON.stringify({ locale: "th", default_number: 3210 }),
  });
  const updated = await profile.json();
  assert.equal(updated.created, false);
  assert.equal(updated.nickname, "ผู้เล่น 3210");
  const stale = await connect({ ...user, token: "expired" });
  assert.equal(await stale.close, 4401);
  const web = await identity(base);
  const other = await fetch(base + "/api/session", {
    headers: { Origin: "https://other.example", Cookie: web.cookie },
  });
  assert.equal(other.status, 403);
  const guest = await connect(web);
  try {
    await guest.state();
    guest.send("game.ai.start");
    assert.equal((await guest.error()).code, "unknown_message");
    guest.send("game.move", { column: 1 });
    assert.equal((await guest.error()).code, "not_in_game");
    guest.send("room.create");
    const invite = await guest.state();
    guest.send("queue.join");
    assert.equal((await guest.error()).code, "already_in_game");
    guest.send("game.leave");
    assert.equal((await guest.state()).room, null);
    guest.send("room.join", { code: invite.room.code });
    assert.equal((await guest.error()).code, "room_not_found");
  } finally {
    await guest.disconnect();
  }
});

test(
  "an interrupted private game resumes after a Worker restart",
  { skip: !!process.env.STAGING_ORIGIN },
  async () => {
    const a = await identity(base);
    const b = await identity(base, "capacitor://localhost");
    const host = await connect(a);
    const other = await connect(b);
    await host.state();
    await other.state();
    host.send("room.create");
    const { room } = await host.state();
    other.send("room.join", { code: room.code });
    await host.state((s) => s.game?.status === "playing");
    host.send("game.move", { column: 4 });
    await other.state((s) => s.game?.history === "5");
    await Promise.all([host.disconnect(), other.disconnect()]);
    await worker.stop();
    await startWorker();
    const back = await connect({ ...a, base, origin: base });
    const guest = await connect({ ...b, base });
    try {
      const restored = await back.state((s) => s.game?.status === "playing");
      assert.equal(restored.room.id, room.id);
      assert.equal(restored.game.history, "5");
      guest.send("game.move", { column: 3 });
      assert.equal((await back.state()).game.history, "54");
    } finally {
      await Promise.all([back.disconnect(), guest.disconnect()]);
    }
  },
);
