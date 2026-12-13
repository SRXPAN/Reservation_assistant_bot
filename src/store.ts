// Доступ до таблиць D1: прив'язка гілки, ForceReply-запити, журнал, броні й сесії клієнтів, кроки адміна.

import { isAdminAsync } from "./admins";
import { clubContactInfo, type ClubContactInfo, type Env } from "./config";

/** Довільне значення в kv (JSON). */
export async function kvGet<T>(db: D1Database, key: string): Promise<T | null> {
  const row = await db.prepare("SELECT value FROM kv WHERE key = ?1").bind(key).first<{ value: string }>();
  return row ? (JSON.parse(row.value) as T) : null;
}

export async function kvSet(db: D1Database, key: string, value: unknown): Promise<void> {
  await db
    .prepare("INSERT INTO kv (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
    .bind(key, JSON.stringify(value))
    .run();
}

export interface Binding {
  chat_id: number;
  thread_id: number | null;
  menu_message_id?: number | null;
}

export async function getBinding(db: D1Database): Promise<Binding | null> {
  const row = await db.prepare("SELECT value FROM kv WHERE key = 'binding'").first<{ value: string }>();
  return row ? (JSON.parse(row.value) as Binding) : null;
}

export async function setBinding(db: D1Database, b: Binding): Promise<void> {
  await db
    .prepare("INSERT INTO kv (key, value) VALUES ('binding', ?1) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
    .bind(JSON.stringify(b))
    .run();
}

export async function createPrompt(db: D1Database, p: { chat_id: number; message_id: number; card_id: string | null; field: string; user_id: number }) {
  await db
    .prepare("INSERT OR REPLACE INTO prompts (chat_id, message_id, card_id, field, user_id) VALUES (?1, ?2, ?3, ?4, ?5)")
    .bind(p.chat_id, p.message_id, p.card_id, p.field, p.user_id)
    .run();
}

export async function takePrompt(db: D1Database, chatId: number, messageId: number) {
  const row = await db
    .prepare("SELECT * FROM prompts WHERE chat_id = ?1 AND message_id = ?2")
    .bind(chatId, messageId)
    .first<{ card_id: string | null; field: string; user_id: number }>();
  if (row) await db.prepare("DELETE FROM prompts WHERE chat_id = ?1 AND message_id = ?2").bind(chatId, messageId).run();
  return row;
}

export interface AuditRow {
  at: string;
  user_name: string | null;
  action: string;
  card_id: string | null;
  details: string | null;
}

export async function recentAudit(db: D1Database, limit = 25): Promise<AuditRow[]> {
  const { results } = await db
    .prepare("SELECT at, user_name, action, card_id, details FROM audit_log ORDER BY id DESC LIMIT ?1")
    .bind(limit)
    .all<AuditRow>();
  return results;
}

export async function audit(
  db: D1Database,
  e: { user_id?: number | null; user_name?: string | null; action: string; card_id?: string | null; details?: unknown },
): Promise<void> {
  await db
    .prepare("INSERT INTO audit_log (user_id, user_name, action, card_id, details) VALUES (?1, ?2, ?3, ?4, ?5)")
    .bind(e.user_id ?? null, e.user_name ?? null, e.action, e.card_id ?? null, e.details === undefined ? null : JSON.stringify(e.details))
    .run();
}

/* ───────────── клієнтський самозапис ───────────── */

export interface ClientBookingRow {
  booking_id: string;
  client_tg_id: number;
  status: "active" | "cancelled";
  created_at: string;
}

export async function saveClientBooking(db: D1Database, bookingId: string, clientTgId: number): Promise<void> {
  await db
    .prepare(
      `INSERT OR REPLACE INTO client_bookings (booking_id, client_tg_id, status)
       VALUES (?1, ?2, 'active')`,
    )
    .bind(bookingId, clientTgId)
    .run();
}

export async function markClientBookingCancelled(db: D1Database, bookingId: string): Promise<void> {
  await db.prepare("UPDATE client_bookings SET status = 'cancelled' WHERE booking_id = ?1").bind(bookingId).run();
}

export async function getClientBooking(db: D1Database, bookingId: string): Promise<ClientBookingRow | null> {
  return db.prepare("SELECT * FROM client_bookings WHERE booking_id = ?1").bind(bookingId).first<ClientBookingRow>();
}

/** Пошук активної броні з обов'язковою фільтрацією за `client_tg_id` на рівні SQL (IDOR-захист). */
export async function getClientBookingForUser(
  db: D1Database,
  bookingId: string,
  clientTgId: number,
): Promise<ClientBookingRow | null> {
  return db
    .prepare("SELECT * FROM client_bookings WHERE booking_id = ?1 AND client_tg_id = ?2 AND status = 'active'")
    .bind(bookingId, clientTgId)
    .first<ClientBookingRow>();
}

export async function getActiveClientBookingById(db: D1Database, bookingId: string): Promise<ClientBookingRow | null> {
  return db
    .prepare("SELECT * FROM client_bookings WHERE booking_id = ?1 AND status = 'active'")
    .bind(bookingId)
    .first<ClientBookingRow>();
}

/** Перевірка власника або прав адміністратора перед будь-якою дією над `bookingId`. */
export async function getAuthorizedClientBooking(
  db: D1Database,
  bookingId: string,
  userId: number,
  env: Env,
): Promise<ClientBookingRow | null> {
  if (!bookingId || !Number.isSafeInteger(userId) || userId <= 0) return null;
  if (await isAdminAsync(db, userId, env)) return getActiveClientBookingById(db, bookingId);
  return getClientBookingForUser(db, bookingId, userId);
}

export interface AdminChannel {
  chat_id: number;
  thread_id: number | null;
}

/**
 * Закритий адмін-чат — лише `ADMIN_CHAT_ID` (+ `ADMIN_THREAD_ID`) з env.
 * Публічну гілку (`getBinding`) сюди не підставляємо ніколи: у неї не можна писати персональні дані.
 * `null` — адмін-чат не задано: адмінські повідомлення не надсилаються.
 */
export function getAdminChannel(env: Env): AdminChannel | null {
  const chatId = Number(String(env.ADMIN_CHAT_ID ?? "").trim());
  if (!Number.isSafeInteger(chatId) || chatId === 0) return null;
  const threadRaw = Number(String(env.ADMIN_THREAD_ID ?? "").trim());
  const threadId = Number.isSafeInteger(threadRaw) && threadRaw > 0 ? threadRaw : null;
  return { chat_id: chatId, thread_id: threadId };
}

export async function listClientBookings(db: D1Database, clientTgId: number): Promise<ClientBookingRow[]> {
  const { results } = await db
    .prepare("SELECT * FROM client_bookings WHERE client_tg_id = ?1 AND status = 'active' ORDER BY created_at DESC")
    .bind(clientTgId)
    .all<ClientBookingRow>();
  return results;
}

export async function listActiveClientBookingOwners(db: D1Database, bookingIds: string[]): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  if (!bookingIds.length) return map;
  // D1 обмежує кількість параметрів у одному SQL-запиті (~100), тому ділимо на пачки.
  for (let i = 0; i < bookingIds.length; i += 50) {
    const chunk = bookingIds.slice(i, i + 50);
    const placeholders = chunk.map((_, idx) => `?${idx + 1}`).join(", ");
    const { results } = await db
      .prepare(`SELECT booking_id, client_tg_id FROM client_bookings WHERE status = 'active' AND booking_id IN (${placeholders})`)
      .bind(...chunk)
      .all<{ booking_id: string; client_tg_id: number }>();
    for (const r of results) map.set(r.booking_id, r.client_tg_id);
  }
  return map;
}

export interface ClientSessionRow {
  user_id: number;
  message_id: number | null;
  step: string;
  data: string;
  updated_at: string;
}

export async function getClientSession(db: D1Database, userId: number): Promise<ClientSessionRow | null> {
  return db.prepare("SELECT * FROM client_sessions WHERE user_id = ?1").bind(userId).first<ClientSessionRow>();
}

export async function saveClientSession(
  db: D1Database,
  s: { user_id: number; message_id: number | null; step: string; data: unknown },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO client_sessions (user_id, message_id, step, data, updated_at)
       VALUES (?1, ?2, ?3, ?4, datetime('now'))
       ON CONFLICT (user_id) DO UPDATE SET
         message_id = excluded.message_id,
         step = excluded.step,
         data = excluded.data,
         updated_at = datetime('now')`,
    )
    .bind(s.user_id, s.message_id, s.step, JSON.stringify(s.data))
    .run();
}

export async function transitionClientSession(db: D1Database, userId: number, fromStep: string, toStep: string): Promise<boolean> {
  const res = await db
    .prepare("UPDATE client_sessions SET step = ?3, updated_at = datetime('now') WHERE user_id = ?1 AND step = ?2")
    .bind(userId, fromStep, toStep)
    .run();
  return (res.meta.changes ?? 0) === 1;
}

export async function clearClientSession(db: D1Database, userId: number): Promise<void> {
  await db.prepare("DELETE FROM client_sessions WHERE user_id = ?1").bind(userId).run();
}

/* ───────────── покрокові дії адміна (майстри адмін-панелі) ───────────── */

export async function getAdminDraft<T>(db: D1Database, userId: number): Promise<{ message_id: number | null; data: T } | null> {
  const row = await db.prepare("SELECT message_id, data FROM admin_drafts WHERE user_id = ?1").bind(userId).first<{ message_id: number | null; data: string }>();
  return row ? { message_id: row.message_id, data: JSON.parse(row.data) as T } : null;
}

export async function saveAdminDraft(db: D1Database, userId: number, messageId: number | null, data: unknown): Promise<void> {
  await db
    .prepare(
      `INSERT INTO admin_drafts (user_id, message_id, data, updated_at) VALUES (?1, ?2, ?3, datetime('now'))
       ON CONFLICT (user_id) DO UPDATE SET message_id = excluded.message_id, data = excluded.data, updated_at = datetime('now')`,
    )
    .bind(userId, messageId, JSON.stringify(data))
    .run();
}

export async function clearAdminDraft(db: D1Database, userId: number): Promise<void> {
  await db.prepare("DELETE FROM admin_drafts WHERE user_id = ?1").bind(userId).run();
}

/* ───────────── профіль клієнта (запам'ятовування імені та телефону) ───────────── */

export interface ClientProfile {
  name: string;
  phone: string;
}

export async function getClientProfile(db: D1Database, tgId: number): Promise<ClientProfile | null> {
  const row = await db
    .prepare("SELECT name, phone FROM client_profiles WHERE tg_id = ?1")
    .bind(tgId)
    .first<ClientProfile>();
  return row ? { name: row.name, phone: row.phone } : null;
}

export async function saveClientProfile(
  db: D1Database,
  tgId: number,
  patch: { name?: string; phone?: string },
): Promise<void> {
  const existing = await getClientProfile(db, tgId);
  const name = (patch.name ?? existing?.name ?? "").trim();
  const phone = (patch.phone ?? existing?.phone ?? "").trim();
  if (!name && !phone) return;
  await db
    .prepare(
      `INSERT INTO client_profiles (tg_id, name, phone, updated_at) VALUES (?1, ?2, ?3, datetime('now'))
       ON CONFLICT (tg_id) DO UPDATE SET name = excluded.name, phone = excluded.phone, updated_at = datetime('now')`,
    )
    .bind(tgId, name, phone)
    .run();
}

/* ───────────── вимкнені (зламані) ПК ───────────── */

export interface DisabledPc {
  pc: number;
  reason: string;
  updated_by: number | null;
  updated_at: string;
}

export async function listDisabledPcs(db: D1Database): Promise<DisabledPc[]> {
  try {
    const res = await db.prepare("SELECT pc, reason, updated_by, updated_at FROM disabled_pcs ORDER BY pc").all<DisabledPc>();
    return res.results;
  } catch {
    return [];
  }
}

export async function getDisabledPcSet(db: D1Database): Promise<Set<number>> {
  const rows = await listDisabledPcs(db);
  return new Set(rows.map((r) => r.pc));
}

export async function setPcDisabled(db: D1Database, pc: number, disabled: boolean, by: number, reason = ""): Promise<void> {
  if (disabled) {
    await db
      .prepare(
        `INSERT INTO disabled_pcs (pc, reason, updated_by, updated_at) VALUES (?1, ?2, ?3, datetime('now'))
         ON CONFLICT (pc) DO UPDATE SET reason = excluded.reason, updated_by = excluded.updated_by, updated_at = datetime('now')`,
      )
      .bind(pc, reason.trim(), by)
      .run();
  } else {
    await db.prepare("DELETE FROM disabled_pcs WHERE pc = ?1").bind(pc).run();
  }
}

/* ───────────── контакти та адреса клубу (D1 + фолбек на wrangler.toml) ───────────── */

const CLUB_CONTACT_KEY = "club_contact";

export type ClubContactField = "address" | "mapsUrl" | "phone" | "adminContact";

export interface ClubContactRaw {
  address?: string;
  mapsUrl?: string;
  phone?: string;
  adminContact?: string;
}

export async function getClubContactInfo(
  db: D1Database,
  env: Pick<Env, "CLUB_ADDRESS" | "CLUB_MAPS_URL" | "CLUB_PHONE" | "ADMIN_CONTACT">,
): Promise<ClubContactInfo> {
  const saved = (await kvGet<ClubContactRaw>(db, CLUB_CONTACT_KEY)) ?? {};
  return clubContactInfo({
    CLUB_ADDRESS: saved.address !== undefined ? saved.address : env.CLUB_ADDRESS,
    CLUB_MAPS_URL: saved.mapsUrl !== undefined ? saved.mapsUrl : env.CLUB_MAPS_URL,
    CLUB_PHONE: saved.phone !== undefined ? saved.phone : env.CLUB_PHONE,
    ADMIN_CONTACT: saved.adminContact !== undefined ? saved.adminContact : env.ADMIN_CONTACT,
  });
}

export async function saveClubContactField(db: D1Database, field: ClubContactField, value: string): Promise<void> {
  const saved = (await kvGet<ClubContactRaw>(db, CLUB_CONTACT_KEY)) ?? {};
  saved[field] = value.trim();
  await kvSet(db, CLUB_CONTACT_KEY, saved);
}

