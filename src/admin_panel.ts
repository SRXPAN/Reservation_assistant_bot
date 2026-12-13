// Адмін-панель в особистих повідомленнях з ботом: усе кнопками, простою мовою, без команд.
// Головне меню → списки броней на день → картка броні (змінити / скасувати / прийшов),
// пошук, «➕ Нова бронь» і «🚫 Заблокувати ПК/час» (кроки як у клієнта), «👥 Адміни», «✅ Перевірка налаштувань».
// Права перевіряє bot.ts (isAdminAsync) до виклику; розділи лише для власника перевіряються тут.

import {
  addAdmin,
  claimInvite,
  createInvite,
  decideInvite,
  getInvite,
  inviteProblem,
  isAdminAsync,
  isOwnerId,
  listAdmins,
  removeAdmin,
  type Actor,
} from "./admins";
import {
  allocateContiguousPCs,
  availableZones,
  bookingInterval,
  findAvailableDurations,
  findAvailableStartTimes,
  findConflicts,
  intervalToBookingTime,
  newBookingId,
  rowFingerprint,
  zonePCs,
  type Conflict,
  type NewBooking,
  type SheetBooking,
} from "./bookings";
import {
  clientConfirmDetails,
  clientCountKeyboard,
  clientDateKeyboard,
  clientDurationKeyboard,
  clientPickPcsKeyboard,
  clientTimeKeyboard,
  clientZoneKeyboard,
  dateLabel,
  durationLabel,
  esc,
  pcsLabel,
  shortDayDate,
  type Button,
  type Keyboard,
} from "./card";
import { verifyWrittenBooking } from "./client_flow";
import { botIdOf, clubContactInfo, deepLink, sheetUrl } from "./config";
import { LockBusyError } from "./db";
import type { CallbackResult, Deps } from "./flow";
import { windowOf } from "./hours";
import { storedLang, tr, type Lang } from "./i18n";
import { safeError } from "./log";
import { withAttendance, type AttendanceMark } from "./notify";
import { sendClientWaitingReminder, type AttendanceStatus } from "./reminders";
import {
  BookingConflictError,
  BookingMissingError,
  BookingOutOfHoursError,
  BookingOverlapError,
  SheetFullError,
  adoptManualRow,
  changeBooking,
  clearBooking,
  loadSettings,
  placeClientBooking,
  readSnapshot,
  updateNotes,
  type Settings,
} from "./sheet";
import {
  audit,
  clearAdminDraft,
  createPrompt,
  getActiveClientBookingById,
  getAdminChannel,
  getAdminDraft,
  getBinding,
  getClubContactInfo,
  getDisabledPcSet,
  kvGet,
  kvSet,
  listActiveClientBookingOwners,
  markClientBookingCancelled,
  saveAdminDraft,
  saveClubContactField,
  setPcDisabled,
  takePrompt,
  type ClubContactField,
} from "./store";
import { MIN_PER_DAY, dateToSerial, formatHHMM, nowAbs, serialToDate, weekdayIndex, zonedNow } from "./time";
import { businessDay, countLabel, statusMark, toEntries, type Entry } from "./views";

type Answer = (r: CallbackResult) => Promise<void>;

export interface PanelUser {
  id: number;
  name: string;
  username?: string;
}

/** Контекст одного натискання в адмін-панелі. */
interface Ctx {
  d: Deps;
  user: PanelUser;
  chatId: number;
  /** Повідомлення, яке редагуємо; null — надіслати нове. */
  msgId: number | null;
  answer: Answer;
}

/** Назва (колонка F) і примітка (H) рядка-блокування в таблиці. */
export const BLOCK_NAME = "🚫 Блок";
const blockNote = (who: string) => `Блок (${who})`;
const adminNote = (who: string) => `адмін (${who})`;

const now = (d: Deps) => (d.now ? d.now() : new Date());
const tz = (d: Deps) => d.env.TZ || "Europe/Warsaw";
const nowMin = (d: Deps) => nowAbs(tz(d), now(d));
const notModified = (err: unknown) => String(err).includes("message is not modified");
const actor = (u: PanelUser): Actor => ({ id: u.id, name: u.name });

const btn = (text: string, data: string): Button => ({ text, callback_data: data });
const HOME = btn("🏠 Головне меню", "ap:home");
const kb = (...rows: Button[][]): Keyboard => ({ inline_keyboard: rows.filter((r) => r.length) });

/** Показати екран: відредагувати поточне повідомлення або надіслати нове. Повертає його ID. */
async function show(c: Pick<Ctx, "d" | "chatId" | "msgId">, text: string, markup: Keyboard): Promise<number> {
  const opts = { parse_mode: "HTML" as const, reply_markup: markup, link_preview_options: { is_disabled: true } };
  if (c.msgId) {
    try {
      await c.d.api.editMessageText(c.chatId, c.msgId, text, opts);
    } catch (err) {
      if (!notModified(err)) throw err;
    }
    return c.msgId;
  }
  return (await c.d.api.sendMessage(c.chatId, text, opts)).message_id;
}

/** Попросити ввести текст у відповідь на повідомлення бота (ForceReply). */
async function askText(c: Ctx, text: string, placeholder: string, field: string, ref: string | null) {
  const sent = await c.d.api.sendMessage(c.chatId, text, {
    parse_mode: "HTML",
    reply_markup: { force_reply: true, input_field_placeholder: placeholder },
  });
  await createPrompt(c.d.db, { chat_id: c.chatId, message_id: sent.message_id, card_id: ref, field, user_id: c.user.id });
}

const MONTHS = ["Січень", "Лютий", "Березень", "Квітень", "Травень", "Червень", "Липень", "Серпень", "Вересень", "Жовтень", "Листопад", "Грудень"];
const endLabel = (end: number) => (end % MIN_PER_DAY === 0 ? "24:00" : formatHHMM(end));
const zoneOf = (pcs: number[], s: Settings) => [...new Set(pcs.map((pc) => (s.zones[pc] ?? "").trim()).filter(Boolean))].join(" + ");

/* ───────────── головне меню ───────────── */

export function adminHomeText(): string {
  return [
    "🛠 <b>Адмін-панель</b>",
    "Тут можна переглянути броні на будь-який день, знайти, створити, змінити чи скасувати бронь і закрити ПК на час робіт.",
    "Усі броні також видно в таблиці.",
  ].join("\n");
}

export function adminHomeKeyboard(owner: boolean, sheetId: string): Keyboard {
  return kb(
    [btn("📅 Сьогодні", "ap:today"), btn("📅 Завтра", "ap:tomorrow"), btn("📆 Інша дата", "ap:cal")],
    [btn("🔎 Знайти бронь", "ap:find"), btn("➕ Нова бронь", "ap:new")],
    [btn("🚫 Заблокувати ПК/час", "ap:blk"), btn("🔧 Статус ПК", "ap:pcs")],
    [btn("⚙️ Контакти клубу", "ap:cfg"), { text: "📄 Таблиця", url: sheetUrl(sheetId) }, btn("ℹ️ Як це працює", "ap:help")],
    owner ? [btn("👥 Адміни", "ap:adm"), btn("✅ Перевірка налаштувань", "ap:health")] : [],
  );
}

async function showHome(c: Ctx) {
  await clearAdminDraft(c.d.db, c.user.id);
  await show(c, adminHomeText(), adminHomeKeyboard(isOwnerId(c.user.id, c.d.env), c.d.env.SHEET_ID));
}

/** /admin, кнопка «Відкрити адмін-панель» (t.me/<бот>?start=admin): нове повідомлення з меню. */
export async function sendAdminHome(d: Deps, user: PanelUser) {
  await show({ d, chatId: user.id, msgId: null }, adminHomeText(), adminHomeKeyboard(isOwnerId(user.id, d.env), d.env.SHEET_ID));
}

export const HELP_TEXT = [
  "ℹ️ <b>Як це працює</b>",
  "• Клієнти бронюють і переносять час самі в особистих повідомленнях з ботом.",
  "• «📅 Сьогодні / Завтра / Інша дата» та «🔎 Знайти бронь» — перегляд, зміна, скасування, «Прийшов / Очікуємо / Не прийшов».",
  "• Кнопка «⏳ Очікуємо» в картці або нагадуванні надсилає клієнту нагадування з кнопкою підтвердження.",
  "• «➕ Нова бронь» і «🚫 Заблокувати ПК/час» — ручне створення броні чи тимчасове закриття ПК.",
  "• «🔧 Статус ПК» — вимкнути зламаний ПК; «⚙️ Контакти клубу» (/settings) — змінити адресу, карту, телефон і контакт адміна.",
  "• Власник додає й видаляє адміністраторів прямо в «👥 Адміни» без змін у коді.",
  "• Таблицю можна правити й вручну — бот завжди читає її свіжою.",
].join("\n");

/* ───────────── календар ───────────── */

function calendarKeyboard(y: number, m: number, today: number, dayData: (serial: number) => string, navData: (y: number, m: number) => string, back: Button[]): Keyboard {
  const first = dateToSerial(y, m, 1);
  const next = m === 12 ? dateToSerial(y + 1, 1, 1) : dateToSerial(y, m + 1, 1);
  const [py, pm] = m === 1 ? [y - 1, 12] : [y, m - 1];
  const [ny, nm] = m === 12 ? [y + 1, 1] : [y, m + 1];
  const rows: Button[][] = [
    [btn("◀️", navData(py, pm)), btn(`${MONTHS[m - 1]} ${y}`, "ap:noop"), btn("▶️", navData(ny, nm))],
    ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Нд"].map((w) => btn(w, "ap:noop")),
  ];
  let week: Button[] = Array.from({ length: weekdayIndex(first) }, () => btn(" ", "ap:noop"));
  for (let day = first; day < next; day++) {
    const { d } = serialToDate(day);
    week.push(btn(day === today ? `•${d}•` : String(d), dayData(day)));
    if (week.length === 7) {
      rows.push(week);
      week = [];
    }
  }
  if (week.length) rows.push([...week, ...Array.from({ length: 7 - week.length }, () => btn(" ", "ap:noop"))]);
  rows.push(back);
  return { inline_keyboard: rows };
}

function parseYm(parts: string[], d: Deps): [number, number] {
  const y = Number(parts[0]);
  const m = Number(parts[1]);
  if (Number.isInteger(y) && Number.isInteger(m) && m >= 1 && m <= 12 && y > 2000 && y < 2100) return [y, m];
  const { y: cy, m: cm } = serialToDate(zonedNow(tz(d), now(d)).serial);
  return [cy, cm];
}

/* ───────────── список броней на день ───────────── */

type EntryKind = "client" | "admin" | "block" | "manual";

function kindOf(e: Entry, clientIds: Set<string>): EntryKind {
  if (e.name === BLOCK_NAME) return "block";
  if (e.id && clientIds.has(e.id)) return "client";
  // Не \b: у JS-регулярках він не працює з кирилицею.
  if (e.note.toLowerCase().startsWith("адмін")) return "admin";
  return "manual";
}
const KIND_ICON: Record<EntryKind, string> = { client: "🎮", admin: "🛠", block: "🚫", manual: "📝" };
const KIND_TEXT: Record<EntryKind, string> = {
  client: "клієнтом через бот",
  admin: "адміністратором",
  block: "адміністратором (блокування ПК)",
  manual: "вручну в таблиці",
};

const attendanceOf = (note: string): string | null => /(✅ прийшов|⏳ очікуємо|❌ не прийшов) \([^)]*\)/u.exec(note)?.[0] ?? null;

/** Дані кнопки, що відкриває бронь: за ID, а ручний рядок — за номером і відбитком. */
function openData(e: Entry, raw: SheetBooking[]): string {
  if (e.id) return `ap:b:${e.id}`;
  const row = raw.find((b) => b.row === e.rows[0]);
  return `ap:m:${e.rows[0]}:${row ? rowFingerprint(row) : "0"}`;
}

function entryButtonText(e: Entry, kind: EntryKind, s: Settings): string {
  const pcs = pcsLabel(e.pcs, s.pcList).replace(/ \(\d+ ПК\)$/, "");
  const who = kind === "block" ? "блок" : e.name || "без імені";
  const mark = attendanceOf(e.note)?.startsWith("✅") ? " ✅" : attendanceOf(e.note) ? " ❌" : "";
  return `${KIND_ICON[kind]} ${formatHHMM(e.start)}–${endLabel(e.end)} · ${pcs} · ${who}${mark}${statusMark(e.statuses) ? " ⚠" : ""}`.slice(0, 64);
}

async function showDay(c: Ctx, day: number, banner?: string) {
  const snap = await readSnapshot(c.d.sheet);
  const s = snap.settings;
  const list = toEntries(snap.bookings, s.pcList).filter((e) => businessDay(s.schedule, e.start) === day);
  const clientIds = new Set((await listActiveClientBookingOwners(c.d.db, list.map((e) => e.id).filter(Boolean))).keys());
  const w = windowOf(s.schedule, day);
  const hours = w.end <= w.start ? "вихідний" : `${formatHHMM(w.start)}–${endLabel(w.end)}`;
  const lines = [
    ...(banner ? [banner, ""] : []),
    `📅 <b>${shortDayDate(day)}</b> (${hours}) — ${countLabel(list.length)}`,
    list.length ? "Натисніть бронь, щоб відкрити її: змінити, скасувати чи відмітити прихід." : "Бронювань немає.",
  ];
  if (list.length) lines.push("🎮 клієнт · 🛠 адмін · 📝 вручну в таблиці · 🚫 блок");
  const MAX = 40;
  const rows = list.slice(0, MAX).map((e) => [btn(entryButtonText(e, kindOf(e, clientIds), s), openData(e, snap.bookings))]);
  if (list.length > MAX) lines.push(`… і ще ${list.length - MAX} — дивіться таблицю.`);
  await show(
    c,
    lines.join("\n"),
    kb(
      ...rows,
      [btn(`◀️ ${shortDayDate(day - 1)}`, `ap:day:${day - 1}`), btn(`${shortDayDate(day + 1)} ▶️`, `ap:day:${day + 1}`)],
      [btn("📆 Інша дата", "ap:cal"), HOME],
    ),
  );
}

/* ───────────── картка броні ───────────── */

interface CardData {
  id: string;
  date: number;
  start: number;
  end: number;
  pcs: number[];
  name: string;
  contact: string;
  note: string;
  statuses: string[];
}

const fromNew = (id: string, b: NewBooking, statuses: string[] = []): CardData => ({ id, ...bookingInterval(b.date, b.from, b.to), date: b.date, pcs: b.pcs, name: b.name, contact: b.contact, note: b.note, statuses });

async function kindOfCard(d: Deps, e: CardData): Promise<EntryKind> {
  const client = await getActiveClientBookingById(d.db, e.id);
  return kindOf({ ...e, rows: [] }, new Set(client ? [e.id] : []));
}

function cardText(e: CardData, kind: EntryKind, s: Settings, banner?: string): string {
  const over = Math.floor((e.end - 1) / MIN_PER_DAY) > e.date;
  const lines = [
    ...(banner ? [banner, ""] : []),
    kind === "block" ? "🚫 <b>Блокування ПК</b>" : "📌 <b>Бронь</b>",
    `📅 ${dateLabel(e.date)}`,
    `🕒 ${formatHHMM(e.start)} – ${endLabel(e.end)}${over ? ` (до ${shortDayDate(e.date + 1).slice(0, 2).toLowerCase()})` : ""} · ${durationLabel(e.end - e.start)}`,
    `💻 ${pcsLabel(e.pcs, s.pcList)}${zoneOf(e.pcs, s) ? ` · ${esc(zoneOf(e.pcs, s))}` : ""}`,
  ];
  if (kind !== "block") {
    lines.push(`👤 ${esc(e.name || "без імені")}`, `📞 ${e.contact ? esc(e.contact) : "—"}`);
  }
  if (e.note) lines.push(`📝 ${esc(e.note)}`);
  lines.push(`🧾 Створено: ${KIND_TEXT[kind]}`);
  if (e.statuses.length) lines.push(`📊 Таблиця: ${esc(e.statuses.join(" | "))}`);
  if (kind !== "block") lines.push(`🚶 Прихід: ${esc(attendanceOf(e.note) ?? "ще не відмічено")}`);
  return lines.join("\n");
}

function cardKeyboard(e: CardData, kind: EntryKind, s: Settings): Keyboard {
  const day = businessDay(s.schedule, e.start);
  if (kind === "block") {
    return kb([btn("✏️ Змінити", `ap:e:${e.id}`), btn("🗑 Зняти блок", `ap:c:${e.id}`)], [btn("⬅️ До списку дня", `ap:day:${day}`), HOME]);
  }
  return kb(
    [btn("✏️ Змінити", `ap:e:${e.id}`), btn("🗑 Скасувати бронь", `ap:c:${e.id}`)],
    [btn("✅ Прийшов", `ap:y:${e.id}`), btn("⏳ Очікуємо", `ap:w:${e.id}`), btn("❌ Не прийшов", `ap:n:${e.id}`)],
    [btn("⬅️ До списку дня", `ap:day:${day}`), HOME],
  );
}

async function renderCard(c: Ctx, e: CardData, s: Settings, banner?: string) {
  const kind = await kindOfCard(c.d, e);
  await show(c, cardText(e, kind, s, banner), cardKeyboard(e, kind, s));
}

const GONE_TEXT = "❗ Цієї броні вже немає в таблиці — її скасували або видалили вручну.";

/** Відкрити картку за ID (свіже читання таблиці). */
async function showCard(c: Ctx, id: string, banner?: string) {
  const snap = await readSnapshot(c.d.sheet);
  const e = toEntries(snap.bookings, snap.settings.pcList).find((x) => x.id === id);
  if (!e) {
    await show(c, GONE_TEXT, kb([btn("📅 Сьогодні", "ap:today"), HOME]));
    return;
  }
  await renderCard(c, e, snap.settings, banner);
}

/** Повідомлення в ЛС бота з карткою броні (кнопка «🔎 Відкрити бронь» з адмін-чату). */
export async function sendBookingCard(d: Deps, user: PanelUser, id: string) {
  await showCard({ d, user, chatId: user.id, msgId: null, answer: async () => {} }, id);
}

export async function sendDayList(d: Deps, user: PanelUser, day: number) {
  await showDay({ d, user, chatId: user.id, msgId: null, answer: async () => {} }, day);
}

/** Зрозумілий текст помилки зміни броні (без технічних подробиць). */
function changeProblem(err: unknown): string | null {
  if (err instanceof BookingOverlapError) {
    const lines = err.conflicts.slice(0, 5).map((x: Conflict) => {
      const b = x.booking;
      return `• ПК ${x.pcs.join(", ")}: ${esc(b.name || "без імені")} ${formatHHMM(b.start)}–${endLabel(b.end)}`;
    });
    return ["⚠️ <b>Не збережено: на цей час ці ПК уже зайняті.</b>", ...lines, "Оберіть інший час або інші ПК."].join("\n");
  }
  if (err instanceof BookingOutOfHoursError) return "⚠️ <b>Не збережено:</b> цей час виходить за години роботи клубу.";
  if (err instanceof BookingMissingError) return GONE_TEXT;
  if (err instanceof LockBusyError) return "⏳ Таблицю саме змінює хтось інший — спробуйте ще раз за кілька секунд.";
  if (err instanceof SheetFullError) return "⚠️ У таблиці закінчились вільні рядки — зверніться до розробника.";
  return null;
}

/** Повідомити клієнта (якщо бронь його) про зміну чи скасування адміністратором — його мовою. */
async function tellClient(
  d: Deps,
  id: string,
  text: (lang: Lang) => string,
  extraButtons: (lang: Lang) => Button[][] = () => [],
): Promise<boolean> {
  const owner = await getActiveClientBookingById(d.db, id);
  if (!owner) return false;
  const lang = await storedLang(d.db, owner.client_tg_id);
  return await d.api
    .sendMessage(owner.client_tg_id, text(lang), {
      parse_mode: "HTML",
      reply_markup: kb([btn(tr(lang).myBookings, "c:my")], ...extraButtons(lang)),
      link_preview_options: { is_disabled: true },
    })
    .then(() => true)
    .catch((err) => {
      console.error("Повідомлення клієнту від адміна", id, safeError(err));
      return false;
    });
}

function formatAdminDiff(field: string, before: NewBooking, after: NewBooking, s: Settings, lang: Lang): string {
  const t = tr(lang);
  if (field === "pcs") return t.adminChangedDetail("pcs", pcsLabel(before.pcs, s.pcList, lang), pcsLabel(after.pcs, s.pcList, lang));
  if (field === "date") return t.adminChangedDetail("date", dateLabel(before.date, lang), dateLabel(after.date, lang));
  if (field === "time") {
    const iv0 = bookingInterval(before.date, before.from, before.to);
    const iv1 = bookingInterval(after.date, after.from, after.to);
    return t.adminChangedDetail("time", `${formatHHMM(iv0.start)}–${endLabel(iv0.end)}`, `${formatHHMM(iv1.start)}–${endLabel(iv1.end)}`);
  }
  if (field === "name") return t.adminChangedDetail("name", esc(before.name), esc(after.name));
  if (field === "contact") return t.adminChangedDetail("contact", esc(before.contact || "—"), esc(after.contact || "—"));
  return "";
}

const clientView = (e: CardData, s: Settings, lang: Lang) =>
  clientConfirmDetails(
    { startAbs: e.start, durationMin: e.end - e.start, zone: zoneOf(e.pcs, s) || "—", pcs: e.pcs, name: e.name, contact: e.contact || "—" },
    s.pcList,
    lang,
  );

/** Застосувати зміну до броні й показати результат у картці. */
async function applyChange(c: Ctx, id: string, field: string, change: (cur: NewBooking) => NewBooking) {
  const s = await loadSettings(c.d.sheet);
  try {
    const { before, after } = await changeBooking(c.d.sheet, id, s, change);
    const card = fromNew(id, after);
    await audit(c.d.db, { user_id: c.user.id, user_name: c.user.name, action: "admin_edit", card_id: id, details: { field, before, after } });
    const told = await tellClient(c.d, id, (lang) => {
      const diff = formatAdminDiff(field, before, after, s, lang);
      return `${tr(lang).changedByAdmin}${diff ? `\n${diff}` : ""}\n\n${clientView(card, s, lang)}`;
    });
    await renderCard(c, card, s, `✅ Збережено.${told ? " Клієнту надіслано повідомлення." : ""}`);
  } catch (err) {
    const problem = changeProblem(err);
    if (!problem) throw err;
    if (err instanceof BookingMissingError) return void (await show(c, problem, kb([HOME])));
    await show(c, problem, kb([btn("✏️ Змінити інакше", `ap:e:${id}`)], [btn("⬅️ До броні", `ap:b:${id}`), HOME]));
  }
}

/* ───────────── зміна броні ───────────── */

async function loadEntry(c: Ctx, id: string): Promise<{ e: Entry; snap: Awaited<ReturnType<typeof readSnapshot>> } | null> {
  const snap = await readSnapshot(c.d.sheet);
  const e = toEntries(snap.bookings, snap.settings.pcList).find((x) => x.id === id);
  if (!e) {
    await show(c, GONE_TEXT, kb([HOME]));
    return null;
  }
  return { e, snap };
}

async function showEditMenu(c: Ctx, id: string) {
  const got = await loadEntry(c, id);
  if (!got) return;
  const { e, snap } = got;
  const kind = await kindOfCard(c.d, e);
  const text = [
    "✏️ <b>Що змінити?</b>",
    "Оберіть, що саме. Бот перевірить, щоб нова дата, час чи ПК не накладались на інші броні.",
    "",
    cardText(e, kind, snap.settings).split("\n").slice(1, 4).join("\n"),
  ].join("\n");
  await show(
    c,
    text,
    kb(
      [btn("📅 Дата", `ap:ed:${id}`), btn("🕒 Час", `ap:et:${id}`), btn("💻 ПК", `ap:ep:${id}`)],
      kind === "block" ? [] : [btn("👤 Ім'я", `ap:en:${id}`), btn("📞 Контакт", `ap:ec:${id}`)],
      [btn("⬅️ Назад", `ap:b:${id}`)],
    ),
  );
}

async function showEditDate(c: Ctx, id: string, ym?: [number, number]) {
  const s = await loadSettings(c.d.sheet);
  const today = businessDay(s.schedule, nowMin(c.d));
  if (ym) {
    await show(
      c,
      "📅 <b>Нова дата</b>\nОберіть день у календарі.",
      calendarKeyboard(ym[0], ym[1], today, (day) => `ap:edd:${id}:${day}`, (y, m) => `ap:edc:${id}:${y}:${m}`, [btn("⬅️ Назад", `ap:ed:${id}`)]),
    );
    return;
  }
  const days = Array.from({ length: 8 }, (_, i) => today + i);
  const rows: Button[][] = [];
  for (let i = 0; i < days.length; i += 2) rows.push(days.slice(i, i + 2).map((day) => btn(`${i === 0 && day === today ? "Сьогодні · " : ""}${shortDayDate(day)}`, `ap:edd:${id}:${day}`)));
  const { y, m } = serialToDate(today);
  await show(c, "📅 <b>Нова дата</b>\nЧас і ПК лишаться ті самі. Оберіть день:", kb(...rows, [btn("📆 Інша дата", `ap:edc:${id}:${y}:${m}`)], [btn("⬅️ Назад", `ap:e:${id}`)]));
}

async function applyDate(c: Ctx, id: string, day: number) {
  const s = await loadSettings(c.d.sheet);
  await applyChange(c, id, "date", (cur) => {
    // Нічна бронь (01:00) належить попередньому робочому дню — зберігаємо цей зсув.
    const { start } = bookingInterval(cur.date, cur.from, cur.to);
    const offset = cur.date - businessDay(s.schedule, start);
    return { ...cur, date: day + offset };
  });
}

async function showEditTime(c: Ctx, id: string) {
  const got = await loadEntry(c, id);
  if (!got) return;
  const { e, snap } = got;
  const s = snap.settings;
  const others = snap.bookings.filter((b) => b.botId !== id);
  const day = businessDay(s.schedule, e.start);
  const slots = findAvailableStartTimes({
    daySerial: day,
    schedule: s.schedule,
    zonePcs: e.pcs,
    count: e.pcs.length,
    bookings: others,
    nowAbs: nowMin(c.d),
    stepMinutes: 30,
    minDurationMinutes: 60,
    preferredPcs: e.pcs,
  });
  if (!slots.length) {
    await show(c, `🕒 На ${shortDayDate(day)} для ${pcsLabel(e.pcs, s.pcList)} вільного часу немає. Спробуйте змінити дату або ПК.`, kb([btn("⬅️ Назад", `ap:e:${id}`)]));
    return;
  }
  const rows: Button[][] = [];
  for (let i = 0; i < slots.length; i += 4) rows.push(slots.slice(i, i + 4).map((t) => btn(formatHHMM(t), `ap:ett:${id}:${t}`)));
  await show(c, `🕒 <b>Новий час початку</b> · ${shortDayDate(day)}\nПоказано лише вільний час для ${pcsLabel(e.pcs, s.pcList)}.`, kb(...rows, [btn("⬅️ Назад", `ap:e:${id}`)]));
}

async function showEditDuration(c: Ctx, id: string, startAbs: number) {
  const got = await loadEntry(c, id);
  if (!got) return;
  const { e, snap } = got;
  const s = snap.settings;
  const options = findAvailableDurations({
    startAbs,
    schedule: s.schedule,
    zonePcs: e.pcs,
    count: e.pcs.length,
    bookings: snap.bookings.filter((b) => b.botId !== id),
    preferredPcs: e.pcs,
    standardHours: [1, 2, 3, 4, 5, 6],
  });
  if (!options.length) {
    await show(c, "⚠️ Від цього часу ці ПК уже зайняті. Оберіть інший час.", kb([btn("⬅️ Назад", `ap:et:${id}`)]));
    return;
  }
  const rows: Button[][] = [];
  const buttons = options.map((o) => btn(o.toClose ? `${durationLabel(o.minutes)} · до закриття` : durationLabel(o.minutes), `ap:etd:${id}:${startAbs}:${o.minutes}`));
  for (let i = 0; i < buttons.length; i += 3) rows.push(buttons.slice(i, i + 3));
  await show(c, `⏱ <b>Тривалість</b> від ${formatHHMM(startAbs)}:`, kb(...rows, [btn("⬅️ Назад", `ap:et:${id}`)]));
}

/** Зміна ПК: позначити потрібні з вільних на час броні (стан — у admin_drafts). */
interface PcsDraft {
  kind: "pcs";
  id: string;
  picked: number[];
  free: number[];
}

async function showEditPcs(c: Ctx, id: string) {
  const [got, disabled] = await Promise.all([loadEntry(c, id), getDisabledPcSet(c.d.db)]);
  if (!got) return;
  const { e, snap } = got;
  const s = snap.settings;
  const others = snap.bookings.filter((b) => b.botId !== id);
  const free = s.pcList.filter((pc) => e.pcs.includes(pc) || (!disabled.has(pc) && !findConflicts({ pcs: [pc], start: e.start, end: e.end }, others).length));
  const draft: PcsDraft = { kind: "pcs", id, picked: [...e.pcs], free };
  await saveAdminDraft(c.d.db, c.user.id, c.msgId, draft);
  await renderPcsDraft(c, draft, s);
}

async function renderPcsDraft(c: Ctx, draft: PcsDraft, s: Settings) {
  await show(
    c,
    `💻 <b>Оберіть ПК</b>\nПоказано ПК, вільні на час цієї броні. Позначте потрібні й натисніть «Далі».\nЗараз: ${draft.picked.length ? pcsLabel(draft.picked, s.pcList) : "нічого не вибрано"}`,
    clientPickPcsKeyboard(draft.free, draft.picked, "ape"),
  );
}

async function onEditPcsCallback(c: Ctx, data: string) {
  const got = await getAdminDraft<PcsDraft>(c.d.db, c.user.id);
  const draft = got?.data;
  if (!draft || draft.kind !== "pcs" || got.message_id !== c.msgId) return c.answer({ toast: "Ця форма застаріла. Відкрийте бронь ще раз." });
  const s = await loadSettings(c.d.sheet);
  if (data === "ape:back" || data === "ape:cancel") {
    await c.answer({});
    await clearAdminDraft(c.d.db, c.user.id);
    return showCard(c, draft.id);
  }
  if (data.startsWith("ape:pc:")) {
    const pc = Number(data.slice("ape:pc:".length));
    if (!draft.free.includes(pc)) return c.answer({ toast: "Цей ПК зайнятий" });
    await c.answer({});
    draft.picked = draft.picked.includes(pc) ? draft.picked.filter((p) => p !== pc) : [...draft.picked, pc].sort((a, b) => a - b);
    await saveAdminDraft(c.d.db, c.user.id, c.msgId, draft);
    return renderPcsDraft(c, draft, s);
  }
  if (data === "ape:pcok") {
    if (!draft.picked.length) return c.answer({ toast: "Оберіть хоча б один ПК" });
    await c.answer({ toast: "Зберігаю…" });
    await clearAdminDraft(c.d.db, c.user.id);
    return applyChange(c, draft.id, "pcs", (cur) => ({ ...cur, pcs: draft.picked }));
  }
  await c.answer({});
}

/* ───────────── скасування і прихід ───────────── */

async function confirmCancel(c: Ctx, id: string) {
  const got = await loadEntry(c, id);
  if (!got) return;
  const { e, snap } = got;
  const kind = await kindOfCard(c.d, e);
  const what = kind === "block" ? "Зняти блок" : "Скасувати бронь";
  const text = [
    `🗑 <b>${what}?</b>`,
    cardText(e, kind, snap.settings).split("\n").slice(1, 6).join("\n"),
    "",
    kind === "client" ? "Рядок буде очищено в таблиці, клієнт отримає повідомлення." : "Рядок буде очищено в таблиці.",
  ].join("\n");
  await show(c, text, kb([btn(`🗑 Так, ${what.toLowerCase()}`, `ap:cc:${id}`)], [btn("⬅️ Ні, назад", `ap:b:${id}`)]));
}

async function doCancel(c: Ctx, id: string) {
  const got = await loadEntry(c, id);
  if (!got) return;
  const { e, snap } = got;
  const s = snap.settings;
  const kind = await kindOfCard(c.d, e);
  const rows = await clearBooking(c.d.sheet, id);
  const day = businessDay(s.schedule, e.start);
  const back = kb([btn("⬅️ До списку дня", `ap:day:${day}`), HOME]);
  if (!rows.length) return void (await show(c, GONE_TEXT, back));
  let told = false;
  if (kind === "client") {
    const contact = await getClubContactInfo(c.d.db, c.d.env);
    told = await tellClient(
      c.d,
      id,
      (lang) => `${tr(lang).cancelledByAdmin}\n\n${clientView(e, s, lang)}\n\n${tr(lang).contactClub}`,
      (lang) => (contact.adminUrl ? [[{ text: tr(lang).contactAdminBtn, url: contact.adminUrl }]] : []),
    );
    await markClientBookingCancelled(c.d.db, id);
  }
  await audit(c.d.db, { user_id: c.user.id, user_name: c.user.name, action: kind === "block" ? "admin_unblock" : "admin_cancel", card_id: id, details: { rows } });
  const title = kind === "block" ? "🗑 <b>Блок знято.</b>" : `🗑 <b>Бронь скасовано.</b>${told ? " Клієнту надіслано повідомлення." : ""}`;
  await show(c, `${title}\n${cardText(e, kind, s).split("\n").slice(1, 6).join("\n")}`, back);
}

async function markAttendance(c: Ctx, id: string, status: AttendanceStatus) {
  const got = await loadEntry(c, id);
  if (!got) return;
  const { e, snap } = got;
  const z = zonedNow(tz(c.d), now(c.d));
  const at = formatHHMM(z.minutes);
  const markArg: AttendanceMark = status === "waiting" ? "waiting" : status === "came";
  const rows = await updateNotes(c.d.sheet, (bs) => bs.filter((b) => b.botId === id), (note) => withAttendance(note, markArg, c.user.name, at));
  if (!rows.length) return void (await show(c, GONE_TEXT, kb([HOME])));
  let waitNotify: Awaited<ReturnType<typeof sendClientWaitingReminder>> | null = null;
  if (status === "waiting") {
    waitNotify = await sendClientWaitingReminder(c.d, id, e, snap.settings.pcList);
  }
  await audit(c.d.db, {
    user_id: c.user.id,
    user_name: c.user.name,
    action: status,
    card_id: id,
    details: { rows, ...(waitNotify ? { waitNotify } : {}) },
  });
  const banner =
    status === "came"
      ? "✅ Відмічено: прийшов."
      : status === "no_show"
        ? "❌ Відмічено: не прийшов."
        : waitNotify === "sent"
          ? "⏳ Відмічено: очікуємо. Клієнту надіслано нагадування в ЛС."
          : waitNotify === "failed"
            ? "⏳ Відмічено: очікуємо (не вдалося написати клієнту)."
            : "⏳ Відмічено: очікуємо (бронь без Telegram клієнта).";
  await renderCard(c, { ...e, note: withAttendance(e.note, markArg, c.user.name, at) }, snap.settings, banner);
}

/** Ручний рядок без ID: дати йому ID і відкрити картку. */
async function openManual(c: Ctx, row: number, fp: string) {
  const id = await adoptManualRow(c.d.sheet, row, fp, newBookingId(now(c.d).getTime()));
  if (!id) return void (await show(c, "❗ Цього рядка в таблиці вже немає або його змінили. Відкрийте список дня ще раз.", kb([btn("📅 Сьогодні", "ap:today"), HOME])));
  await showCard(c, id);
}

/* ───────────── пошук ───────────── */

async function showSearch(c: Ctx, query: string) {
  const snap = await readSnapshot(c.d.sheet);
  const s = snap.settings;
  const entries = toEntries(snap.bookings, s.pcList);
  const q = query.trim().toLowerCase();
  const digits = q.replace(/\D/g, "");
  const found = entries.filter((e) => {
    if (q && (e.name.toLowerCase().includes(q) || e.contact.toLowerCase().includes(q))) return true;
    return digits.length >= 3 && e.contact.replace(/\D/g, "").includes(digits);
  });
  const at = nowMin(c.d);
  const upcoming = found.filter((e) => e.end > at);
  const past = found.filter((e) => e.end <= at).reverse().slice(0, 5);
  const list = [...upcoming.slice(0, 25), ...past];
  const clientIds = new Set((await listActiveClientBookingOwners(c.d.db, list.map((e) => e.id).filter(Boolean))).keys());
  const head = `🔎 <b>Пошук «${esc(query.trim())}»</b> — знайдено ${found.length}`;
  const text = found.length ? `${head}\nСпершу майбутні, потім кілька минулих. Натисніть бронь, щоб відкрити.` : `${head}\nНічого не знайдено. Спробуйте частину імені або 3–4 цифри телефону.`;
  const rows = list.map((e) => [btn(`${shortDayDate(businessDay(s.schedule, e.start))} ${entryButtonText(e, kindOf(e, clientIds), s)}`.slice(0, 64), openData(e, snap.bookings))]);
  await show(c, text, kb(...rows, [btn("🔎 Шукати ще", "ap:find"), HOME]));
}

/* ───────────── майстер «➕ Нова бронь» / «🚫 Заблокувати ПК/час» ───────────── */

type WizStep = "date" | "cal" | "zone" | "count" | "pick" | "time" | "duration" | "name" | "contact" | "confirm" | "saving";

interface WizDraft {
  kind: "wiz";
  mode: "new" | "block";
  step: WizStep;
  day?: number;
  zone?: string;
  count?: number;
  picked?: number[];
  preferred?: number[];
  startAbs?: number;
  durationMin?: number;
  pcs?: number[];
  name?: string;
  contact?: string;
}

const wizTitle = (w: WizDraft) => (w.mode === "new" ? "➕ <b>Нова бронь</b>" : "🚫 <b>Заблокувати ПК/час</b>");
const zonePcsOf = (w: WizDraft, s: Settings) => (w.zone ? zonePCs(s.pcList, s.zones, w.zone) : [...s.pcList]);
async function activeZonePcs(c: Ctx, w: WizDraft, s: Settings): Promise<number[]> {
  const all = zonePcsOf(w, s);
  if (w.mode !== "new") return all;
  const disabled = await getDisabledPcSet(c.d.db);
  return all.filter((pc) => !disabled.has(pc));
}

function wizSummary(w: WizDraft, s: Settings): string {
  const lines: string[] = [];
  if (w.day !== undefined) lines.push(`📅 ${dateLabel(w.day)}`);
  if (w.zone) lines.push(`💻 Зона: ${esc(w.zone)}${w.count ? ` · ${w.count} ПК` : ""}`);
  if (w.preferred?.length) lines.push(`🔢 ${pcsLabel(w.preferred, s.pcList)}`);
  if (w.startAbs !== undefined) lines.push(`🕒 ${formatHHMM(w.startAbs)}${w.durationMin ? ` – ${endLabel(w.startAbs + w.durationMin)} · ${durationLabel(w.durationMin)}` : ""}`);
  if (w.pcs?.length) lines.push(`💻 ${pcsLabel(w.pcs, s.pcList)}`);
  if (w.name) lines.push(`👤 ${esc(w.name)}`);
  if (w.contact !== undefined && w.mode === "new") lines.push(`📞 ${w.contact ? esc(w.contact) : "—"}`);
  return lines.join("\n");
}

async function saveWiz(c: Ctx, w: WizDraft) {
  await saveAdminDraft(c.d.db, c.user.id, c.msgId, w);
}

async function wizScreen(c: Ctx, w: WizDraft, s: Settings, body: string, markup: Keyboard) {
  const head = wizSummary(w, s);
  c.msgId = await show(c, `${wizTitle(w)}\n${head ? `${head}\n\n` : "\n"}${body}`, markup);
  await saveWiz(c, w);
}

async function wizDate(c: Ctx, w: WizDraft, s: Settings) {
  w.step = "date";
  const at = nowMin(c.d);
  const bizToday = businessDay(s.schedule, at);
  const calToday = zonedNow(tz(c.d), now(c.d)).serial;
  const { y, m } = serialToDate(calToday);
  const what = w.mode === "new" ? "Оберіть день броні." : "Оберіть день, коли ПК будуть недоступні для клієнтів.";
  await wizScreen(c, w, s, `<b>Крок 1 · Дата.</b> ${what}`, clientDateKeyboard(bizToday, calToday, s.schedule, "aw", [[btn("📆 Інша дата", `aw:cal:${y}:${m}`)]]));
}

async function wizCalendar(c: Ctx, w: WizDraft, s: Settings, ym: [number, number]) {
  w.step = "cal";
  const today = businessDay(s.schedule, nowMin(c.d));
  await wizScreen(c, w, s, "<b>Крок 1 · Дата.</b> Оберіть день у календарі.", calendarKeyboard(ym[0], ym[1], today, (day) => `aw:d:${day}`, (y, m) => `aw:cal:${y}:${m}`, [btn("⬅️ Назад", "aw:back"), btn("❌ Скасувати", "aw:cancel")]));
}

async function wizZone(c: Ctx, w: WizDraft, s: Settings) {
  const zones = availableZones(s.pcList, s.zones);
  if (zones.length <= 1) {
    w.zone = zones[0];
    return w.mode === "new" ? wizCount(c, w, s) : wizPick(c, w, s);
  }
  w.step = "zone";
  await wizScreen(c, w, s, "<b>Крок 2 · Зона.</b> Оберіть ігрову зону.", clientZoneKeyboard(zones, "aw"));
}

async function wizCount(c: Ctx, w: WizDraft, s: Settings) {
  w.step = "count";
  const zPcs = await activeZonePcs(c, w, s);
  if (!zPcs.length) {
    return wizScreen(c, w, s, "⚠️ У цій зоні всі ПК тимчасово вимкнені (див. «🔧 Статус ПК»).", kb([btn("⬅️ Назад", "aw:back"), btn("❌ Скасувати", "aw:cancel")]));
  }
  await wizScreen(c, w, s, "<b>Крок 3 · ПК.</b> Скільки ПК потрібно? Бот сам підбере вільні поруч. Або оберіть конкретні номери.", clientCountKeyboard(zPcs.length, Math.min(8, zPcs.length), "aw", false));
}

async function wizPick(c: Ctx, w: WizDraft, s: Settings) {
  w.step = "pick";
  const zPcs = await activeZonePcs(c, w, s);
  if (!zPcs.length) {
    return wizScreen(c, w, s, "⚠️ У цій зоні всі ПК тимчасово вимкнені (див. «🔧 Статус ПК»).", kb([btn("⬅️ Назад", "aw:back"), btn("❌ Скасувати", "aw:cancel")]));
  }
  w.picked ??= w.preferred ? [...w.preferred] : [];
  const extra = w.mode === "block" ? [[btn("☑️ Усі ПК зони", "aw:all")]] : [];
  await wizScreen(c, w, s, "<b>Крок 3 · ПК.</b> Позначте потрібні ПК і натисніть «Далі».", clientPickPcsKeyboard(zPcs, w.picked, "aw", extra));
}

async function wizTime(c: Ctx, w: WizDraft, s: Settings, notice?: string) {
  w.step = "time";
  const [snap, zPcs] = await Promise.all([readSnapshot(c.d.sheet), activeZonePcs(c, w, s)]);
  const slots = findAvailableStartTimes({
    daySerial: w.day!,
    schedule: s.schedule,
    zonePcs: zPcs,
    count: w.count!,
    bookings: snap.bookings,
    nowAbs: nowMin(c.d),
    stepMinutes: 30,
    minDurationMinutes: 60,
    preferredPcs: w.preferred,
  });
  if (!slots.length) {
    await wizScreen(c, w, s, `${notice ? `${notice}\n` : ""}😔 На цей день вільного часу для цих ПК немає. Поверніться назад і змініть дату чи ПК.`, kb([btn("⬅️ Назад", "aw:back"), btn("❌ Скасувати", "aw:cancel")]));
    return;
  }
  await wizScreen(c, w, s, `${notice ? `${notice}\n` : ""}<b>Крок 4 · Час початку.</b> Показано лише вільний час.`, clientTimeKeyboard(slots, w.day!, "aw"));
}

async function wizDuration(c: Ctx, w: WizDraft, s: Settings) {
  w.step = "duration";
  const [snap, zPcs] = await Promise.all([readSnapshot(c.d.sheet), activeZonePcs(c, w, s)]);
  const options = findAvailableDurations({
    startAbs: w.startAbs!,
    schedule: s.schedule,
    zonePcs: zPcs,
    count: w.count!,
    bookings: snap.bookings,
    preferredPcs: w.preferred,
    standardHours: w.mode === "new" ? [1, 2, 3, 4, 5, 6] : [1, 2, 3, 4, 6, 8, 12],
  });
  if (!options.length) return wizTime(c, w, s, "⚠️ Від цього часу ПК уже зайняті.");
  await wizScreen(c, w, s, "<b>Крок 5 · Тривалість.</b>", clientDurationKeyboard(options, "aw"));
}

async function wizAskName(c: Ctx, w: WizDraft, s: Settings) {
  w.step = "name";
  await wizScreen(c, w, s, "<b>Крок 6 · Ім'я.</b> Напишіть ім'я клієнта у відповідь на повідомлення нижче 👇", kb([btn("⬅️ Назад", "aw:back"), btn("❌ Скасувати", "aw:cancel")]));
  await askText(c, "👤 Напишіть ім'я клієнта у відповідь на це повідомлення:", "Андрій", "w:name", null);
}

async function wizAskContact(c: Ctx, w: WizDraft, s: Settings) {
  w.step = "contact";
  await wizScreen(c, w, s, "<b>Крок 7 · Контакт.</b> Напишіть телефон або нік клієнта у відповідь на повідомлення нижче 👇", kb([btn("⬅️ Назад", "aw:back"), btn("❌ Скасувати", "aw:cancel")]));
  await askText(c, "📞 Напишіть телефон або нік клієнта (або «-», якщо контакту немає):", "+48 501 234 567", "w:contact", null);
}

async function wizConfirm(c: Ctx, w: WizDraft, s: Settings, notice?: string) {
  w.step = "confirm";
  const what = w.mode === "new" ? "✅ Записати бронь" : "🚫 Заблокувати";
  const hint = w.mode === "new" ? "Перевірте дані й натисніть «Записати бронь»." : "Ці ПК стануть недоступні для клієнтів на вибраний час.";
  await wizScreen(c, w, s, `${notice ? `${notice}\n\n` : ""}${hint}`, kb([btn(what, "aw:ok")], [btn("⬅️ Назад", "aw:back"), btn("❌ Скасувати", "aw:cancel")]));
}

async function wizBack(c: Ctx, w: WizDraft, s: Settings) {
  const zones = availableZones(s.pcList, s.zones);
  switch (w.step) {
    case "cal":
    case "zone":
      return wizDate(c, w, s);
    case "count":
      return zones.length > 1 ? wizZone(c, w, s) : wizDate(c, w, s);
    case "pick":
      if (w.mode === "new") return wizCount(c, w, s);
      return zones.length > 1 ? wizZone(c, w, s) : wizDate(c, w, s);
    case "time":
      w.picked = undefined;
      return w.preferred?.length || w.mode === "block" ? wizPick(c, w, s) : wizCount(c, w, s);
    case "duration":
      return wizTime(c, w, s);
    case "name":
    case "contact":
    case "confirm":
      return wizDuration(c, w, s);
    default:
      return showHome(c);
  }
}

async function onWizardCallback(c: Ctx, data: string) {
  const got = await getAdminDraft<WizDraft>(c.d.db, c.user.id);
  const w = got?.data;
  if (!w || w.kind !== "wiz" || got.message_id !== c.msgId) return c.answer({ toast: "Ця форма застаріла. Почніть заново з головного меню." });
  const s = await loadSettings(c.d.sheet);

  if (data === "aw:cancel" || data === "aw:menu") {
    await c.answer({ toast: "Скасовано" });
    return showHome(c);
  }
  if (data === "aw:back") {
    await c.answer({});
    return wizBack(c, w, s);
  }
  if (data.startsWith("aw:cal:")) {
    await c.answer({});
    return wizCalendar(c, w, s, parseYm(data.split(":").slice(2), c.d));
  }
  if (data.startsWith("aw:d:")) {
    const day = Number(data.slice("aw:d:".length));
    const win = windowOf(s.schedule, day);
    if (!Number.isInteger(day) || win.end <= win.start) return c.answer({ toast: "У цей день клуб зачинений" });
    if (day < businessDay(s.schedule, nowMin(c.d))) return c.answer({ toast: "Цей день уже минув" });
    await c.answer({});
    Object.assign(w, { day, zone: undefined, count: undefined, picked: undefined, preferred: undefined, startAbs: undefined, durationMin: undefined, pcs: undefined });
    return wizZone(c, w, s);
  }
  if (data.startsWith("aw:z:")) {
    const zone = availableZones(s.pcList, s.zones)[Number(data.slice("aw:z:".length))];
    if (!zone) return c.answer({ toast: "Зону не знайдено" });
    await c.answer({});
    Object.assign(w, { zone, count: undefined, picked: undefined, preferred: undefined, startAbs: undefined, durationMin: undefined, pcs: undefined });
    return w.mode === "new" ? wizCount(c, w, s) : wizPick(c, w, s);
  }
  if (data.startsWith("aw:n:")) {
    const count = Number(data.slice("aw:n:".length));
    const zPcs = await activeZonePcs(c, w, s);
    if (!Number.isInteger(count) || count < 1 || count > zPcs.length) return c.answer({ toast: "Некоректна кількість" });
    await c.answer({ toast: "Шукаю вільний час…" });
    Object.assign(w, { count, preferred: undefined, picked: undefined });
    return wizTime(c, w, s);
  }
  if (data === "aw:pick") {
    await c.answer({});
    w.picked = w.preferred ? [...w.preferred] : [];
    return wizPick(c, w, s);
  }
  if (data === "aw:all") {
    await c.answer({});
    w.picked = await activeZonePcs(c, w, s);
    return wizPick(c, w, s);
  }
  if (data.startsWith("aw:pc:")) {
    const pc = Number(data.slice("aw:pc:".length));
    const zPcs = await activeZonePcs(c, w, s);
    if (!zPcs.includes(pc)) return c.answer({ toast: "Некоректний ПК" });
    await c.answer({});
    const picked = new Set(w.picked ?? []);
    if (picked.has(pc)) picked.delete(pc);
    else picked.add(pc);
    w.picked = [...picked].sort((a, b) => a - b);
    return wizPick(c, w, s);
  }
  if (data === "aw:pcok") {
    if (!w.picked?.length) return c.answer({ toast: "Оберіть хоча б один ПК" });
    await c.answer({ toast: "Шукаю вільний час…" });
    w.preferred = [...w.picked];
    w.count = w.preferred.length;
    return wizTime(c, w, s);
  }
  if (data.startsWith("aw:t:")) {
    const t = Number(data.slice("aw:t:".length));
    if (!Number.isFinite(t)) return c.answer({ toast: "Некоректний час" });
    await c.answer({});
    Object.assign(w, { startAbs: t, durationMin: undefined, pcs: undefined });
    return wizDuration(c, w, s);
  }
  if (data.startsWith("aw:dur:")) {
    const minutes = Number(data.slice("aw:dur:".length));
    const [snap, zPcs] = await Promise.all([readSnapshot(c.d.sheet), activeZonePcs(c, w, s)]);
    const pcs = allocateContiguousPCs({ zonePcs: zPcs, count: w.count!, start: w.startAbs!, end: w.startAbs! + minutes, bookings: snap.bookings, preferredPcs: w.preferred });
    if (!pcs) {
      await c.answer({ toast: "Ці ПК щойно зайняли" });
      return wizTime(c, w, s, "⚠️ Ці ПК щойно зайняли — оберіть інший час.");
    }
    await c.answer({});
    Object.assign(w, { durationMin: minutes, pcs });
    return w.mode === "new" ? wizAskName(c, w, s) : wizConfirm(c, w, s);
  }
  if (data === "aw:ok") return wizSave(c, w, s);
  await c.answer({});
}

/** Відповідь адміна на запит імені/контакту в майстрі. */
async function onWizardText(c: Ctx, field: "name" | "contact", text: string) {
  const got = await getAdminDraft<WizDraft>(c.d.db, c.user.id);
  const w = got?.data;
  if (!w || w.kind !== "wiz" || w.step !== field || !got.message_id) return;
  c.msgId = got.message_id;
  const s = await loadSettings(c.d.sheet);
  const clean = text.trim();
  if (field === "name") {
    if (!clean || clean === "-") return wizAskName(c, w, s);
    w.name = clean.slice(0, 60);
    return wizAskContact(c, w, s);
  }
  w.contact = clean === "-" ? "" : clean.slice(0, 60);
  return wizConfirm(c, w, s);
}

async function wizSave(c: Ctx, w: WizDraft, s: Settings) {
  if (w.step !== "confirm") return c.answer({ toast: "Уже записується…" });
  // Захист від подвійного натискання: confirm → saving лише один раз.
  const res = await c.d.db
    .prepare("UPDATE admin_drafts SET data = ?2 WHERE user_id = ?1 AND data = ?3")
    .bind(c.user.id, JSON.stringify({ ...w, step: "saving" }), JSON.stringify(w))
    .run();
  if ((res.meta.changes ?? 0) !== 1) return c.answer({ toast: "Уже записується…" });
  await c.answer({ toast: "Записую…" });
  await show(c, `${wizTitle(w)}\n${wizSummary(w, s)}\n\n⏳ Записую в таблицю…`, kb());

  const { date, from, to } = intervalToBookingTime(w.startAbs!, w.startAbs! + w.durationMin!);
  const block = w.mode === "block";
  const booking: NewBooking = {
    date,
    pcs: w.pcs!,
    from,
    to,
    name: block ? BLOCK_NAME : w.name!,
    contact: block ? "" : w.contact ?? "",
    note: block ? blockNote(c.user.name) : adminNote(c.user.name),
  };
  const id = newBookingId(now(c.d).getTime());
  try {
    const rows = await placeClientBooking(c.d.sheet, booking, id, s.pcList, s.schedule, s.zones);
    await clearAdminDraft(c.d.db, c.user.id);
    await audit(c.d.db, { user_id: c.user.id, user_name: c.user.name, action: block ? "admin_block" : "admin_book", card_id: id, details: { rows, booking } });
    const outcome = await verifyWrittenBooking(c.d, id, rows.length);
    const banner =
      outcome.kind === "missing"
        ? "⚠️ Запис зроблено, але таблиця його не підтвердила — перевірте таблицю."
        : block
          ? "✅ ПК заблоковано. Клієнти не зможуть їх забронювати на цей час."
          : "✅ Бронь записано.";
    await renderCard(c, fromNew(id, booking, outcome.kind === "ok" ? outcome.statuses : []), s, banner);
  } catch (err) {
    w.step = "confirm";
    if (err instanceof BookingConflictError) return wizTime(c, w, s, "⚠️ Ці ПК щойно зайняли — оберіть інший час.");
    if (err instanceof BookingOutOfHoursError) return wizConfirm(c, w, s, "⚠️ Цей час виходить за години роботи клубу. Поверніться назад і змініть час.");
    if (err instanceof LockBusyError) return wizConfirm(c, w, s, "⏳ Таблицю саме змінює хтось інший — натисніть ще раз за кілька секунд.");
    if (err instanceof SheetFullError) return wizConfirm(c, w, s, "⚠️ У таблиці закінчились вільні рядки — зверніться до розробника.");
    console.error("Адмін: запис броні", id, safeError(err));
    return wizConfirm(c, w, s, "⚠️ Таблиця зараз недоступна. Спробуйте за хвилину — дані збережено, просто натисніть ще раз.");
  }
}

async function startWizard(c: Ctx, mode: "new" | "block") {
  const s = await loadSettings(c.d.sheet);
  await wizDate(c, { kind: "wiz", mode, step: "date" }, s);
}

/* ───────────── 👥 Адміни (лише власник) ───────────── */

async function nameOf(d: Deps, tgId: number, fallback: string | null): Promise<string> {
  if (fallback) return fallback;
  const chat: unknown = await d.api.getChat(tgId).catch(() => null);
  const c = chat && typeof chat === "object" ? (chat as { first_name?: string; last_name?: string }) : {};
  const n = [c.first_name, c.last_name].filter(Boolean).join(" ");
  return n || `ID ${tgId}`;
}

async function showAdmins(c: Ctx, banner?: string) {
  const list = await listAdmins(c.d.db, c.d.env);
  const lines = [
    ...(banner ? [banner, ""] : []),
    "👥 <b>Адміністратори</b>",
    "Адміни бачать усі броні й можуть створювати, змінювати та скасовувати їх. Тут можна додати або прибрати адміна.",
    "",
  ];
  const rows: Button[][] = [];
  for (const a of list) {
    const name = await nameOf(c.d, a.tg_id, a.name);
    if (a.source === "owner") lines.push(`👑 ${esc(name)} — власник`);
    else if (a.source === "settings") lines.push(`🔒 ${esc(name)} — задано в налаштуваннях бота`);
    else {
      const since = a.added_at ? a.added_at.slice(0, 10).split("-").reverse().join(".") : "";
      lines.push(`• ${esc(name)}${since ? ` — з ${since}` : ""}`);
      rows.push([btn(`🗑 ${name}`.slice(0, 40), `ap:adr:${a.tg_id}`)]);
    }
  }
  if (list.some((a) => a.source === "settings")) lines.push("", "🔒 — цих адмінів прибрати кнопкою не можна, лише в налаштуваннях бота (зверніться до розробника).");
  await show(c, lines.join("\n"), kb(...rows, [btn("➕ Додати адміна", "ap:ada")], [HOME]));
}

/** Оновити меню команд у ЛС людини: адмінам — «/admin». */
async function syncCommands(d: Deps, tgId: number, admin: boolean) {
  const scope = { type: "chat" as const, chat_id: tgId };
  const op = admin
    ? d.api.setMyCommands(
        [
          { command: "start", description: "Головне меню" },
          { command: "admin", description: "Адмін-панель" },
        ],
        { scope },
      )
    : d.api.deleteMyCommands({ scope });
  await op.catch((err) => console.warn("Меню команд адміна", safeError(err)));
}

/** Повідомити людину, що її додано в адміни. false — написати не вдалося (ще не відкривала бота). */
async function welcomeAdmin(d: Deps, tgId: number): Promise<boolean> {
  await syncCommands(d, tgId, true);
  return d.api
    .sendMessage(tgId, "🎉 <b>Вас додано до адміністраторів клубу.</b>\nНатисніть кнопку нижче, щоб відкрити адмін-панель. Вона також є в меню бота (/admin).", {
      parse_mode: "HTML",
      reply_markup: kb([btn("🛠 Відкрити адмін-панель", "ap:home")]),
    })
    .then(() => true)
    .catch(() => false);
}

async function farewellAdmin(d: Deps, tgId: number) {
  await syncCommands(d, tgId, false);
  await d.api.sendMessage(tgId, "ℹ️ Вас видалено з адміністраторів клубу. Бронювати ПК для себе ви, як і раніше, можете через /start.").catch(() => {});
}

function cantWriteNote(d: Deps, name: string): string {
  const link = deepLink(d.env, "admin");
  return `⚠️ Написати ${esc(name)} не вдалося — ця людина ще не відкривала бота.${link ? ` Надішліть їй посилання ${link} — після відкриття адмін-панель буде доступна.` : ""}`;
}

async function onAdminsCallback(c: Ctx, data: string) {
  if (data === "ap:adm") {
    await c.answer({});
    return showAdmins(c);
  }
  if (data === "ap:ada") {
    await c.answer({});
    return show(
      c,
      [
        "➕ <b>Додати адміна</b>",
        "Два способи:",
        "• <b>Вибрати з контактів</b> — якщо людина є у ваших контактах Telegram. Додається одразу.",
        "• <b>Запросити за посиланням</b> — надішліть посилання людині, вона натисне «Стати адміністратором», а ви підтвердите.",
      ].join("\n"),
      kb([btn("👤 Вибрати з контактів", "ap:adc")], [btn("🔗 Запросити за посиланням", "ap:adi")], [btn("⬅️ Назад", "ap:adm")]),
    );
  }
  if (data === "ap:adc") {
    await c.answer({});
    await c.d.api.sendMessage(c.chatId, "👇 Натисніть «👤 Обрати людину» внизу екрана і виберіть людину зі своїх контактів.", {
      reply_markup: {
        keyboard: [
          [{ text: "👤 Обрати людину", request_users: { request_id: PICK_ADMIN_REQUEST, user_is_bot: false, max_quantity: 1, request_name: true, request_username: true } }],
          [{ text: CANCEL_PICK_TEXT }],
        ],
        resize_keyboard: true,
        one_time_keyboard: true,
      },
    });
    return;
  }
  if (data === "ap:adi") {
    await c.answer({});
    const token = await createInvite(c.d.db, actor(c.user), now(c.d).getTime());
    const link = deepLink(c.d.env, `adm_${token}`);
    if (!link) return show(c, "⚠️ Не вдалося створити посилання: бот не знає свого імені. Зверніться до розробника.", kb([btn("⬅️ Назад", "ap:adm")]));
    const share = `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent("Запрошення стати адміністратором клубу")}`;
    return show(
      c,
      [
        "🔗 <b>Посилання-запрошення</b>",
        "Надішліть його людині, яку хочете зробити адміном. Вона натисне «Стати адміністратором», а вам прийде запит на підтвердження.",
        "",
        `<code>${link}</code>`,
        "",
        "Посилання одноразове і діє 24 години.",
      ].join("\n"),
      kb([{ text: "📤 Надіслати посилання", url: share }], [btn("⬅️ До списку адмінів", "ap:adm")]),
    );
  }
  if (data.startsWith("ap:adr:") || data.startsWith("ap:adrx:")) {
    const confirm = data.startsWith("ap:adrx:");
    const tgId = Number(data.slice(confirm ? "ap:adrx:".length : "ap:adr:".length));
    if (isOwnerId(tgId, c.d.env)) return c.answer({ toast: "Власника видалити не можна", alert: true });
    const list = await listAdmins(c.d.db, c.d.env);
    const a = list.find((x) => x.tg_id === tgId);
    if (!a) {
      await c.answer({ toast: "Цієї людини вже немає серед адмінів" });
      return showAdmins(c);
    }
    if (a.source !== "bot") return c.answer({ toast: "Цього адміна задано в налаштуваннях бота — прибрати можна лише там", alert: true });
    const name = await nameOf(c.d, tgId, a.name);
    await c.answer({});
    if (!confirm) {
      return show(c, `🗑 Видалити <b>${esc(name)}</b> з адмінів?\nЛюдина одразу втратить доступ до адмін-панелі, кнопок в адмін-чаті та журналу.`, kb([btn("✅ Так, видалити", `ap:adrx:${tgId}`), btn("❌ Ні", "ap:adm")]));
    }
    const res = await removeAdmin(c.d.db, c.d.env, tgId, actor(c.user));
    if (res === "removed") await farewellAdmin(c.d, tgId);
    return showAdmins(c, res === "removed" ? `✅ ${esc(name)} більше не адміністратор.` : undefined);
  }
  await c.answer({});
}

export const PICK_ADMIN_REQUEST = 1;
export const CANCEL_PICK_TEXT = "❌ Скасувати вибір";

/** Власник обрав людину кнопкою «👤 Обрати людину» (users_shared). */
export async function onAdminPicked(d: Deps, owner: PanelUser, shared: { request_id: number; users: { user_id: number; first_name?: string; last_name?: string; username?: string }[] }) {
  if (!isOwnerId(owner.id, d.env) || shared.request_id !== PICK_ADMIN_REQUEST) return;
  const u = shared.users[0];
  if (!u) return;
  const name = [u.first_name, u.last_name].filter(Boolean).join(" ") || (u.username ? `@${u.username}` : `ID ${u.user_id}`);
  const res = await addAdmin(d.db, d.env, { tg_id: u.user_id, name }, actor(owner), "contact");
  let note = res === "added" ? `✅ ${esc(name)} тепер адміністратор.` : `ℹ️ ${esc(name)} уже є адміністратором.`;
  if (res === "added" && !(await welcomeAdmin(d, u.user_id))) note += `\n${cantWriteNote(d, name)}`;
  await d.api.sendMessage(owner.id, note, { parse_mode: "HTML", reply_markup: { remove_keyboard: true } });
  await showAdmins({ d, user: owner, chatId: owner.id, msgId: null, answer: async () => {} });
}

/** Людина відкрила посилання t.me/<бот>?start=adm_<token>. */
export async function onInviteStart(d: Deps, user: PanelUser, token: string) {
  if (await isAdminAsync(d.db, user.id, d.env)) {
    await d.api.sendMessage(user.id, "✅ Ви вже адміністратор клубу.", { reply_markup: kb([btn("🛠 Відкрити адмін-панель", "ap:home")]) });
    return;
  }
  const problem = inviteProblem(await getInvite(d.db, token), now(d).getTime());
  if (problem) {
    await d.api.sendMessage(user.id, INVITE_PROBLEM[problem]);
    return;
  }
  await d.api.sendMessage(
    user.id,
    "👋 <b>Вас запрошують стати адміністратором клубу.</b>\nАдміністратори бачать усі броні й можуть ними керувати. Після натискання власник клубу підтвердить запит.",
    { parse_mode: "HTML", reply_markup: kb([btn("✅ Стати адміністратором", `inv:${token}`)]) },
  );
}

const INVITE_PROBLEM = {
  invalid: "❌ Це посилання недійсне. Попросіть власника клубу надіслати нове.",
  expired: "⌛ Термін дії посилання минув (воно діє 24 години). Попросіть власника клубу надіслати нове.",
  used: "❌ Це посилання вже використано — воно одноразове. Попросіть власника клубу надіслати нове.",
} as const;

/** Людина натиснула «Стати адміністратором»: запит власнику «Так / Ні». */
export async function onInviteAccept(d: Deps, q: { chat_id: number; message_id: number }, user: PanelUser, token: string, answer: Answer) {
  const nowMs = now(d).getTime();
  const problem = inviteProblem(await getInvite(d.db, token), nowMs);
  const claimed = problem ? null : await claimInvite(d.db, token, { id: user.id, name: user.name }, nowMs);
  if (!claimed) {
    await answer({});
    await d.api.editMessageText(q.chat_id, q.message_id, INVITE_PROBLEM[problem ?? "used"]).catch(() => {});
    return;
  }
  await answer({ toast: "Запит надіслано" });
  await d.api.editMessageText(q.chat_id, q.message_id, "⏳ Запит надіслано власнику клубу. Щойно він підтвердить — вам прийде повідомлення.").catch(() => {});
  const who = `${esc(user.name)}${user.username ? ` (@${esc(user.username)})` : ""}`;
  await d.api.sendMessage(claimed.created_by, `👤 <b>${who}</b> хоче стати адміністратором (за вашим посиланням). Додати?`, {
    parse_mode: "HTML",
    reply_markup: kb([btn("✅ Так, додати", `ad:y:${token}`), btn("❌ Ні", `ad:n:${token}`)]),
  });
}

/** Рішення власника щодо запиту за посиланням. */
async function onInviteDecision(c: Ctx, data: string) {
  const accept = data.startsWith("ad:y:");
  const token = data.slice("ad:y:".length);
  const inv = await decideInvite(c.d.db, token, accept);
  if (!inv || !inv.used_by) {
    await c.answer({ toast: "Цей запит уже оброблено" });
    return;
  }
  await c.answer({});
  const name = inv.used_name || `ID ${inv.used_by}`;
  if (!accept) {
    await audit(c.d.db, { user_id: c.user.id, user_name: c.user.name, action: "admin_invite_declined", details: { tg_id: inv.used_by, name } });
    await c.d.api.sendMessage(inv.used_by, "ℹ️ Власник клубу відхилив запит на роль адміністратора.").catch(() => {});
    await show(c, `❌ Запит від ${esc(name)} відхилено.`, kb([btn("👥 До списку адмінів", "ap:adm")]));
    return;
  }
  const res = await addAdmin(c.d.db, c.d.env, { tg_id: inv.used_by, name }, actor(c.user), "invite");
  const told = res === "added" ? await welcomeAdmin(c.d, inv.used_by) : true;
  await show(
    c,
    `${res === "added" ? `✅ ${esc(name)} тепер адміністратор.` : `ℹ️ ${esc(name)} уже є адміністратором.`}${told ? "" : `\n${cantWriteNote(c.d, name)}`}`,
    kb([btn("👥 До списку адмінів", "ap:adm")]),
  );
}

/* ───────────── ✅ Перевірка налаштувань (лише власник) ───────────── */

interface Check {
  ok: boolean;
  text: string;
  fix?: string;
}

const REQUIRED_TABLES = [
  "kv",
  "cards",
  "prompts",
  "audit_log",
  "locks",
  "cache",
  "sent_reminders",
  "client_bookings",
  "client_sessions",
  "admins",
  "admin_invites",
  "admin_drafts",
  "user_langs",
  "client_profiles",
  "disabled_pcs",
];

function serviceEmail(saKey: string): string | null {
  try {
    const email = (JSON.parse(saKey) as { client_email?: unknown }).client_email;
    return typeof email === "string" ? email : null;
  } catch {
    return null;
  }
}

export async function healthChecks(d: Deps): Promise<Check[]> {
  const checks: Check[] = [];
  const botId = botIdOf(d.env);
  const isBotAdmin = (m: unknown): m is { status: string; can_pin_messages?: boolean; can_delete_messages?: boolean } =>
    !!m && typeof m === "object" && ["administrator", "creator"].includes(String((m as { status?: unknown }).status));

  // 1. Таблиця.
  try {
    const s = await loadSettings(d.sheet, { fresh: true });
    checks.push({ ok: s.pcList.length > 0, text: `Таблиця відкривається (${s.pcList.length} ПК)`, fix: s.pcList.length ? undefined : "У таблиці на аркуші «Налаштування» немає списку ПК — заповніть його." });
  } catch {
    const email = serviceEmail(d.env.GOOGLE_SA_KEY);
    checks.push({
      ok: false,
      text: "Бот не може відкрити таблицю",
      fix: `У Google Таблиці натисніть «Поділитися» і додайте ${email ? `<code>${esc(email)}</code>` : "сервісний акаунт бота"} з роллю «Редактор». Якщо вже додано — спробуйте за хвилину.`,
    });
  }

  // 2. Закритий адмін-чат.
  const admin = getAdminChannel(d.env);
  const binding = await getBinding(d.db);
  if (!admin) {
    checks.push({ ok: false, text: "Адмін-чат не налаштовано — сповіщення про броні нікуди не приходять", fix: "Створіть окрему закриту групу лише для адмінів, додайте туди бота адміністратором і попросіть розробника вказати її в налаштуваннях." });
  } else if (binding && binding.chat_id === admin.chat_id) {
    checks.push({ ok: false, text: "Адмін-чат — це та сама група, що й публічна гілка", fix: "Учасники групи бачили б персональні дані. Створіть окрему закриту групу для адмінів і попросіть розробника вказати її." });
  } else {
    const member = await d.api.getChatMember(admin.chat_id, botId).catch(() => null);
    if (!member) checks.push({ ok: false, text: "Бота немає в адмін-чаті", fix: "Відкрийте адмін-чат → «Додати учасника» → знайдіть бота → потім зробіть його адміністратором." });
    else if (!isBotAdmin(member)) checks.push({ ok: false, text: "Бот є в адмін-чаті, але не адміністратор", fix: "Адмін-чат → «Учасники» → бот → «Зробити адміністратором»." });
    else checks.push({ ok: true, text: "Бот — адміністратор в адмін-чаті і може туди писати" });
  }

  // 3. Публічна гілка з кнопкою.
  if (!binding) {
    checks.push({ ok: false, text: "Публічну гілку «Reservation» не підключено", fix: "Власнику: у гілці «Reservation» напишіть /start і натисніть «Так»." });
  } else {
    const member = await d.api.getChatMember(binding.chat_id, botId).catch(() => null);
    if (!isBotAdmin(member)) {
      checks.push({ ok: false, text: "Бот не адміністратор у групі з публічною гілкою", fix: "Група → «Адміністратори» → «Додати адміністратора» → бот, з правами «Закріплювати повідомлення» і «Видаляти повідомлення»." });
    } else if (member.status === "administrator" && (!member.can_pin_messages || !member.can_delete_messages)) {
      const missing = [!member.can_pin_messages && "«Закріплювати повідомлення»", !member.can_delete_messages && "«Видаляти повідомлення»"].filter(Boolean).join(" і ");
      checks.push({ ok: false, text: `Боту бракує прав у групі: ${missing}`, fix: "Група → «Адміністратори» → бот → увімкніть ці права." });
    } else if (!binding.menu_message_id) {
      checks.push({ ok: false, text: "Кнопку «Забронювати ПК» у гілці не закріплено", fix: "Власнику: у гілці «Reservation» напишіть /start — бот закріпить кнопку." });
    } else {
      checks.push({ ok: true, text: "Кнопку «Забронювати ПК» закріплено в публічній гілці, права бота в порядку" });
    }
  }

  // 4. База даних (усі оновлення застосовано).
  try {
    const { results } = await d.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>();
    const have = new Set(results.map((r) => r.name));
    const missing = REQUIRED_TABLES.filter((t) => !have.has(t));
    checks.push(missing.length ? { ok: false, text: "Базу даних бота не оновлено до останньої версії", fix: "Зверніться до розробника: потрібно застосувати оновлення бази (міграції)." } : { ok: true, text: "База даних бота оновлена" });
  } catch {
    checks.push({ ok: false, text: "Не вдалося перевірити базу даних бота", fix: "Спробуйте за хвилину. Якщо повторюється — зверніться до розробника." });
  }

  // 5. Зв'язок з Telegram.
  try {
    const info = await d.api.getWebhookInfo();
    const recentError = info.last_error_date && now(d).getTime() / 1000 - info.last_error_date < 24 * 3600;
    if (!info.url) checks.push({ ok: false, text: "Бот не підключений до Telegram", fix: "Зверніться до розробника: потрібно заново підключити бота." });
    else if (recentError) {
      const z = zonedNow(tz(d), new Date(info.last_error_date! * 1000));
      checks.push({ ok: false, text: `Сьогодні були збої доставки повідомлень боту (останній о ${formatHHMM(z.minutes)})`, fix: "Якщо бот зараз відповідає — нічого робити не треба. Якщо ні — зверніться до розробника." });
    } else checks.push({ ok: true, text: "Telegram доставляє повідомлення боту без збоїв" });
  } catch {
    checks.push({ ok: false, text: "Не вдалося перевірити зв'язок з Telegram", fix: "Спробуйте за хвилину." });
  }
  return checks;
}

async function showHealth(c: Ctx) {
  await show(c, "✅ <b>Перевірка налаштувань</b>\n\n⏳ Перевіряю…", kb());
  const checks = await healthChecks(c.d);
  const bad = checks.filter((x) => !x.ok).length;
  const lines = [
    "✅ <b>Перевірка налаштувань</b>",
    bad ? `Потрібно виправити: ${bad}. Біля кожного червоного пункту — що зробити.` : "Усе гаразд 🎉",
    "",
    ...checks.flatMap((x) => [`${x.ok ? "🟢" : "🔴"} ${x.text}`, ...(x.fix && !x.ok ? [`   👉 ${x.fix}`] : [])]),
  ];
  await show(c, lines.join("\n"), kb([btn("🔄 Перевірити ще раз", "ap:health")], [HOME]));
}

/* ───────────── панель в адмін-чаті ───────────── */

const ADMIN_CHAT_PANEL_KEY = "admin_chat_panel";

export const ADMIN_CHAT_PANEL_TEXT = [
  "🛠 <b>Панель адміністратора</b>",
  "Керуйте бронями в особистих повідомленнях з ботом — натисніть кнопку нижче.",
  "Сюди бот надсилає нові броні клієнтів, скасування і нагадування «Прийшов / Не прийшов».",
].join("\n");

/** Закріплене повідомлення в адмін-чаті: лише кнопки-посилання, без персональних даних. Оновлюється /start власника. */
export async function showAdminChatPanel(d: Deps, chatId: number, thread: number | null, botUsername?: string) {
  const open = deepLink(d.env, "admin", botUsername);
  const cfgUrl = deepLink(d.env, "cfg", botUsername);
  const markup = kb(
    [...(open ? [{ text: "🛠 Відкрити адмін-панель", url: open }] : []), { text: "📄 Таблиця", url: sheetUrl(d.env.SHEET_ID) }],
    cfgUrl ? [{ text: "⚙️ Контакти клубу", url: cfgUrl }] : [],
  );
  const opts = { parse_mode: "HTML" as const, reply_markup: markup, link_preview_options: { is_disabled: true } };
  const saved = await kvGet<{ chat_id: number; message_id: number }>(d.db, ADMIN_CHAT_PANEL_KEY);
  if (saved && saved.chat_id === chatId) {
    const ok = await d.api
      .editMessageText(chatId, saved.message_id, ADMIN_CHAT_PANEL_TEXT, opts)
      .then(() => true)
      .catch((err) => notModified(err));
    if (ok) {
      await d.api.pinChatMessage(chatId, saved.message_id, { disable_notification: true }).catch(() => {});
      return;
    }
  }
  const msg = await d.api.sendMessage(chatId, ADMIN_CHAT_PANEL_TEXT, { ...opts, message_thread_id: thread ?? undefined });
  await d.api.pinChatMessage(chatId, msg.message_id, { disable_notification: true }).catch((err) => console.warn("Закріпити панель в адмін-чаті", safeError(err)));
  await kvSet(d.db, ADMIN_CHAT_PANEL_KEY, { chat_id: chatId, message_id: msg.message_id });
}

/* ───────────── маршрутизація ───────────── */

/** Відповідь адміна (reply) на запит бота: пошук, ім'я/контакт у майстрі, зміна імені/контакту броні. */
export async function onAdminReply(d: Deps, msg: { chat_id: number; message_id: number; reply_to: number; text: string }, user: PanelUser): Promise<boolean> {
  const prompt = await takePrompt(d.db, msg.chat_id, msg.reply_to);
  if (!prompt) return false;
  await d.api.deleteMessage(msg.chat_id, msg.reply_to).catch(() => {});
  await d.api.deleteMessage(msg.chat_id, msg.message_id).catch(() => {});
  const c: Ctx = { d, user, chatId: msg.chat_id, msgId: null, answer: async () => {} };
  const text = msg.text.trim();
  try {
    if (prompt.field === "search") await showSearch(c, text);
    else if (prompt.field === "w:name") await onWizardText(c, "name", text);
    else if (prompt.field === "w:contact") await onWizardText(c, "contact", text);
    else if (prompt.field.startsWith("e:") && prompt.card_id) {
      const [, what, cardMsg] = prompt.field.split(":");
      c.msgId = Number(cardMsg) || null;
      if (what === "name") {
        if (!text || text === "-") await show(c, "⚠️ Ім'я не може бути порожнім.", kb([btn("⬅️ До броні", `ap:b:${prompt.card_id}`)]));
        else await applyChange(c, prompt.card_id, "name", (cur) => ({ ...cur, name: text.slice(0, 60) }));
      } else if (what === "contact") {
        await applyChange(c, prompt.card_id, "contact", (cur) => ({ ...cur, contact: text === "-" ? "" : text.slice(0, 60) }));
      }
    } else if (prompt.field.startsWith("cfg:")) {
      const [, rawField, panelMsg] = prompt.field.split(":");
      c.msgId = Number(panelMsg) || null;
      if (!isContactField(rawField)) return true;
      const err = await updateClubContactField(c, rawField, text);
      if (err) await show(c, err, kb([btn("⬅️ Назад", "ap:cfg")]));
      else await showClubSettings(c, "✅ Контакти клубу оновлено.");
    }
  } catch (err) {
    await friendlyError(c, err, null);
  }
  return true;
}

async function friendlyError(c: Ctx, err: unknown, retry: string | null) {
  console.error("Адмін-панель", safeError(err));
  await c.answer({});
  const text = err instanceof LockBusyError ? "⏳ Таблицю саме змінює хтось інший — спробуйте ще раз за кілька секунд." : "⚠️ Таблиця зараз недоступна. Спробуйте за хвилину.";
  await show(c, text, kb(retry ? [btn("🔄 Ще раз", retry)] : [], [HOME])).catch(() => {});
}

async function showPcStatus(c: Ctx, notice = "") {
  const [s, disabled] = await Promise.all([loadSettings(c.d.sheet), getDisabledPcSet(c.d.db)]);
  const disabledList = s.pcList.filter((pc) => disabled.has(pc));
  const activeCount = s.pcList.length - disabledList.length;
  const rows: Button[][] = [];
  for (let i = 0; i < s.pcList.length; i += 5) {
    rows.push(
      s.pcList.slice(i, i + 5).map((pc) => btn(disabled.has(pc) ? `🔧 ${pc}` : `✅ ${pc}`, `ap:pct:${pc}`)),
    );
  }
  const lines = [
    "🔧 <b>Статус ПК (ремонт / недоступні)</b>",
    "Натисніть на номер ПК, щоб вимкнути його для нових бронювань (напр. зламаний) або повернути в роботу.",
    "",
    `✅ В роботі: <b>${activeCount} з ${s.pcList.length}</b>`,
    disabledList.length ? `🔧 Вимкнено: <b>ПК ${disabledList.join(", ")}</b>` : "🔧 Вимкнених ПК немає.",
  ];
  if (notice) lines.push("", notice);
  await show(c, lines.join("\n"), kb(...rows, [HOME]));
}

async function togglePcStatus(c: Ctx, pc: number) {
  const s = await loadSettings(c.d.sheet);
  if (!s.pcList.includes(pc)) return await c.answer({ toast: "Некоректний ПК" });
  const disabled = await getDisabledPcSet(c.d.db);
  const nextDisabled = !disabled.has(pc);
  await setPcDisabled(c.d.db, pc, nextDisabled, c.user.id);
  await audit(c.d.db, {
    user_id: c.user.id,
    user_name: c.user.name,
    action: nextDisabled ? "admin_pc_disable" : "admin_pc_enable",
    details: { pc },
  });
  let notice = nextDisabled ? `🔧 <b>ПК ${pc}</b> вимкнено для нових бронювань.` : `✅ <b>ПК ${pc}</b> повернено в роботу.`;
  let toast = nextDisabled ? `ПК ${pc} вимкнено` : `ПК ${pc} увімкнено`;
  if (nextDisabled) {
    const snap = await readSnapshot(c.d.sheet);
    const nowAt = nowMin(c.d);
    const affected = toEntries(snap.bookings, s.pcList).filter((e) => e.end > nowAt && e.pcs.includes(pc));
    if (affected.length) {
      const sample = affected
        .slice(0, 3)
        .map((e) => `${shortDayDate(e.date)} ${formatHHMM(e.start)} (${esc(e.name || "без імені")})`)
        .join(", ");
      notice += `\n\n⚠️ <b>Увага:</b> на ПК ${pc} є активні броні (${affected.length}): ${sample}. Відкрийте їх і пересадіть гостей на інші ПК.`;
      toast = `ПК ${pc} вимкнено (є активні броні: ${affected.length}!)`;
    }
  }
  await c.answer({ toast });
  return await showPcStatus(c, notice);
}

/* ───────────── ⚙️ Контакти та адреса клубу (редагування з адмін-панелі / групи) ───────────── */

const CONTACT_PROMPTS: Record<ClubContactField, { prompt: string; placeholder: string }> = {
  address: {
    prompt: "📍 Напишіть нову <b>адресу клубу</b> у відповідь на це повідомлення («-» — прибрати):",
    placeholder: "вул. Перемоги, 10",
  },
  mapsUrl: {
    prompt: "🗺 Надішліть <b>посилання на Google Maps</b> (<code>https://...</code>) у відповідь на це повідомлення («-» — прибрати):",
    placeholder: "https://maps.google.com/?q=...",
  },
  phone: {
    prompt: "📞 Напишіть <b>телефон клубу</b> у відповідь на це повідомлення («-» — прибрати):",
    placeholder: "+48 500 000 000",
  },
  adminContact: {
    prompt: "💬 Напишіть <b>@username або посилання t.me/...</b> поточного адміна у відповідь на це повідомлення («-» — прибрати):",
    placeholder: "@admin_username",
  },
};

const isContactField = (v: string | undefined): v is ClubContactField =>
  v === "address" || v === "mapsUrl" || v === "phone" || v === "adminContact";

async function showClubSettings(c: Ctx, notice = "") {
  const contact = await getClubContactInfo(c.d.db, c.d.env);
  const val = (s: string) => (s ? esc(s) : "<i>не вказано</i>");
  const lines = [
    "⚙️ <b>Контакти та адреса клубу</b>",
    "Ці дані одразу бачать клієнти в «📍 Адреса та графік», при замовленні понад 5 ПК та при скасуванні броні.",
    "",
    `📍 <b>Адреса:</b> ${val(contact.address)}`,
    `🗺 <b>Google Maps:</b> ${val(contact.mapsUrl)}`,
    `📞 <b>Телефон:</b> ${val(contact.phone)}`,
    `💬 <b>Адмін:</b> ${val(contact.adminUrl)}`,
    ...(notice ? ["", notice] : []),
  ];
  await show(
    c,
    lines.join("\n"),
    kb(
      [btn("📍 Адреса", "ap:cfge:address"), btn("🗺 Google Maps", "ap:cfge:mapsUrl")],
      [btn("📞 Телефон", "ap:cfge:phone"), btn("💬 Адмін", "ap:cfge:adminContact")],
      [HOME],
    ),
  );
}

/** Пряме відкриття налаштувань контактів (?start=cfg або /settings у ЛС). */
export async function sendAdminClubSettings(d: Deps, user: PanelUser) {
  await showClubSettings({ d, user, chatId: user.id, msgId: null, answer: async () => {} });
}

async function updateClubContactField(c: Ctx, field: ClubContactField, raw: string): Promise<string | null> {
  const clearing = raw === "-";
  let value = "";
  if (!clearing) {
    if (field === "mapsUrl") {
      if (!/^https?:\/\/\S+$/i.test(raw)) return "⚠️ Посилання на карту має починатися з <code>https://</code> або <code>http://</code>.";
      value = raw.slice(0, 300);
    } else if (field === "adminContact") {
      if (!clubContactInfo({ ADMIN_CONTACT: raw }).adminUrl) return "⚠️ Вкажіть <code>@username</code> або посилання <code>https://t.me/...</code>.";
      value = raw.slice(0, 120);
    } else if (field === "phone") {
      value = raw.slice(0, 40);
    } else {
      value = raw.slice(0, 120);
    }
  }
  await saveClubContactField(c.d.db, field, value);
  await audit(c.d.db, {
    user_id: c.user.id,
    user_name: c.user.name,
    action: "admin_club_config",
    details: { field, cleared: clearing },
  });
  return null;
}

/** Дії, які безпечно повторити кнопкою «🔄 Ще раз» (без подвійного запису чи подвійного повідомлення клієнту). */
const RETRYABLE = /^ap:(home|today|tomorrow|pcs|cfg|day:|cal|b:|e:|ed:|edc:|et:|ett:|ep:|help|health|adm$)/;

/** Кнопки адмін-панелі (ap:*, aw:*, ape:*, ad:*). Викликати лише для адміна (isAdminAsync) і лише в ЛС. */
export async function onAdminCallback(d: Deps, q: { data: string; chat_id: number; message_id: number }, user: PanelUser, answer: Answer): Promise<void> {
  const c: Ctx = { d, user, chatId: q.chat_id, msgId: q.message_id, answer };
  try {
    await route(c, q.data, q.message_id);
  } catch (err) {
    await friendlyError(c, err, RETRYABLE.test(q.data) ? q.data : null);
  }
}

async function route(c: Ctx, data: string, messageId: number): Promise<unknown> {
  const { d, user, answer } = c;
  const owner = isOwnerId(user.id, d.env);
  if (data.startsWith("aw:")) return await onWizardCallback(c, data);
  if (data.startsWith("ape:")) return await onEditPcsCallback(c, data);
  if (data.startsWith("ad:")) {
    if (!owner) return await answer({ toast: "Лише для власника" });
    return await onInviteDecision(c, data);
  }
  if (/^ap:(adm|ada|adc|adi|adr|adrx)\b/.test(data) || data === "ap:health") {
    if (!owner) return await answer({ toast: "Цей розділ — лише для власника клубу", alert: true });
    if (data === "ap:health") {
      await answer({ toast: "Перевіряю…" });
      return await showHealth(c);
    }
    return await onAdminsCallback(c, data);
  }

  const [, act, ...rest] = data.split(":");
  const arg = rest.join(":");
  switch (act) {
    case "noop":
      return await answer({});
    case "home":
      await answer({});
      return await showHome(c);
    case "help":
      await answer({});
      return await show(c, HELP_TEXT, kb([HOME]));
    case "today":
    case "tomorrow": {
      await answer({ toast: "Дивлюся в таблицю…" });
      const s = await loadSettings(d.sheet);
      const today = businessDay(s.schedule, nowMin(d));
      return await showDay(c, act === "today" ? today : today + 1);
    }
    case "pcs":
      await answer({});
      return await showPcStatus(c);
    case "pct":
      return await togglePcStatus(c, Number(arg));
    case "cfg":
      await answer({});
      return await showClubSettings(c);
    case "cfge": {
      if (!isContactField(arg)) return await answer({});
      await answer({});
      const cfg = CONTACT_PROMPTS[arg];
      return await askText(c, cfg.prompt, cfg.placeholder, `cfg:${arg}:${messageId}`, null);
    }
    case "day":
      await answer({ toast: "Дивлюся в таблицю…" });
      return await showDay(c, Number(arg));
    case "cal": {
      await answer({});
      const s = await loadSettings(d.sheet);
      const [y, m] = parseYm(rest, d);
      return await show(c, "📆 <b>Оберіть дату</b>", calendarKeyboard(y, m, businessDay(s.schedule, nowMin(d)), (day) => `ap:day:${day}`, (yy, mm) => `ap:cal:${yy}:${mm}`, [HOME]));
    }
    case "find":
      await answer({});
      return await askText(c, "🔎 Напишіть ім'я або телефон (можна частину) у відповідь на це повідомлення:", "Андрій або 501 234", "search", null);
    case "new":
    case "blk":
      await answer({});
      return await startWizard(c, act === "new" ? "new" : "block");
    case "b":
      await answer({});
      return await showCard(c, arg);
    case "m": {
      await answer({ toast: "Відкриваю…" });
      const [row, fp] = rest;
      return await openManual(c, Number(row), fp ?? "");
    }
    case "e":
      await answer({});
      return await showEditMenu(c, arg);
    case "ed":
      await answer({});
      return await showEditDate(c, arg);
    case "edc": {
      await answer({});
      const [id, ...ym] = rest;
      return await showEditDate(c, id!, parseYm(ym, d));
    }
    case "edd": {
      await answer({ toast: "Зберігаю…" });
      const [id, day] = rest;
      return await applyDate(c, id!, Number(day));
    }
    case "et":
      await answer({});
      return await showEditTime(c, arg);
    case "ett": {
      await answer({});
      const [id, t] = rest;
      return await showEditDuration(c, id!, Number(t));
    }
    case "etd": {
      await answer({ toast: "Зберігаю…" });
      const [id, t, min] = rest;
      const start = Number(t);
      const minutes = Number(min);
      return await applyChange(c, id!, "time", (cur) => ({ ...cur, ...intervalToBookingTime(start, start + minutes) }));
    }
    case "ep":
      await answer({});
      return await showEditPcs(c, arg);
    case "en":
    case "ec": {
      await answer({});
      const name = act === "en";
      return await askText(
        c,
        name ? "👤 Напишіть нове ім'я у відповідь на це повідомлення:" : "📞 Напишіть новий телефон або нік у відповідь на це повідомлення («-» — прибрати контакт):",
        name ? "Андрій" : "+48 501 234 567",
        `e:${name ? "name" : "contact"}:${messageId}`,
        arg,
      );
    }
    case "c":
      await answer({});
      return await confirmCancel(c, arg);
    case "cc":
      await answer({ toast: "Скасовую…" });
      return await doCancel(c, arg);
    case "y":
    case "w":
    case "n":
      await answer({ toast: act === "w" ? "Надсилаю клієнту…" : "Записую в таблицю…" });
      return await markAttendance(c, arg, act === "y" ? "came" : act === "w" ? "waiting" : "no_show");
    default:
      return await answer({});
  }
}
