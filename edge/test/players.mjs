import assert from "node:assert/strict";
import WebSocket from "ws";

export async function identity(base, origin = base) {
  const response = await fetch(base + "/api/session", {
    headers: { Origin: origin },
  });
  assert.equal(response.status, 200);
  const { token } = await response.json();
  const cookie = response.headers.get("set-cookie")?.split(";")[0];
  if (origin === base) {
    assert.ok(cookie);
    if (base.startsWith("https:"))
      assert.match(response.headers.get("set-cookie"), /; Secure/i);
  } else assert.ok(token);
  return { base, origin, cookie, token };
}

export async function connect({ base, origin, cookie, token }) {
  const socket = new WebSocket(
    base.replace(/^http/, "ws") + "/ws",
    token ? ["connect4.v1", "connect4.token." + token] : [],
    {
      origin,
      headers: cookie ? { Cookie: cookie } : {},
      handshakeTimeout: 10000,
    },
  );
  const messages = [];
  let wake;
  let closed;
  const close = new Promise((resolve) =>
    socket.on("close", (code) => {
      closed = code;
      wake?.();
      resolve(code);
    }),
  );
  socket.on("message", (raw) => {
    messages.push(JSON.parse(raw.toString()));
    wake?.();
  });
  await new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  if (token) assert.equal(socket.protocol, "connect4.v1");
  async function next(predicate, timeout = 10000) {
    const end = Date.now() + timeout;
    while (true) {
      while (messages.length) {
        const message = messages.shift();
        if (predicate(message)) return message.payload;
        if (message.type === "error")
          throw Error("Unexpected " + message.payload.code);
      }
      if (closed !== undefined) throw Error("Socket closed " + closed);
      let timer;
      try {
        await new Promise((resolve, reject) => {
          wake = resolve;
          timer = setTimeout(
            () => reject(new Error("Missing WebSocket reply: " + predicate)),
            Math.max(0, end - Date.now()),
          );
        });
      } finally {
        clearTimeout(timer);
        wake = undefined;
      }
    }
  }
  return {
    send: (type, payload = {}) =>
      socket.send(JSON.stringify({ type, payload })),
    state: (matches = () => true, timeout) =>
      next((m) => m.type === "state.snapshot" && matches(m.payload), timeout),
    error: () => next((m) => m.type === "error"),
    disconnect: () => {
      socket.close();
      return close;
    },
    close,
  };
}

export async function playPrivate(base) {
  const first = await identity(base);
  const second = await identity(base, "capacitor://localhost");
  const sockets = [];
  async function open(profile) {
    const peer = await connect(profile);
    sockets.push(peer);
    return peer;
  }
  try {
    const host = await open(first);
    const guest = await open(second);
    assert.equal((await host.state()).room, null);
    assert.equal((await guest.state()).room, null);
    host.send("room.create");
    const invite = await host.state();
    assert.equal(invite.game.status, "waiting");
    assert.match(invite.room.code, /^[A-Z2-9]{6}$/);
    guest.send("room.join", { code: invite.room.code.toLowerCase() });
    assert.equal((await host.state()).game.you, "green");
    assert.equal((await guest.state()).game.you, "pink");
    guest.send("game.move", { column: 3 });
    assert.equal((await guest.error()).code, "not_your_turn");
    host.send("game.move", { column: 7 });
    assert.equal((await host.error()).code, "invalid_column");
    host.send("game.move", { column: 0 });
    assert.equal((await guest.state()).game.history, "1");
    await guest.disconnect();
    const paused = await host.state((s) => s.game?.status === "paused");
    assert.ok(paused.game.grace_deadline - paused.server_time > 27);
    const back = await open(second);
    assert.equal((await back.state()).game.history, "1");
    assert.equal((await host.state()).game.status, "playing");
    const current = await open(first);
    assert.equal(await host.close, 4001);
    assert.equal((await current.state()).game.history, "1");
    for (const [i, column] of [1, 0, 1, 0, 1, 0].entries()) {
      (i % 2 === 0 ? back : current).send("game.move", { column });
      await back.state((s) => s.game?.history.length === i + 2);
    }
    const result = await current.state((s) => s.game?.status === "finished");
    assert.equal(result.game.winner, "green");
    assert.equal(result.game.winning_cells.length, 4);
    assert.equal(result.game.series.you, 1);
    current.send("game.rematch");
    await back.state((s) => s.game?.rematch.green);
    back.send("game.rematch");
    const rematch = await current.state((s) => s.game?.history === "");
    assert.equal(rematch.game.first, "pink");
    assert.equal(rematch.game.you, "green");
    assert.equal(rematch.game.series.you, 1);
    back.send("game.leave");
    const left = await current.state((s) => s.game?.result_reason === "left");
    assert.equal(left.game.series.you, 2);
    assert.equal(left.game.rematch_available, false);
    current.send("game.leave");
    await current.state((s) => !s.room);
  } finally {
    await Promise.all(sockets.map((s) => s.disconnect()));
  }
}
