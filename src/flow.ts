// Спільне для клієнтського режиму, адмін-панелі і Cron: залежності обробника, «хто натиснув», журнал дій (/log).
// Telegram тут — лише через Api (без Context), щоб ту саму логіку викликав і Cron.

import type { Api } from "grammy";
import { esc } from "./card";
import type { Env } from "./config";
import type { SheetCtx } from "./sheet";
import { recentAudit } from "./store";
import { formatHHMM, serialToDate, zonedNow } from "./time";

export interface Deps {
  env: Env;
  api: Api;
  db: D1Database;
  sheet: SheetCtx;
  /** Момент (мс), до якого треба встигнути (бюджет waitUntil). */
  deadline: number;
  now?: () => Date;
}

export interface Who {
  id: number;
  name: string;
}

export interface CallbackResult {
  /** Текст спливаючої підказки (answerCallbackQuery). */
  toast?: string;
  alert?: boolean;
}

function stampOf(d: Deps, date: Date): string {
  const z = zonedNow(d.env.TZ || "Europe/Warsaw", date);
  const { d: day, m } = serialToDate(z.serial);
  return `${String(day).padStart(2, "0")}.${String(m).padStart(2, "0")} ${formatHHMM(z.minutes)}`;
}

/* ───────────── журнал ───────────── */

const ACTION_LABELS: Record<string, string> = {
  bind: "🔗 прив'язав гілку",
  // Старе меню і картки (до адмін-панелі) — щоб давні записи журналу читались.
  card: "📝 картка з повідомлення",
  card_buttons: "📝 бронь кнопками готова",
  "menu:new": "➕ бронь кнопками",
  save: "✅ записав",
  update: "💾 змінив записану",
  edit: "✏️ змінив поле",
  cancel: "❌ відмінив чернетку",
  delete: "🗑 скасував бронь",
  delete_missing: "🗑 скасував (рядка вже не було)",
  missing: "⚠ броні немає в таблиці",
  changed_in_sheet: "ℹ️ бронь змінено в таблиці вручну",
  recreate: "➕ записати заново",
  close_missing: "✖️ закрив картку",
  save_error: "❗ помилка запису",
  verify_error: "❗ помилка перевірки",
  verify_mismatch: "❗ бот і таблиця розходяться",
  search: "🔎 пошук",
  "menu:today": "📅 сьогодні",
  "menu:tomorrow": "📅 завтра",
  "menu:free": "🟢 вільні зараз",
  // Адмін-панель.
  admin_book: "➕ записав бронь",
  admin_block: "🚫 заблокував ПК",
  admin_unblock: "🔓 зняв блок",
  admin_edit: "✏️ змінив бронь",
  admin_cancel: "🗑 скасував бронь",
  admin_pc_disable: "🔧 вимкнув ПК",
  admin_pc_enable: "✅ увімкнув ПК",
  admin_club_config: "⚙️ змінив контакти клубу",
  admin_add: "👥 додав адміна",
  admin_remove: "👥 прибрав адміна",
  admin_invite: "🔗 створив запрошення в адміни",
  admin_invite_declined: "👥 відхилив запит в адміни",
  came: "✅ відмітив «прийшов»",
  waiting: "⏳ відмітив «очікуємо» і нагадав",
  no_show: "❌ відмітив «не прийшов»",
  attendance_error: "❗ відмітка не записана",
  // Клієнти.
  client_book: "🎮 клієнт забронював",
  client_book_error: "❗ помилка запису клієнтської броні",
  client_verify_error: "❗ клієнтська бронь не підтвердилась",
  client_verify_mismatch: "❗ таблиця не згодна з клієнтською бронню",
  client_reschedule: "🕒 клієнт переніс",
  client_cancel: "🗑 клієнт скасував",
  client_confirm: "👍 клієнт підтвердив",
};

/** Останні дії (для /log адміна). */
export async function auditText(d: Deps, limit = 25): Promise<string> {
  const rows = await recentAudit(d.db, limit);
  if (!rows.length) return "📜 Журнал порожній.";
  const lines = rows.map((r) => {
    const when = stampOf(d, new Date(r.at.replace(" ", "T") + "Z"));
    const who = r.user_name ? esc(r.user_name) : "бот";
    let extra = "";
    if (r.action === "search" && r.details) extra = ` «${esc(JSON.parse(r.details) as string)}»`;
    if (r.card_id) extra += ` · <code>${r.card_id}</code>`;
    return `${when} · ${who} · ${ACTION_LABELS[r.action] ?? esc(r.action)}${extra}`;
  });
  return ["📜 <b>Останні дії</b>", ...lines.reverse()].join("\n");
}
