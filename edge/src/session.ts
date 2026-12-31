import { isLocale, type Locale } from "../../frontend/src/locales";
import type { Snapshot } from "../../frontend/src/types";

export type Profile = Required<Snapshot["session"]>;
const names: Record<Locale, string> = {
  "zh-TW": "玩家",
  en: "Player",
  th: "ผู้เล่น",
};
export const originOfApp = (origin: string | null) =>
  origin === "capacitor://localhost" || origin === "https://localhost";

export function newProfile(): Profile {
  const number = 1000 + Math.floor(Math.random() * 9000);
  return {
    locale: "zh-TW",
    nickname: names["zh-TW"] + " " + number,
    default_number: number,
  };
}

export function updateProfile(
  profile: Profile,
  change: Record<string, unknown>,
): Profile | string {
  const { locale = "zh-TW", default_number, nickname } = change;
  if (!isLocale(locale)) return "invalid_locale";
  if (default_number != null) {
    if (
      typeof default_number !== "number" ||
      !Number.isInteger(default_number) ||
      default_number < 1000 ||
      default_number > 9999
    )
      return "invalid_default_number";
    return {
      locale,
      default_number,
      nickname: names[locale] + " " + default_number,
    };
  }
  const value = typeof nickname === "string" ? nickname.trim() : "";
  if (!/^[^\u0000-\u001f\u007f]{1,18}$/u.test(value)) return "invalid_nickname";
  const number = profile.default_number;
  if (
    default_number === undefined &&
    number !== null &&
    Object.values(names).some((prefix) => value === prefix + " " + number)
  ) {
    return {
      locale,
      default_number: number,
      nickname: names[locale] + " " + number,
    };
  }
  return { locale, nickname: value, default_number: null };
}

// Keep bearer values out of stored game state and WebSocket attachments.
export async function sessionKey(token: string) {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(token),
  );
  return btoa(String.fromCharCode(...new Uint8Array(hash)));
}

export function newToken() {
  return "edge_" + crypto.randomUUID() + crypto.randomUUID();
}

export function credentials(request: Request, socket: boolean) {
  const origin = request.headers.get("Origin");
  const app = originOfApp(origin);
  const protocols =
    request.headers
      .get("Sec-WebSocket-Protocol")
      ?.split(",")
      .map((p) => p.trim()) ?? [];
  if (app && socket && !protocols.includes("connect4.v1")) return null;
  if (origin && !app && origin !== new URL(request.url).origin) return null;
  const token = app
    ? socket
      ? protocols
          .find((p) => p.startsWith("connect4.token."))
          ?.slice("connect4.token.".length)
      : request.headers.get("Authorization")?.match(/^Bearer (\S+)$/i)?.[1]
    : request.headers.get("Cookie")?.match(/(?:^|;\s*)c4_session=([^;]+)/)?.[1];
  const headers = new Headers({ "Cache-Control": "no-store", Vary: "Origin" });
  if (origin && app) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
    headers.set("Access-Control-Allow-Methods", "GET, PATCH");
    headers.set("Access-Control-Max-Age", "600");
  }
  return {
    app,
    token: token && token.length <= 128 ? token : undefined,
    headers,
  };
}
