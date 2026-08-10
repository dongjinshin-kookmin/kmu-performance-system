import "server-only";
import crypto from "node:crypto";
import { sessionSecret } from "./secret";
export const COOKIE_NAME = "kmp_sid";
export function newSessionId(): string { return crypto.randomBytes(32).toString("base64url"); }
export function signToken(sid: string): string {
  const mac = crypto.createHmac("sha256", sessionSecret()).update(sid).digest("base64url");
  return `v1.${sid}.${mac}`;
}
export function verifyToken(tok: string | undefined): string | null {
  if (!tok) return null;
  const p = tok.split("."); if (p.length !== 3 || p[0] !== "v1") return null;
  const exp = crypto.createHmac("sha256", sessionSecret()).update(p[1]).digest("base64url");
  const a = Buffer.from(p[2]), b = Buffer.from(exp);
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? p[1] : null;
}
export const COOKIE_OPTS = () => ({ httpOnly: true, sameSite: "lax" as const, path: "/",
  secure: process.env.KMP_COOKIE_SECURE === "true", maxAge: 60 * 60 * 24 * 7 });
