// Виконання плану нагадувань (Cron) і кнопки [✅ Прийшов] [❌ Не прийшов].

import { bookingFromRows, bookingInterval, complete, type SheetBooking } from "./bookings";
import { esc, pcsLabel } from "./card";
import { isAdminAsync } from "./admins";
import { deepLink, type Env } from "./config";
import type { Deps, Who } from "./flow";
import { storedLang, tr, type Lang } from "./i18n";
import { safeError } from "./log";
import {
  clientReminderText,
  planClientReminders,
  planNotifications,
  reminderText,
  withAttendance,
  withClientConfirm,
  type Action,
  type AttendanceMark,
} from "./notify";
import { loadSettings, readSnapshot, updateNotes } from "./sheet";
import { audit, getActiveClientBookingById, getAdminChannel, getAuthorizedClientBooking, listActiveClientBookingOwners } from "./store";
import { MIN_PER_DAY, formatHHMM, nowAbs, serialToDate, zonedNow } from "./time";
import { dayView, toEntries } from "./views";

/** Ключі, старші за це, нікому не потрібні (броні вже минули). */
const KEEP_DAYS = 14;

/** [✅ Прийшов] [⏳ Очікуємо] [❌ Не прийшов] + для броні з ID — «Відкрити бронь» в адмін-панелі (ЛС). */
function attendanceKeyboard(id: number, env: Env, bookingId: string | null) {
  const open = bookingId ? deepLink(env, `bk_${bookingId}`) : null;
  return {
    inline_keyboard: [
      [
        { text: "✅ Прийшов", callback_data: `a:y|${id}` },
        { text: "⏳ Очікуємо", callback_data: `a:w|${id}` },
        { text: "❌ Не прийшов", callback_data: `a:n|${id}` },
      ],
      ...(open ? [[{ text: "🔎 Відкрити бронь", url: open }]] : []),
    ],
  };
}

export type WaitingNotifyResult = "sent" | "no_client" | "failed";

/** Надіслати клієнту в ЛС нагадування «Ми чекаємо на вас у клубі!» з кнопками підтвердження/скасування. */
export async function sendClientWaitingReminder(
  d: Deps,
  bookingId: string,
  span: { pcs: number[]; start: number; end: number },
  pcList: number[],
): Promise<WaitingNotifyResult> {
  const owner = await getActiveClientBookingById(d.db, bookingId);
  if (!owner) return "no_client";
  const lang = await storedLang(d.db, owner.client_tg_id);
  const t = tr(lang);
  const endStr = span.end % MIN_PER_DAY === 0 ? "24:00" : formatHHMM(span.end);
  const text = t.remWaiting(pcsLabel(span.pcs, pcList, lang), formatHHMM(span.start), endStr);
  return await d.api
    .sendMessage(owner.client_tg_id, text, {
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      reply_markup: clientReminderKeyboard(bookingId, lang),
    })
    .then(() => "sent" as const)
    .catch((err) => {
      console.error("Нагадування «Очікуємо» не надіслано клієнту", bookingId, safeError(err));
      return "failed" as const;
    });
}

/** Застовпити ключ до відправки: true — ми перші (дублів не буде навіть при двох запусках Cron одночасно). */
async function claim(db: D1Database, a: Action, extra: { booking_id?: string | null; target?: string | null; text?: string | null }) {
  const res = await db
    .prepare("INSERT OR IGNORE INTO sent_reminders (key, kind, booking_id, target, text) VALUES (?1, ?2, ?3, ?4, ?5)")
    .bind(a.key, a.kind, extra.booking_id ?? null, extra.target ?? null, extra.text ?? null)
    .run();
  return (res.meta.changes ?? 0) === 1;
}

export interface RunResult {
  sent: number;
  failed: number;
  skipped?: string;
}

/**
 * Надіслати все, що належить на зараз. Викликається з Cron кожні 5 хв (і /run-check).
 * Адмінські повідомлення (зведення, «Прийшов / Не прийшов») — лише в закритий адмін-чат; якщо його
 * не задано, вони пропускаються. Особисті нагадування клієнтам у ЛС надсилаються завжди.
 */
export async function runReminders(d: Deps): Promise<RunResult> {
  const channel = getAdminChannel(d.env);
  const tz = d.env.TZ || "Europe/Warsaw";
  const now = nowAbs(tz, d.now ? d.now() : new Date());

  const snap = await readSnapshot(d.sheet);
  const entries = toEntries(snap.bookings, snap.settings.pcList);
  const { results } = await d.db
    .prepare("SELECT key FROM sent_reminders WHERE created_at > datetime('now', ?1)")
    .bind(`-${KEEP_DAYS} days`)
    .all<{ key: string }>();
  const sentSet = new Set(results.map((r) => r.key));
  const actions = channel
    ? planNotifications({
        entries,
        schedule: snap.settings.schedule,
        firstHour: snap.settings.firstHour,
        now,
        sent: sentSet,
      })
    : [];

  let sent = 0;
  let failed = 0;
  for (const a of actions) {
    let text: string;
    let extra: { booking_id?: string | null; target?: string | null; text?: string | null } = {};
    if (a.kind === "summary") {
      text = dayView(entries, snap.settings, a.day, "Сьогодні") + (a.late ? `\n\n<i>Зведення із запізненням (відкриття о ${formatHHMM(a.at)})</i>` : "");
    } else {
      text = reminderText(a, snap.settings.pcList);
      const e = a.entry;
      extra = {
        booking_id: e.id || null,
        target: e.id ? null : JSON.stringify({ date: e.date, start: e.start, lo: e.pcs[0], hi: e.pcs.at(-1), name: e.name }),
        text,
      };
    }
    if (!channel || !(await claim(d.db, a, extra))) continue;
    try {
      const row = await d.db.prepare("SELECT id FROM sent_reminders WHERE key = ?1").bind(a.key).first<{ id: number }>();
      const msg = await d.api.sendMessage(channel.chat_id, text, {
        parse_mode: "HTML",
        message_thread_id: channel.thread_id ?? undefined,
        link_preview_options: { is_disabled: true },
        reply_markup: a.kind === "reminder" ? attendanceKeyboard(row!.id, d.env, a.entry.id || null) : undefined,
      });
      await d.db.prepare("UPDATE sent_reminders SET chat_id = ?2, message_id = ?3 WHERE key = ?1").bind(a.key, channel.chat_id, msg.message_id).run();
      sent++;
    } catch (err) {
      // Не вдалося — звільняємо ключ, наступний запуск спробує ще раз.
      console.error("Нагадування не надіслано", a.kind, a.kind === "reminder" ? a.entry.id || "manual" : a.day, safeError(err));
      await d.db.prepare("DELETE FROM sent_reminders WHERE key = ?1").bind(a.key).run();
      failed++;
    }
  }

  // Особисті нагадування клієнтам у ЛС за 30 хв до початку.
  const botIds = [...new Set(entries.map((e) => e.id).filter(Boolean))];
  const clientOwners = await listActiveClientBookingOwners(d.db, botIds);
  const clientActions = planClientReminders({ entries, clientOwners, now, sent: sentSet });
  for (const ca of clientActions) {
    const lang = await storedLang(d.db, ca.clientTgId);
    const text = clientReminderText(ca, snap.settings.pcList, lang);
    const res = await d.db
      .prepare("INSERT OR IGNORE INTO sent_reminders (key, kind, booking_id, text) VALUES (?1, 'reminder', ?2, ?3)")
      .bind(ca.key, ca.entry.id, text)
      .run();
    if ((res.meta.changes ?? 0) !== 1) continue;
    try {
      const msg = await d.api.sendMessage(ca.clientTgId, text, {
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        reply_markup: clientReminderKeyboard(ca.entry.id, lang),
      });
      await d.db.prepare("UPDATE sent_reminders SET chat_id = ?2, message_id = ?3 WHERE key = ?1").bind(ca.key, ca.clientTgId, msg.message_id).run();
      sent++;
    } catch (err) {
      console.error("Клієнтське нагадування не надіслано", ca.entry.id, safeError(err));
      if (!String(err).includes("403")) {
        await d.db.prepare("DELETE FROM sent_reminders WHERE key = ?1").bind(ca.key).run();
      }
      failed++;
    }
  }

  await d.db.prepare("DELETE FROM sent_reminders WHERE created_at < datetime('now', ?1)").bind(`-${KEEP_DAYS} days`).run();
  await d.db.prepare("DELETE FROM client_sessions WHERE updated_at < datetime('now', '-2 days')").run();
  await d.db.prepare("DELETE FROM admin_invites WHERE expires_at < datetime('now', '-1 day')").run();
  return channel ? { sent, failed } : { sent, failed, skipped: "адмін-чат не задано (ADMIN_CHAT_ID) — лише нагадування клієнтам у ЛС" };
}

export const clientReminderKeyboard = (bookingId: string, lang: Lang = "uk") => ({
  inline_keyboard: [
    [
      { text: tr(lang).onTime, callback_data: `c:rem:ok:${bookingId}` },
      { text: tr(lang).cancelBooking, callback_data: `c:rem:can:${bookingId}` },
    ],
  ],
});

interface ReminderRow {
  id: number;
  booking_id: string | null;
  target: string | null;
  text: string | null;
  chat_id: number | null;
  message_id: number | null;
}

export type AttendanceStatus = "came" | "waiting" | "no_show";

/** [✅ Прийшов] / [⏳ Очікуємо] / [❌ Не прийшов]: дописати відмітку в примітку броні і в повідомлення. */
export async function onAttendance(
  d: Deps,
  q: { status: AttendanceStatus; reminderId: number; chat_id: number; message_id: number },
  who: Who,
  answer: (r: { toast?: string; alert?: boolean }) => Promise<void>,
): Promise<void> {
  if (!(await isAdminAsync(d.db, who.id, d.env))) return answer({ toast: "Немає доступу." });
  const r = await d.db.prepare("SELECT * FROM sent_reminders WHERE id = ?1").bind(q.reminderId).first<ReminderRow>();
  if (!r || r.chat_id !== q.chat_id || r.message_id !== q.message_id) return answer({ toast: "Нагадування застаріло" });
  await answer({ toast: q.status === "waiting" ? "Надсилаю клієнту…" : "Записую в таблицю…" });

  const z = zonedNow(d.env.TZ || "Europe/Warsaw", d.now ? d.now() : new Date());
  const { d: day, m } = serialToDate(z.serial);
  const at = `${formatHHMM(z.minutes)}`;
  const stamp = `${String(day).padStart(2, "0")}.${String(m).padStart(2, "0")} ${at}`;
  const target = r.target ? (JSON.parse(r.target) as { date: number; start: number; lo: number; hi: number; name: string }) : null;
  const markArg: AttendanceMark = q.status === "waiting" ? "waiting" : q.status === "came";

  let matched: SheetBooking[] = [];
  let rows: number[] = [];
  let error: string | null = null;
  try {
    rows = await updateNotes(
      d.sheet,
      (bookings) => {
        matched = bookings.filter((b) => {
          if (r.booking_id) return b.botId === r.booking_id;
          const c = complete(b);
          return !!c && !!target && c.start === target.start && c.lo === target.lo && c.hi === target.hi && c.name === target.name;
        });
        return matched;
      },
      (note) => withAttendance(note, markArg, who.name, at),
    );
    if (!rows.length) error = "Броні в таблиці вже немає — відмітку не записано";
  } catch (err) {
    error = `Не вдалося записати відмітку: ${err instanceof Error ? err.message : String(err)}`;
  }

  let waitNotify: WaitingNotifyResult | null = null;
  if (!error) {
    await d.db
      .prepare("UPDATE sent_reminders SET attendance = ?2, marked_by = ?3, marked_at = ?4 WHERE id = ?1")
      .bind(r.id, q.status === "waiting" ? null : q.status, who.name, stamp)
      .run();
    if (q.status === "waiting" && r.booking_id) {
      const s = await loadSettings(d.sheet);
      const parsed = bookingFromRows(matched, s.pcList);
      const iv = parsed ? bookingInterval(parsed.date, parsed.from, parsed.to) : null;
      waitNotify = parsed && iv ? await sendClientWaitingReminder(d, r.booking_id, { pcs: parsed.pcs, start: iv.start, end: iv.end }, s.pcList) : "no_client";
    }
  }
  const waitSuffix =
    waitNotify === "sent"
      ? " · клієнту надіслано нагадування"
      : waitNotify === "failed"
        ? " · не вдалося написати клієнту"
        : q.status === "waiting"
          ? " · клієнт не через бот"
          : "";
  const label = q.status === "came" ? "✅ Прийшов" : q.status === "no_show" ? "❌ Не прийшов" : "⏳ Очікуємо";
  const status = error ? `❗ ${esc(error)}` : `${label} — відмітив ${esc(who.name)}, ${stamp}${waitSuffix}`;
  await d.api
    .editMessageText(q.chat_id, q.message_id, `${r.text ?? ""}\n\n${status}`, {
      parse_mode: "HTML",
      reply_markup: attendanceKeyboard(r.id, d.env, r.booking_id), // можна передумати і натиснути іншу кнопку
      link_preview_options: { is_disabled: true },
    })
    .catch((err) => {
      if (!String(err).includes("message is not modified")) throw err;
    });
  await audit(d.db, {
    user_id: who.id,
    user_name: who.name,
    action: error ? "attendance_error" : q.status,
    card_id: r.booking_id,
    details: error ?? { rows, ...(waitNotify ? { waitNotify } : {}) },
  });
}

/** Кнопка клієнта [👍 Буду вчасно] у ЛС: дописати в колонку H «клієнт підтвердив (HH:MM)». */
export async function onClientReminderConfirm(
  d: Deps,
  bookingId: string,
  q: { chat_id: number; message_id: number },
  who: Who,
  answer: (r: { toast?: string; alert?: boolean }) => Promise<void>,
  lang: Lang = "uk",
): Promise<void> {
  const t = tr(lang);
  const owner = await getAuthorizedClientBooking(d.db, bookingId, who.id, d.env);
  if (!owner) {
    await answer({ toast: t.unavailable });
    return;
  }
  await answer({ toast: t.confirming });

  const z = zonedNow(d.env.TZ || "Europe/Warsaw", d.now ? d.now() : new Date());
  const at = formatHHMM(z.minutes);

  let rows: number[] = [];
  let error: string | null = null;
  try {
    rows = await updateNotes(
      d.sheet,
      (bookings) => bookings.filter((b) => b.botId === bookingId),
      (note) => withClientConfirm(note, at),
    );
    if (!rows.length) error = t.remGone;
  } catch (err) {
    console.error("Підтвердження клієнта", bookingId, safeError(err));
    error = t.remFailed;
  }

  const savedRow = await d.db
    .prepare("SELECT text FROM sent_reminders WHERE chat_id = ?1 AND message_id = ?2")
    .bind(q.chat_id, q.message_id)
    .first<{ text: string | null }>();
  const baseText = savedRow?.text ?? t.remDefault;

  const statusLine = error ? `❗ ${esc(error)}` : t.remConfirmed(at);
  const markup = error ? { inline_keyboard: [] } : { inline_keyboard: [[{ text: t.cancelBooking, callback_data: `c:rem:can:${bookingId}` }]] };

  await d.api
    .editMessageText(q.chat_id, q.message_id, `${baseText}\n\n${statusLine}`, {
      parse_mode: "HTML",
      reply_markup: markup,
      link_preview_options: { is_disabled: true },
    })
    .catch((err) => {
      if (!String(err).includes("message is not modified")) throw err;
    });

  await audit(d.db, {
    user_id: who.id,
    user_name: who.name,
    action: error ? "attendance_error" : "client_confirm",
    card_id: bookingId,
    details: error ?? { rows, at },
  });
}
