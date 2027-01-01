import {
  emptyBoard,
  winningCells,
  RuleError,
} from "../../frontend/src/local/rules";
import { COLUMNS, ROWS } from "../../frontend/src/local/constants";
import type { Color, GameState, Snapshot } from "../../frontend/src/types";

export const colors: Color[] = ["green", "pink"];
export function other(c: Color): Color {
  return c === "green" ? "pink" : "green";
}
export type Room = {
  info: NonNullable<Snapshot["room"]>;
  // Keep the seat after leaving so the opponent can still see who they beat.
  seats: Record<Color, string>;
  scores: Record<Color, number>;
  draws: number;
  state: Omit<
    GameState,
    | "players"
    | "series"
    | "you"
    | "rematch_requested"
    | "rematch_available"
    | "grace_deadline"
  >;
};
function position(first: Color) {
  return {
    board: emptyBoard(),
    history: "",
    turn: first,
    first,
    winner: null,
    winning_cells: [],
    result_reason: null,
    rematch: { green: false, pink: false },
  };
}
export function createRoom(
  green: string,
  pink: string,
  code: string | null,
): Room {
  return {
    info: {
      id: crypto.randomUUID(),
      mode: code ? "private" : "matchmaking",
      code,
    },
    seats: { green, pink },
    scores: { green: 0, pink: 0 },
    draws: 0,
    state: {
      ...position("green"),
      revision: 1,
      difficulty: null,
      status: pink ? "playing" : "waiting",
    },
  };
}

export function finish(
  room: Room,
  winner: Color | null,
  reason: GameState["result_reason"],
) {
  const state = room.state;
  if (state.status === "finished") return;
  state.status = "finished";
  state.winner = winner;
  state.result_reason = reason;
  if (winner) room.scores[winner]++;
  else room.draws++;
}

export function play(room: Room, color: Color, column: unknown) {
  const state = room.state;
  if (state.status !== "playing") throw new RuleError("game_not_playable");
  if (state.turn !== color) throw new RuleError("not_your_turn");
  if (typeof column !== "number" || !Number.isInteger(column))
    throw new RuleError("invalid_payload");
  if (column < 0 || column >= COLUMNS) throw new RuleError("invalid_column");
  let row = ROWS - 1;
  while (row >= 0 && state.board[row][column] !== null) row--;
  if (row < 0) throw new RuleError("column_full");
  state.board[row][column] = color;
  state.history += String(column + 1);
  state.winning_cells = winningCells(state.board, color);
  if (state.winning_cells.length) finish(room, color, "connect_four");
  else if (state.history.length === ROWS * COLUMNS) finish(room, null, "draw");
  else state.turn = other(color);
}

export function rematch(room: Room, color: Color) {
  const state = room.state;
  state.rematch[color] = true;
  if (state.rematch.green && state.rematch.pink) {
    Object.assign(state, position(other(state.first)), { status: "playing" });
    state.revision++;
  }
}
