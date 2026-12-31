import { DurableObject } from "cloudflare:workers";
import { version } from "../../frontend/package.json";
import {
  credentials,
  newProfile,
  newToken,
  sessionKey,
  updateProfile,
} from "./session";
import { RuleError } from "../../frontend/src/local/rules";
import type { Snapshot, GameState } from "../../frontend/src/types";
import {
  colors,
  createRoom,
  other,
  play,
  finish,
  rematch,
  type Room,
} from "./room";
import type { Profile } from "./session";

interface Env {
  GAMES: DurableObjectNamespace<GameService>;
  ASSETS: Fetcher;
  REVISION?: string;
}

const linksHost = "connect4-app.oraclelee.com";
const aasa = "/.well-known/apple-app-site-association";
function association(links: boolean) {
  const components = [
    {
      "/": "/r/??????",
      comment: links
        ? "The banner on an invite: /r/ and a six-character room code."
        : "An invite link: /r/ and a six-character room code.",
    },
    links
      ? {
          "/": "/open",
          comment: "The banner on any other page: opens the app's home screen.",
        }
      : {
          "/": "/",
          "?": { room: "??????" },
          comment: "An older invite link: /?room= and a six-character code.",
        },
  ];
  return Response.json(
    {
      applinks: {
        details: [
          { appIDs: ["J89WNJYJ63.com.oraclelee.connect4"], components },
        ],
      },
    },
    { headers: { "Cache-Control": "public, max-age=3600" } },
  );
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const links = url.hostname === linksHost;
    if (path === aasa) return association(links);
    if (links)
      return new Response(null, {
        status: 302,
        headers: {
          Location: "https://apps.apple.com/app/id6816204087",
          "Cache-Control": "no-store",
        },
      });
    if (
      ["/api/session", "/api/health", "/api/edge-readiness", "/ws"].includes(
        path,
      )
    ) {
      return env.GAMES.getByName(url.hostname).fetch(request);
    }
    if (path.startsWith("/api/")) return new Response(null, { status: 404 });
    if (!["GET", "HEAD"].includes(request.method))
      return new Response(null, { status: 405 });
    const asset = await env.ASSETS.fetch(request);
    if (asset.status !== 404 || path.startsWith("/assets/")) return asset;
    return env.ASSETS.fetch(new Request(new URL("/", url), request));
  },
} satisfies ExportedHandler<Env>;

const TTL = 30 * 60_000;
type Player = {
  id: string;
  profile: string;
  room: string | null;
  queued: number | null;
  connection: string | null;
  deadline: number | null;
};

export class GameService extends DurableObject<Env> {
  private sql = this.ctx.storage.sql;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS players (
        id TEXT PRIMARY KEY, profile TEXT NOT NULL,
        room TEXT, queued INTEGER, connection TEXT, deadline INTEGER, expires INTEGER
      );
      CREATE INDEX IF NOT EXISTS live ON players(connection) WHERE connection IS NOT NULL;
      CREATE INDEX IF NOT EXISTS expiry ON players(expires) WHERE expires IS NOT NULL;
      CREATE INDEX IF NOT EXISTS deadlines ON players(deadline) WHERE deadline IS NOT NULL;
      CREATE INDEX IF NOT EXISTS queue ON players(queued) WHERE queued IS NOT NULL;
      CREATE TABLE IF NOT EXISTS rooms (id TEXT PRIMARY KEY, code TEXT UNIQUE, body TEXT NOT NULL);
    `);
    // Hibernation preserves sockets. A process restart may have lost them
    // without a close callback. Grant those players the usual reconnect time.
    for (const p of this.sql
      .exec<Player>("SELECT * FROM players WHERE connection IS NOT NULL")
      .toArray()) {
      if (
        !this.ctx
          .getWebSockets(p.id)
          .some((ws) => ws.deserializeAttachment()?.key === p.connection)
      )
        this.offline(p);
    }
    this.ctx.blockConcurrencyWhile(() => this.schedule());
  }

  private player(id: string) {
    return this.sql
      .exec<Player>("SELECT * FROM players WHERE id=?", id)
      .toArray()[0];
  }

  async fetch(request: Request) {
    const url = new URL(request.url);
    if (
      url.pathname === "/api/health" ||
      url.pathname === "/api/edge-readiness"
    ) {
      this.sql.exec("SELECT id FROM players LIMIT 1").toArray();
      return Response.json(
        {
          status: "ok",
          version,
          revision: this.env.REVISION ?? "local",
          backend: "durable-object",
          solver: { execution: "client-wasm" },
        },
        { headers: { "Cache-Control": "no-store" } },
      );
    }
    const socket = url.pathname === "/ws";
    const auth = credentials(request, socket);
    if (!auth) return new Response(null, { status: 403 });
    const { app, headers, token } = auth;
    if (request.method === "OPTIONS" && !socket && app)
      return new Response(null, { status: 204, headers });
    if (request.method !== "GET" && (socket || request.method !== "PATCH"))
      return new Response(null, { status: 405, headers });
    const invalid = (detail: string) =>
      Response.json({ detail }, { status: 422, headers });
    let change: Record<string, unknown> | undefined;
    if (request.method === "PATCH") {
      const raw = await request.text();
      if (raw.length > 2048) return invalid("invalid_payload");
      try {
        change = JSON.parse(raw);
      } catch {
        return invalid("invalid_payload");
      }
      if (!change || typeof change !== "object" || Array.isArray(change))
        return invalid("invalid_payload");
    }
    const candidate = newToken();
    const [id, fresh] = await Promise.all([
      token ? sessionKey(token) : null,
      sessionKey(candidate),
    ]);
    // A late alarm must not let a reconnect beat an elapsed deadline.
    this.expire();
    const player = id ? this.player(id) : undefined;
    if (socket) {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
        return new Response(null, { status: 426 });
      if (!player && !app) return new Response(null, { status: 403 });
      const [client, server] = Object.values(new WebSocketPair());
      if (app) headers.set("Sec-WebSocket-Protocol", "connect4.v1");
      if (!player) {
        server.accept();
        server.close(4401, "Refresh session");
      } else {
        this.accept(player, server);
      }
      return new Response(null, { status: 101, webSocket: client, headers });
    }
    let profile: Profile = player ? JSON.parse(player.profile) : newProfile();
    if (change) {
      const updated = updateProfile(profile, change);
      if (typeof updated === "string") return invalid(updated);
      profile = updated;
    }
    if (!player) {
      this.sql.exec(
        "INSERT INTO players (id,profile,expires) VALUES(?,?,?)",
        fresh,
        JSON.stringify(profile),
        Date.now() + TTL,
      );
      if (!app)
        headers.set(
          "Set-Cookie",
          "c4_session=" +
            candidate +
            "; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000" +
            (url.protocol === "https:" ? "; Secure" : ""),
        );
      await this.schedule();
    } else if (change) {
      this.sql.exec(
        "UPDATE players SET profile=? WHERE id=?",
        JSON.stringify(profile),
        player.id,
      );
    }
    return Response.json(
      {
        ...profile,
        created: !player,
        ...(app ? { token: player ? token : candidate } : {}),
      },
      { headers },
    );
  }

  private room(id: string | null) {
    if (!id) return null;
    const row = this.sql
      .exec<{ body: string }>("SELECT body FROM rooms WHERE id=?", id)
      .toArray()[0];
    return row ? (JSON.parse(row.body) as Room) : null;
  }

  private members(room: Room) {
    return {
      green: this.player(room.seats.green),
      pink: this.player(room.seats.pink),
    };
  }

  private canRematch(room: Room, members = this.members(room)) {
    return (
      room.state.status === "finished" &&
      colors.every((c) => members[c]?.room === room.info.id)
    );
  }

  private save(room: Room) {
    this.sql.exec(
      "INSERT INTO rooms(id,code,body) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
      room.info.id,
      room.info.code,
      JSON.stringify(room),
    );
  }

  private remove(room: Room) {
    this.sql.exec("DELETE FROM rooms WHERE id=?", room.info.id);
    for (const id of Object.values(room.seats)) {
      if (id)
        this.sql.exec(
          "UPDATE players SET room=NULL,deadline=NULL WHERE id=? AND room=?",
          id,
          room.info.id,
        );
    }
  }

  private send(id: string) {
    const player = this.player(id);
    if (!player?.connection) return;
    const room = this.room(player.room);
    const snapshot: Snapshot = {
      server_time: Date.now() / 1000,
      session: JSON.parse(player.profile),
      queue: { searching: player.queued !== null },
      room: room?.info ?? null,
      game: null,
    };
    if (room) {
      const you = room.seats.green === id ? "green" : "pink";
      const members = this.members(room);
      const players: GameState["players"] = {};
      const deadlines: number[] = [];
      for (const c of colors) {
        if (!room.seats[c]) continue;
        const member = members[c];
        const present = member?.room === room.info.id;
        const deadline =
          present && room.state.status === "paused" && member.deadline
            ? member.deadline / 1000
            : null;
        if (deadline) deadlines.push(deadline);
        players[c] = {
          nickname: member ? JSON.parse(member.profile).nickname : "Player",
          connected: present && !!member.connection,
          is_ai: false,
          grace_deadline: deadline,
        };
      }
      snapshot.game = {
        ...room.state,
        you,
        players,
        rematch_requested: room.state.rematch[you],
        rematch_available: this.canRematch(room, members),
        grace_deadline: deadlines.length ? Math.min(...deadlines) : null,
        series: {
          you: room.scores[you],
          opponent: room.scores[other(you)],
          draws: room.draws,
        },
      };
    }
    for (const ws of this.ctx.getWebSockets(id)) {
      if (
        ws.readyState === WebSocket.OPEN &&
        ws.deserializeAttachment()?.key === player.connection
      )
        ws.send(JSON.stringify({ type: "state.snapshot", payload: snapshot }));
    }
  }

  private notify(room: Room | null, id: string) {
    const ids = new Set([id]);
    if (room)
      for (const member of Object.values(room.seats)) {
        if (member && this.player(member)?.room === room.info.id)
          ids.add(member);
      }
    for (const member of ids) this.send(member);
  }

  private accept(player: Player, ws: WebSocket) {
    const id = player.id;
    const key = crypto.randomUUID();
    const previous = this.ctx.getWebSockets(id);
    this.ctx.acceptWebSocket(ws, [id]);
    ws.serializeAttachment({ id, key });
    this.sql.exec(
      "UPDATE players SET connection=?,deadline=NULL,expires=NULL WHERE id=?",
      key,
      id,
    );
    const room = this.room(player.room);
    if (room) {
      const members = this.members(room);
      if (
        room.state.status === "paused" &&
        colors.every((c) => members[c]?.connection)
      )
        room.state.status = "playing";
      room.state.revision++;
      this.save(room);
    }
    for (const old of previous)
      if (old.readyState === WebSocket.OPEN)
        old.close(4001, "Replaced by a newer connection");
    this.notify(player.queued !== null ? this.pair(id) : room, id);
  }

  private current(ws: WebSocket) {
    const ref = ws.deserializeAttachment();
    if (!ref) return;
    const p = this.player(ref.id);
    return p?.connection === ref.key ? p : undefined;
  }

  private code() {
    const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    for (;;) {
      const code = Array.from(
        crypto.getRandomValues(new Uint8Array(6)),
        (n) => alphabet[n % alphabet.length],
      ).join("");
      if (
        !this.sql.exec("SELECT id FROM rooms WHERE code=?", code).toArray()
          .length
      )
        return code;
    }
  }

  private pair(id: string) {
    const opponent = this.sql
      .exec<{ id: string }>(
        "SELECT id FROM players WHERE queued IS NOT NULL AND connection IS NOT NULL AND id<>? ORDER BY queued LIMIT 1",
        id,
      )
      .toArray()[0];
    if (!opponent) return null;
    const room =
      Math.random() < 0.5
        ? createRoom(id, opponent.id, null)
        : createRoom(opponent.id, id, null);
    this.sql.exec(
      "UPDATE players SET queued=NULL,room=? WHERE id IN (?,?)",
      room.info.id,
      id,
      opponent.id,
    );
    this.save(room);
    return room;
  }

  private handle(
    p: Player,
    type: string,
    payload: Record<string, unknown>,
  ): Room | null {
    const id = p.id;
    if (type === "state.request") return null;
    if (["room.create", "room.join", "queue.join"].includes(type)) {
      if (p.room) throw new RuleError("already_in_game");
      if (p.queued !== null) throw new RuleError("already_searching");
    }
    if (type === "queue.join") {
      const room = this.pair(id);
      if (!room)
        this.sql.exec("UPDATE players SET queued=? WHERE id=?", Date.now(), id);
      return room;
    }
    if (type === "queue.leave") {
      if (p.queued !== null)
        this.sql.exec("UPDATE players SET queued=NULL WHERE id=?", id);
      return null;
    }
    if (type === "room.create" || type === "room.join") {
      let room: Room;
      if (type === "room.create") room = createRoom(id, "", this.code());
      else {
        if (typeof payload.code !== "string")
          throw new RuleError("invalid_payload");
        const code = payload.code.trim().toUpperCase();
        const row = this.sql
          .exec<{ id: string }>("SELECT id FROM rooms WHERE code=?", code)
          .toArray()[0];
        const found = row && this.room(row.id);
        if (!found) throw new RuleError("room_not_found");
        room = found;
        if (room.state.status !== "waiting" || room.seats.pink)
          throw new RuleError("room_full");
        if (!this.player(room.seats.green)?.connection)
          throw new RuleError("host_disconnected");
        room.seats.pink = id;
        room.state.status = "playing";
        room.state.revision++;
      }
      this.sql.exec("UPDATE players SET room=? WHERE id=?", room.info.id, id);
      this.save(room);
      return room;
    }
    if (!["game.move", "game.rematch", "game.leave"].includes(type))
      throw new RuleError("unknown_message");
    const room = this.room(p.room);
    if (!room) throw new RuleError("not_in_game");
    const color = colors.find((c) => room.seats[c] === id);
    if (!color) throw new RuleError("not_a_player");
    if (type === "game.move") play(room, color, payload.column);
    if (type === "game.rematch") {
      if (!this.canRematch(room)) throw new RuleError("rematch_unavailable");
      rematch(room, color);
    }
    if (type === "game.leave") {
      this.sql.exec("UPDATE players SET room=NULL WHERE id=?", id);
      if (this.player(room.seats[other(color)])?.room !== room.info.id) {
        this.remove(room);
        return null;
      }
      finish(room, other(color), "left");
      room.state.rematch = { green: false, pink: false };
    }
    room.state.revision++;
    this.save(room);
    return room;
  }

  webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    this.expire();
    const p = this.current(ws);
    if (!p) return;
    try {
      if (typeof raw !== "string" || raw.length > 4096)
        throw new RuleError("invalid_message");
      let message;
      try {
        message = JSON.parse(raw);
      } catch {
        throw new RuleError("invalid_message");
      }
      if (
        typeof message?.type !== "string" ||
        (message.payload !== undefined &&
          (!message.payload ||
            typeof message.payload !== "object" ||
            Array.isArray(message.payload)))
      )
        throw new RuleError("invalid_message");
      const room = this.ctx.storage.transactionSync(() =>
        this.handle(p, message.type, message.payload ?? {}),
      );
      this.notify(room, p.id);
    } catch (error) {
      if (!(error instanceof RuleError)) throw error;
      ws.send(JSON.stringify({ type: "error", payload: { code: error.code } }));
    }
  }

  async webSocketClose(ws: WebSocket, code = 1006, reason = "") {
    if (code !== 1006 && ws.readyState === WebSocket.CLOSING) {
      if (code === 1005) ws.close();
      else ws.close(code, reason);
    }
    this.expire();
    const p = this.current(ws);
    if (!p) return;
    this.offline(p);
    await this.schedule();
  }

  private offline(p: Player) {
    const deadline = p.room || p.queued !== null ? Date.now() + 30000 : null;
    this.sql.exec(
      "UPDATE players SET connection=NULL,deadline=?,expires=? WHERE id=?",
      deadline,
      Date.now() + TTL,
      p.id,
    );
    const room = this.room(p.room);
    if (room) {
      room.state.rematch[room.seats.green === p.id ? "green" : "pink"] = false;
      if (room.state.status === "playing") room.state.status = "paused";
      room.state.revision++;
      this.save(room);
      this.notify(room, p.id);
    }
  }
  webSocketError(ws: WebSocket) {
    return this.webSocketClose(ws);
  }

  private async schedule() {
    const { next } = this.sql
      .exec<{ next: number | null }>(
        `
      SELECT min(t) AS next FROM (
        SELECT min(expires) AS t FROM players WHERE expires IS NOT NULL
        UNION ALL SELECT min(deadline) FROM players WHERE deadline IS NOT NULL
      )`,
      )
      .one();
    if (next !== null) {
      const current = await this.ctx.storage.getAlarm();
      if (current === null || current > next)
        await this.ctx.storage.setAlarm(next);
    }
  }

  private expire() {
    const now = Date.now();
    const due = this.sql
      .exec<Player>(
        "SELECT * FROM players WHERE deadline<=? ORDER BY deadline",
        now,
      )
      .toArray();
    for (const p of due) {
      this.sql.exec(
        "UPDATE players SET queued=NULL,deadline=NULL WHERE id=?",
        p.id,
      );
      const room = this.room(p.room);
      if (!room) continue;
      if (room.state.status === "waiting") {
        this.remove(room);
        continue;
      }
      if (room.state.status === "finished") {
        const members = this.members(room);
        if (
          !colors.some(
            (c) => members[c]?.room === room.info.id && members[c]?.connection,
          )
        )
          this.remove(room);
        continue;
      }
      finish(room, room.seats.green === p.id ? "pink" : "green", "forfeit");
      room.state.revision++;
      this.save(room);
      this.notify(room, p.id);
    }
    this.sql.exec(
      "DELETE FROM players WHERE expires<=? AND connection IS NULL",
      now,
    );
  }

  async alarm() {
    this.expire();
    await this.schedule();
  }
}
