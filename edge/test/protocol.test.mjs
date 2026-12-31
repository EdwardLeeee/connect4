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
  worker = await unstable_dev("src/index.ts", {
    local: true,
    port: 0,
    experimental: { disableExperimentalWarning: true },
    persistTo: directory,
    logLevel: "error",
  });
  base = "http://" + worker.address + ":" + worker.port;
});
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
