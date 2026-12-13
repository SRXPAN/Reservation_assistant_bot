// «Що надіслати зараз»: нагадування за 30 хв до початку і щоденне зведення в годину відкриття.
// Чиста функція без мережі: на вхід — броні, розклад, поточний момент і вже надіслані ключі.
//
// Наздоганяння після простою: нагадування шлемо, доки бронь не закінчилась (якщо вже почалась —
// «Уже почалось»); зведення — доки робочий день не закінчився (з позначкою «із запізненням»).

import { esc, pcsLabel } from "./card";
import { windowOf, type DaySchedule } from "./hours";
import { tr, type Lang } from "./i18n";
import { MIN_PER_DAY, formatHHMM } from "./time";
import type { Entry } from "./views";

/** За скільки хвилин до початку нагадувати. */
export const REMIND_BEFORE = 30;
/** Зведення, надіслане пізніше за стільки хвилин після відкриття, позначається «із запізненням». */
const SUMMARY_LATE_AFTER = 10;

export type Action =
  | { kind: "reminder"; key: string; entry: Entry; minutesLeft: number; started: boolean }
  | { kind: "summary"; key: string; day: number; at: number; late: boolean };

export interface PlanInput {
  entries: Entry[];
  schedule: DaySchedule[];
  /** «Цілодобові дні: розклад з» (C15), хвилини — коли слати зведення в цілодобовий день. */
  firstHour: number;
  /** Поточна абсолютна хвилина клубу. */
  now: number;
  /** Ключі вже надісланого. */
  sent: Set<string>;
}

/** Ключ нагадування: бронь бота — за ID і часом початку; ручна — за датою/часом/ПК/ім'ям. */
export function reminderKey(e: Entry): string {
  return e.id ? `r:${e.id}:${e.start}` : `r:m:${e.start}:${e.pcs[0]}-${e.pcs.at(-1)}:${e.name}`;
}

export const summaryKey = (day: number) => `s:${day}`;

/** Коли в цей день слати зведення (абс. хвилини) і коли закінчується робочий день; null — вихідний. */
export function summaryTime(schedule: DaySchedule[], firstHour: number, day: number): { at: number; until: number } | null {
  const w = windowOf(schedule, day);
  if (w.end <= w.start) return null;
  const allDay = w.start === day * MIN_PER_DAY && w.end === (day + 1) * MIN_PER_DAY;
  return { at: allDay ? day * MIN_PER_DAY + firstHour : w.start, until: w.end };
}

export function planNotifications(input: PlanInput): Action[] {
  const { entries, schedule, firstHour, now, sent } = input;
  const actions: Action[] = [];

  // Зведення: сьогоднішній день і вчорашній (якщо його нічне вікно ще триває).
  const today = Math.floor(now / MIN_PER_DAY);
  for (const day of [today - 1, today]) {
    const t = summaryTime(schedule, firstHour, day);
    if (!t || now < t.at || now >= t.until) continue;
    const key = summaryKey(day);
    if (sent.has(key)) continue;
    actions.push({ kind: "summary", key, day, at: t.at, late: now - t.at > SUMMARY_LATE_AFTER });
  }

  // Нагадування: настав момент «за 30 хв», а бронь ще не закінчилась.
  for (const e of entries) {
    if (e.start - REMIND_BEFORE > now || e.end <= now) continue;
    const key = reminderKey(e);
    if (sent.has(key)) continue;
    actions.push({ kind: "reminder", key, entry: e, minutesLeft: Math.max(0, e.start - now), started: e.start <= now });
  }
  return actions;
}

/** Текст нагадування: «⏰ Через 30 хв (19:00–02:00): ПК 12–17 (6 ПК) — Vova (tg)». */
export function reminderText(a: Extract<Action, { kind: "reminder" }>, pcList: number[]): string {
  const e = a.entry;
  const when = `${formatHHMM(e.start)}–${formatHHMM(e.end)}`;
  const who = `${esc(e.name || "без імені")}${e.contact ? ` (${esc(e.contact)})` : ""}`;
  const head = a.started ? `⏰ Уже почалось (${when})` : `⏰ Через ${a.minutesLeft} хв (${when})`;
  return `${head}: ${pcsLabel(e.pcs, pcList)} — ${who}${e.note ? `\n📝 ${esc(e.note)}` : ""}`;
}

/* ───────────── відмітка «прийшов / очікуємо / не прийшов» у примітці ───────────── */

export type AttendanceMark = boolean | "waiting";

const MARK_RX = /\s*(?:·\s*)?(?:✅ прийшов|⏳ очікуємо|❌ не прийшов) \([^)]*\)/gu;

/** Примітка з новою відміткою (попередня відмітка замінюється, решта тексту зберігається). */
export function withAttendance(note: string, mark: AttendanceMark, by: string, at: string): string {
  const clean = note.replace(MARK_RX, "").trim();
  const label = mark === "waiting" ? "⏳ очікуємо" : mark ? "✅ прийшов" : "❌ не прийшов";
  const text = `${label} (${by} ${at})`;
  return clean ? `${clean} · ${text}` : text;
}

/* ───────────── клієнтські нагадування за 30 хв ───────────── */

export const clientReminderKey = (e: Pick<Entry, "id" | "start">): string => `cr:${e.id}:${e.start}`;

export interface ClientReminderAction {
  kind: "client_reminder";
  key: string;
  entry: Entry;
  clientTgId: number;
  minutesLeft: number;
  started: boolean;
}

export interface ClientPlanInput {
  entries: Entry[];
  clientOwners: Map<string, number>;
  now: number;
  sent: Set<string>;
}

export function planClientReminders(input: ClientPlanInput): ClientReminderAction[] {
  const { entries, clientOwners, now, sent } = input;
  const actions: ClientReminderAction[] = [];
  for (const e of entries) {
    if (!e.id) continue;
    const clientTgId = clientOwners.get(e.id);
    if (clientTgId === undefined) continue;
    if (e.start - REMIND_BEFORE > now || e.end <= now) continue;
    const key = clientReminderKey(e);
    if (sent.has(key)) continue;
    actions.push({
      kind: "client_reminder",
      key,
      entry: e,
      clientTgId,
      minutesLeft: Math.max(0, e.start - now),
      started: e.start <= now,
    });
  }
  return actions;
}

/** Нагадування клієнту його мовою. */
export function clientReminderText(a: Pick<ClientReminderAction, "entry" | "minutesLeft" | "started">, pcList: number[], lang: Lang = "uk"): string {
  const e = a.entry;
  const t = tr(lang);
  const pcs = pcsLabel(e.pcs, pcList, lang);
  return a.started ? t.remStarted(pcs, formatHHMM(e.start), formatHHMM(e.end)) : t.remSoon(pcs, formatHHMM(e.start), a.minutesLeft);
}

const CLIENT_CONFIRM_RX = /\s*(?:·\s*)?клієнт підтвердив \([^)]*\)/gu;

/** Примітка з підтвердженням клієнта (попередня позначка підтвердження замінюється). */
export function withClientConfirm(note: string, at: string): string {
  const clean = note.replace(CLIENT_CONFIRM_RX, "").trim();
  const mark = `клієнт підтвердив (${at})`;
  return clean ? `${clean} · ${mark}` : mark;
}
