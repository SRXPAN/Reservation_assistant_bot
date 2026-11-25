// Хто адміністратор: власник (OWNER_ID, завжди), ADMIN_IDS із wrangler.toml (запасний варіант)
// і ті, кого власник додав кнопками в боті (таблиця admins). Кожна зміна списку — в audit_log.

import { isAdmin as isEnvAdmin, parseAdminIds, type Env } from "./config";
import { safeError } from "./log";
import { audit } from "./store";

export const isOwnerId = (userId: number | undefined | null, env: Env): boolean =>
  typeof userId === "number" && userId > 0 && String(userId) === String(env.OWNER_ID ?? "").trim();

/**
 * Єдина перевірка прав адміністратора.
 * Без кешу між запитами: Cloudflare може тримати кілька копій бота, і кеш у «сусідній» копії лишив би
 * видаленому адміну доступ ще на хвилину. Один індексований запит до D1 на дію — у межах лімітів із запасом.
 */
export async function isAdminAsync(db: D1Database, userId: number | undefined | null, env: Env): Promise<boolean> {
  if (isEnvAdmin(userId, env)) return true;
  if (typeof userId !== "number" || !Number.isSafeInteger(userId) || userId <= 0) return false;
  try {
    return (await db.prepare("SELECT 1 AS ok FROM admins WHERE tg_id = ?1").bind(userId).first()) !== null;
  } catch (err) {
    // Напр., міграцію 0006 ще не застосовано: тоді адміни — лише власник і ADMIN_IDS.
    console.error("Перевірка адміна в D1", safeError(err));
    return false;
  }
}

export type AdminSource = "owner" | "settings" | "bot";

export interface AdminInfo {
  tg_id: number;
  name: string | null;
  source: AdminSource;
  added_at: string | null;
}

/** Усі адміни: власник, потім із налаштувань, потім додані в боті. */
export async function listAdmins(db: D1Database, env: Env): Promise<AdminInfo[]> {
  const out: AdminInfo[] = [];
  const seen = new Set<number>();
  const owner = Number(String(env.OWNER_ID ?? "").trim());
  for (const id of parseAdminIds(env)) {
    seen.add(id);
    out.push({ tg_id: id, name: null, source: id === owner ? "owner" : "settings", added_at: null });
  }
  out.sort((a, b) => (a.source === "owner" ? -1 : b.source === "owner" ? 1 : 0));
  const { results } = await db
    .prepare("SELECT tg_id, name, added_at FROM admins ORDER BY added_at, tg_id")
    .all<{ tg_id: number; name: string | null; added_at: string }>();
  for (const r of results) {
    if (seen.has(r.tg_id)) continue;
    out.push({ tg_id: r.tg_id, name: r.name, source: "bot", added_at: r.added_at });
  }
  return out;
}

export interface Actor {
  id: number;
  name: string;
}

/** Додати адміна. "exists" — вже адмін (зокрема власник чи ADMIN_IDS). */
export async function addAdmin(
  db: D1Database,
  env: Env,
  person: { tg_id: number; name: string },
  by: Actor,
  via: "contact" | "invite",
): Promise<"added" | "exists"> {
  if (isEnvAdmin(person.tg_id, env)) return "exists";
  const res = await db
    .prepare("INSERT OR IGNORE INTO admins (tg_id, name, added_by) VALUES (?1, ?2, ?3)")
    .bind(person.tg_id, person.name.slice(0, 64), by.id)
    .run();
  if ((res.meta.changes ?? 0) !== 1) return "exists";
  await audit(db, { user_id: by.id, user_name: by.name, action: "admin_add", details: { tg_id: person.tg_id, name: person.name, via } });
  return "added";
}

/** Прибрати адміна, доданого в боті. Власника й ADMIN_IDS так прибрати не можна. */
export async function removeAdmin(db: D1Database, env: Env, tgId: number, by: Actor): Promise<"removed" | "protected" | "missing"> {
  if (isEnvAdmin(tgId, env)) return "protected";
  const row = await db.prepare("SELECT name FROM admins WHERE tg_id = ?1").bind(tgId).first<{ name: string | null }>();
  if (!row) return "missing";
  await db.prepare("DELETE FROM admins WHERE tg_id = ?1").bind(tgId).run();
  await audit(db, { user_id: by.id, user_name: by.name, action: "admin_remove", details: { tg_id: tgId, name: row.name } });
  return "removed";
}

export async function adminName(db: D1Database, tgId: number): Promise<string | null> {
  const row = await db.prepare("SELECT name FROM admins WHERE tg_id = ?1").bind(tgId).first<{ name: string | null }>();
  return row?.name ?? null;
}

/* ───────────── запрошення за посиланням ───────────── */

export const INVITE_TTL_MS = 24 * 60 * 60 * 1000;

/** 16 символів [A-Za-z0-9_-] — підходить для параметра ?start= (до 64 символів). */
export function newInviteToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function createInvite(db: D1Database, by: Actor, nowMs: number): Promise<string> {
  const token = newInviteToken();
  await db
    .prepare("INSERT INTO admin_invites (token, created_by, expires_at) VALUES (?1, ?2, ?3)")
    .bind(token, by.id, nowMs + INVITE_TTL_MS)
    .run();
  await audit(db, { user_id: by.id, user_name: by.name, action: "admin_invite" });
  return token;
}

export interface InviteRow {
  token: string;
  created_by: number;
  expires_at: number;
  status: "open" | "pending" | "accepted" | "declined";
  used_by: number | null;
  used_name: string | null;
}

export async function getInvite(db: D1Database, token: string): Promise<InviteRow | null> {
  if (!/^[A-Za-z0-9_-]{8,40}$/.test(token)) return null;
  return db.prepare("SELECT * FROM admin_invites WHERE token = ?1").bind(token).first<InviteRow>();
}

/** Стан посилання для людини, що його відкрила. */
export function inviteProblem(inv: InviteRow | null, nowMs: number): "invalid" | "expired" | "used" | null {
  if (!inv) return "invalid";
  if (inv.status !== "open") return "used";
  if (inv.expires_at <= nowMs) return "expired";
  return null;
}

/** Людина натиснула «Стати адміністратором»: посилання стає використаним (атомарно, лише один раз). */
export async function claimInvite(db: D1Database, token: string, person: { id: number; name: string }, nowMs: number): Promise<InviteRow | null> {
  const res = await db
    .prepare("UPDATE admin_invites SET status = 'pending', used_by = ?2, used_name = ?3 WHERE token = ?1 AND status = 'open' AND expires_at > ?4")
    .bind(token, person.id, person.name.slice(0, 64), nowMs)
    .run();
  if ((res.meta.changes ?? 0) !== 1) return null;
  return getInvite(db, token);
}

/** Рішення власника щодо запиту за посиланням (лише один раз). */
export async function decideInvite(db: D1Database, token: string, accept: boolean): Promise<InviteRow | null> {
  const res = await db
    .prepare("UPDATE admin_invites SET status = ?2 WHERE token = ?1 AND status = 'pending'")
    .bind(token, accept ? "accepted" : "declined")
    .run();
  if ((res.meta.changes ?? 0) !== 1) return null;
  return getInvite(db, token);
}
