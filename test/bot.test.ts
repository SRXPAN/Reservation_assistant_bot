// Повний шлях через grammY: публічна гілка (лише кнопка в ЛС), закритий адмін-чат (панель, нагадування, зведення, /log).
// Адмін-панель у ЛС — у test/admin.test.ts, клієнт — у test/client.test.ts.
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Api } from "grammy";
import type { Update } from "grammy/types";
import { parseBookingRows } from "../src/bookings";
import { createBot } from "../src/bot";
import type { Env } from "../src/config";
import { resetTokenMemory } from "../src/google";
import { refreshPublicEntry, runCron } from "../src/index";
import { BOOKINGS, SETTINGS } from "../src/sheet";
import { dateToSerial } from "../src/time";
import { FakeGoogle, makeServiceAccountKey } from "./fakeSheets";
import { CLUB_HOURS_ROWS, PC_LIST, fakeD1, sheetRow } from "./helpers";

const OWNER = 1000;
const ADMIN = 2000;
const NON_ADMIN = 3000;
/** Публічна група клубу з гілкою «Reservation». */
const CHAT = -100500;
const THREAD = 7;
/** Окрема закрита група адміністраторів (ADMIN_CHAT_ID). */
const ADMIN_CHAT = -100777;
const BOT_ID = 42;
// Четвер 19.11.2026, 16:00 за Варшавою.
const NOW = new Date("2026-11-19T15:00:00Z");
const THU = dateToSerial(2026, 11, 19);
const FRI = THU + 1;
const SHEET_URL = "https://docs.google.com/spreadsheets/d/SHEET/edit";
const DM_LINK = "https://t.me/res_bot?start=book";
/** Кнопки мов у закріпленому повідомленні гілки. */
const LANG_LINKS = ["uk", "pl", "en", "ru"].map((l) => `https://t.me/res_bot?start=book_${l}`);

let rawKey: string;
beforeAll(async () => {
  rawKey = (await makeServiceAccountKey()).raw;
});

interface Call {
  method: string;
  payload: Record<string, any>;
}

let env: Env;
let google: FakeGoogle;
let calls: Call[];
let msgId: number;
let deadline: number;

beforeEach(() => {
  resetTokenMemory();
  google = new FakeGoogle();
  CLUB_HOURS_ROWS.forEach((r, i) => google.setRow(SETTINGS, 5 + i, r));
  PC_LIST.forEach((pc, i) => google.setRow(SETTINGS, 19 + i, [pc, pc === 18 || pc === 19 ? "Stream" : "Regular"]));
  google.set(SETTINGS, 15, 2, 12);
  google.set(BOOKINGS, 3, 5, dateToSerial(2026, 11, 16));
  google.setRow(BOOKINGS, 10, sheetRow({ date: FRI, b: 14, from: "18:00", to: "20:00", name: "Андрій", contact: "+48 501 234 567" }));
  env = {
    DB: fakeD1(),
    BOT_TOKEN: "1:test",
    WEBHOOK_SECRET: "s",
    GOOGLE_SA_KEY: rawKey,
    OWNER_ID: String(OWNER),
    ADMIN_IDS: String(ADMIN),
    ADMIN_CHAT_ID: String(ADMIN_CHAT),
    TZ: "Europe/Warsaw",
    SHEET_ID: "SHEET",
    BOT_INFO: JSON.stringify({ id: BOT_ID, is_bot: true, first_name: "Бот", username: "res_bot", can_join_groups: true, can_read_all_group_messages: true, supports_inline_queries: false }),
  };
  calls = [];
  msgId = 100;
  deadline = Date.now() + 60_000;
});

/** Фейковий Telegram: запам'ятовує виклики, sendMessage повертає новий message_id. */
function fakeTelegram(api: Api, opts: { failSend?: boolean } = {}) {
  api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, any> });
    if (opts.failSend && method === "sendMessage") return { ok: false, error_code: 429, description: "Too Many Requests" } as any;
    const chatId = (payload as any).chat_id ?? CHAT;
    const result =
      method === "sendMessage" ? { message_id: ++msgId, date: 0, chat: { id: chatId, type: chatId > 0 ? "private" : "supergroup" }, text: "" } : true;
    if (method === "sendMessage") calls.at(-1)!.payload._message_id = msgId;
    return { ok: true, result } as any;
  });
}

async function handle(update: Omit<Update, "update_id">) {
  const bot = createBot(env, { deadline, now: () => NOW, fetch: google.fetch });
  fakeTelegram(bot.api);
  await bot.handleUpdate({ update_id: 1, ...update } as Update);
}

const NAMES: Record<number, string> = { [OWNER]: "Власник", [ADMIN]: "Сеня", [NON_ADMIN]: "Гість" };
const user = (id: number) => ({ id, is_bot: false, first_name: NAMES[id] ?? "Хтось" });
const publicChat = { id: CHAT, type: "supergroup" as const, title: "Клуб", is_forum: true };
const adminChat = { id: ADMIN_CHAT, type: "supergroup" as const, title: "Адміни" };
const botFrom = { id: BOT_ID, is_bot: true, first_name: "Бот" };
const commandEntities = (text: string) => (text.startsWith("/") ? { entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }] } : {});

/** Повідомлення в групі (за замовчуванням — у публічній гілці від адміна). */
function send(text: string, opts: { from?: number; thread?: number | null; replyTo?: number; chat?: typeof publicChat | typeof adminChat } = {}) {
  const thread = opts.thread === undefined ? THREAD : opts.thread;
  const chat = opts.chat ?? publicChat;
  return handle({
    message: {
      message_id: ++msgId,
      date: 0,
      chat,
      from: user(opts.from ?? ADMIN),
      text,
      ...(thread ? { is_topic_message: true, message_thread_id: thread } : {}),
      ...commandEntities(text),
      ...(opts.replyTo ? { reply_to_message: { message_id: opts.replyTo, date: 0, chat, from: botFrom } } : {}),
    } as any,
  });
}

/** Натискання кнопки в групі (за замовчуванням — у публічній гілці від адміна). */
function click(data: string, messageId: number, opts: { from?: number; thread?: number | null; chat?: typeof publicChat | typeof adminChat } = {}) {
  const thread = opts.thread === undefined ? THREAD : opts.thread;
  return handle({
    callback_query: {
      id: "q",
      chat_instance: "c",
      from: user(opts.from ?? ADMIN),
      data,
      message: { message_id: messageId, date: 0, chat: opts.chat ?? publicChat, ...(thread ? { is_topic_message: true, message_thread_id: thread } : {}) },
    } as any,
  });
}

const pm = (id: number) => ({ id, type: "private" as const, first_name: NAMES[id] ?? "Хтось" });

/** Особисте повідомлення боту (за замовчуванням — від адміна). */
function dm(text: string, opts: { from?: number; replyTo?: number } = {}) {
  const from = opts.from ?? ADMIN;
  return handle({
    message: {
      message_id: ++msgId,
      date: 0,
      chat: pm(from),
      from: user(from),
      text,
      ...commandEntities(text),
      ...(opts.replyTo ? { reply_to_message: { message_id: opts.replyTo, date: 0, chat: pm(from), from: botFrom } } : {}),
    } as any,
  });
}

/** Натискання кнопки в ЛС (за замовчуванням — адмін). */
function dmClick(data: string, messageId: number, opts: { from?: number } = {}) {
  const from = opts.from ?? ADMIN;
  return handle({
    callback_query: { id: "q", chat_instance: "c", from: user(from), data, message: { message_id: messageId, date: 0, chat: pm(from) } } as any,
  });
}

const last = (method: string) => [...calls].reverse().find((c) => c.method === method)!;
const toasts = () => calls.filter((c) => c.method === "answerCallbackQuery").map((c) => c.payload.text);
const buttons = (c: Call) => (c.payload.reply_markup?.inline_keyboard ?? []).flat().map((b: any) => b.callback_data ?? b.url);
const sentTo = (chatId: number) => calls.filter((c) => c.method === "sendMessage" && c.payload.chat_id === chatId);

/** Власник прив'язує публічну гілку. */
async function bind() {
  await send("/start", { from: OWNER });
  await click(`bind|${THREAD}`, msgId, { from: OWNER });
  calls = [];
}

/** Бронь бота (з ID у колонці U) у пт 21:00–23:00 на ПК 5 — рядок 11. */
const OLEG = "R-oleg-000001";
const addOleg = () => google.setRow(BOOKINGS, 11, sheetRow({ date: FRI, b: 5, from: "21:00", to: "23:00", name: "Олег", contact: "tg", id: OLEG }));

const sheetRows = (to = 20) => parseBookingRows(google.read(`'${BOOKINGS}'!A10:U${to}`));

describe("публічна гілка: лише кнопка переходу в ЛС", () => {
  it("до прив'язки бот мовчить; не-власник не може прив'язати; власник закріплює повідомлення з URL-кнопкою", async () => {
    await send("пт пк 5 з 19 до 21 Олег tg");
    expect(calls).toEqual([]);

    await send("/start", { from: ADMIN });
    expect(last("sendMessage").payload.text).toContain("лише в особистих повідомленнях");
    expect(buttons(last("sendMessage"))).toEqual([DM_LINK]);

    // Власник пише анонімно від імені групи — Telegram підставляє службовий акаунт.
    calls = [];
    await send("/start", { from: 1087968824 });
    expect(last("sendMessage").payload.text).toContain("Ви пишете анонімно");

    await send("/start", { from: OWNER });
    expect(last("sendMessage").payload).toMatchObject({ message_thread_id: THREAD });
    expect(last("sendMessage").payload.text).toContain("Прив'язати цю гілку для бронювань?");

    await click(`bind|${THREAD}`, msgId, { from: ADMIN });
    expect(toasts()).toContain("Прив'язати гілку може лише власник");

    await click(`bind|${THREAD}`, msgId, { from: OWNER });
    expect(last("editMessageText").payload.text).toBe("✅ Гілку прив'язано. Тут — лише кнопка переходу в особисті повідомлення бота.");
    const menu = last("sendMessage");
    expect(menu.payload.message_thread_id).toBe(THREAD);
    expect(menu.payload.text).toContain("Бронювання ПК");
    expect(menu.payload.text).toContain("особистих повідомленнях");
    // Лише URL-кнопки в ЛС (по одній на мову) — жодних адмінських callback-кнопок.
    expect(menu.payload.reply_markup.inline_keyboard).toEqual([
      [
        { text: "🇺🇦 Забронювати ПК", url: LANG_LINKS[0] },
        { text: "🇵🇱 Zarezerwuj PC", url: LANG_LINKS[1] },
      ],
      [
        { text: "🇬🇧 Book a PC", url: LANG_LINKS[2] },
        { text: "🏳️ Забронировать ПК", url: LANG_LINKS[3] },
      ],
    ]);
    for (const phrase of ["Натисніть кнопку своєю мовою", "Kliknij przycisk", "Tap the button", "Нажмите кнопку"]) expect(menu.payload.text).toContain(phrase);
    expect(last("pinChatMessage").payload.message_id).toBe(msgId);
  });

  it("повторний /start оновлює те саме закріплене повідомлення (URL-кнопка), нового не надсилає", async () => {
    await bind();
    await send("/start", { from: OWNER });
    const edit = last("editMessageText");
    expect(edit.payload.text).toContain("Бронювання ПК");
    expect(buttons(edit)).toEqual(LANG_LINKS);
    expect(calls.some((c) => c.method === "sendMessage")).toBe(false);
  });

  it("після оновлення бота (/setup) закріплене повідомлення в гілці редагується на новий текст і кнопки мов; нічого нового не надсилається", async () => {
    const api = new Api(env.BOT_TOKEN);
    fakeTelegram(api);
    expect(await refreshPublicEntry(env, api, "res_bot")).toContain("не прив'язано");
    await bind();
    const pinned = (await env.DB.prepare("SELECT value FROM kv WHERE key = 'binding'").first<{ value: string }>())!;
    const { menu_message_id } = JSON.parse(pinned.value) as { menu_message_id: number };
    expect(await refreshPublicEntry(env, api, "res_bot")).toBe("оновлено");
    const edit = last("editMessageText");
    expect(edit.payload).toMatchObject({ chat_id: CHAT, message_id: menu_message_id });
    expect(edit.payload.text).toContain("Rezerwacja PC");
    expect(buttons(edit)).toEqual(LANG_LINKS);
    expect(calls.some((c) => c.method === "sendMessage")).toBe(false);
  });

  it("у гілці бот не реагує на звичайний текст і на бронь текстом (навіть від адміна) і не читає таблицю", async () => {
    await bind();
    google.calls = [];
    for (const from of [ADMIN, OWNER, NON_ADMIN]) {
      await send("Привіт, хто сьогодні на зміні?", { from });
      await send("пт пк 5 з 19 до 21 Олег +48 600 111 222", { from });
      await send("19-21", { from, replyTo: 101 }); // відповідь на повідомлення бота — теж ні
    }
    expect(calls).toEqual([]);
    expect(google.calls).toEqual([]);
    expect(sheetRows()).toHaveLength(1);
  });

  it("у гілці на команди і згадку — лише редирект у ЛС без жодних даних; /admin не показує меню навіть адміну", async () => {
    await bind();
    for (const [text, from] of [["/admin", ADMIN], ["/admin", NON_ADMIN], ["/book", NON_ADMIN], ["@res_bot є вільні пк?", NON_ADMIN]] as const) {
      calls = [];
      await send(text, { from });
      expect(calls).toHaveLength(1);
      const reply = last("sendMessage");
      expect(reply.payload).toMatchObject({ chat_id: CHAT, message_thread_id: THREAD });
      expect(reply.payload.text).toContain("лише в особистих повідомленнях");
      expect(reply.payload.text).not.toContain("Андрій");
      expect(buttons(reply)).toEqual([DM_LINK]);
    }
    // /log у публічній гілці — тиша (навіть для власника).
    calls = [];
    await send("/log", { from: OWNER });
    expect(calls).toEqual([]);
  });

  it("неприв'язана публічна група: /start, /book і @res_bot перенаправляють у DM; звичайна переписка — тиша", async () => {
    await bind();
    const pubChat = { id: -100999, type: "supergroup" as const, title: "Публічний чат" };
    for (const text of ["/start", "/book", "привіт @res_bot, є вільні пк?"]) {
      calls = [];
      await handle({ message: { message_id: ++msgId, date: 0, chat: pubChat, from: user(NON_ADMIN), text, ...commandEntities(text) } as any });
      const reply = last("sendMessage");
      expect(reply.payload.chat_id).toBe(-100999);
      expect(reply.payload.text).toContain("лише в особистих повідомленнях");
      expect(buttons(reply)).toEqual([DM_LINK]);
    }
    calls = [];
    await handle({ message: { message_id: ++msgId, date: 0, chat: pubChat, from: user(NON_ADMIN), text: "Хто піде в клуб?" } as any });
    expect(calls).toEqual([]);
  });

  it("кнопки зі старого меню, старих карток і відмітки a:* у гілці не працюють — навіть для адміна", async () => {
    await bind();
    for (const data of ["m:today", "m:search", "m:new", "s|R-x", "e|R-x", "a:y|1", "a:n|1"]) {
      calls = [];
      await click(data, 1, { from: ADMIN });
      expect(toasts()).toEqual(["Недоступно в цьому чаті."]);
      expect(calls.some((c) => c.method === "sendMessage" || c.method === "editMessageText")).toBe(false);
    }
    // Клієнтські c:* у групі — так само.
    calls = [];
    await click("c:book", 1, { from: NON_ADMIN });
    expect(toasts().at(-1)).toBe("Доступно лише в особистих повідомленнях.");
    expect(google.calls.some((c) => c.url.includes("batchUpdate"))).toBe(false);
  });

  it("/start власника в адмін-чаті — закріплена «Панель адміністратора» з кнопками-посиланнями, без персональних даних; публічну гілку там прив'язати не можна", async () => {
    await send("/start", { from: OWNER, chat: adminChat, thread: null });
    const panel = last("sendMessage");
    expect(panel.payload.chat_id).toBe(ADMIN_CHAT);
    expect(panel.payload.text).toContain("Панель адміністратора");
    expect(panel.payload.text).not.toContain("Андрій");
    expect(buttons(panel)).toEqual(["https://t.me/res_bot?start=admin", SHEET_URL, "https://t.me/res_bot?start=cfg"]);
    expect(last("pinChatMessage").payload).toMatchObject({ chat_id: ADMIN_CHAT, message_id: panel.payload._message_id });
    // Повторний /start оновлює ту саму панель.
    calls = [];
    await send("/start", { from: OWNER, chat: adminChat, thread: null });
    expect(last("editMessageText").payload).toMatchObject({ chat_id: ADMIN_CHAT, message_id: panel.payload._message_id });
    expect(calls.some((c) => c.method === "sendMessage")).toBe(false);
    // /settings в адмін-чаті показує контакти та кнопку переходу в налаштування.
    calls = [];
    await send("/settings", { from: ADMIN, chat: adminChat, thread: null });
    expect(last("sendMessage").payload.text).toContain("Контакти та адреса клубу");
    expect(buttons(last("sendMessage"))).toEqual(["https://t.me/res_bot?start=cfg"]);
    // Не-власник в адмін-чаті — лише редирект у ЛС.
    calls = [];
    await send("/start", { from: ADMIN, chat: adminChat, thread: null });
    expect(last("sendMessage").payload.text).toContain("лише в особистих повідомленнях");
    // Навіть підроблене натискання «Так».
    await click("bind|0", 1, { from: OWNER, chat: adminChat, thread: null });
    expect(toasts().at(-1)).toBe("Тут гілку прив'язати не можна");
    calls = [];
    await send("/start", { from: OWNER });
    expect(last("sendMessage").payload.text).toContain("Прив'язати цю гілку"); // прив'язки так і не з'явилось
  });
});

describe("закритий адмін-чат: нагадування і зведення (Cron)", () => {
  beforeEach(bind);

  const cronAt = (iso: string, opts: { failSend?: boolean } = {}) => {
    const api = new Api(env.BOT_TOKEN);
    fakeTelegram(api, opts);
    return runCron(env, { api, fetch: google.fetch, now: () => new Date(iso) });
  };
  const sentTexts = () => calls.filter((c) => c.method === "sendMessage").map((c) => c.payload.text as string);

  it("пт 17:30: зведення дня і нагадування — в ADMIN_CHAT_ID, а не в публічну гілку; повторний запуск — без дублів", async () => {
    const r = await cronAt("2026-11-20T16:30:00Z"); // 17:30 за Варшавою
    expect(r.reminders).toEqual({ sent: 2, failed: 0 });
    expect(sentTo(CHAT)).toEqual([]);
    const [summary, reminder] = sentTo(ADMIN_CHAT);
    expect(summary!.payload.message_thread_id).toBeUndefined();
    expect(summary!.payload.text).toContain("📅 <b>Сьогодні · пт 20.11</b> (12:00–06:00) — 1 бронювання");
    expect(summary!.payload.text).toContain("Зведення із запізненням (відкриття о 12:00)");
    expect(reminder!.payload.text).toBe("⏰ Через 30 хв (18:00–20:00): ПК 14 — Андрій (+48 501 234 567)");
    expect(buttons(reminder!).map((b: string) => b.split("|")[0])).toEqual(["a:y", "a:w", "a:n"]);

    calls = [];
    expect((await cronAt("2026-11-20T16:35:00Z")).reminders).toEqual({ sent: 0, failed: 0 });
    expect(sentTexts()).toEqual([]);
  });

  it("ADMIN_THREAD_ID: повідомлення йдуть у гілку адмін-чату, відмітки приймаються лише з неї", async () => {
    env.ADMIN_THREAD_ID = "55";
    await cronAt("2026-11-20T16:30:00Z");
    const reminder = sentTo(ADMIN_CHAT).at(-1)!;
    expect(reminder.payload.message_thread_id).toBe(55);
    const [came] = buttons(reminder) as string[];

    calls = [];
    await click(came!, reminder.payload._message_id, { chat: adminChat, thread: null }); // General адмін-чату
    expect(toasts()).toEqual(["Недоступно в цьому чаті."]);
    await click(came!, reminder.payload._message_id, { chat: adminChat, thread: 55 });
    expect(google.get(BOOKINGS, 10, 7)).toBe("✅ прийшов (Сеня 16:00)");
  });

  it("[✅ Прийшов] в адмін-чаті → примітка в таблиці і в повідомленні; [⏳ Очікуємо] і [❌ Не прийшов] — замінюють відмітку", async () => {
    await cronAt("2026-11-20T16:30:00Z");
    const reminder = last("sendMessage");
    const reminderMsg = msgId;
    const [came, waiting, noShow] = buttons(reminder) as string[];
    const inAdminChat = { chat: adminChat, thread: null };

    await click(came!, reminderMsg, inAdminChat);
    expect(google.get(BOOKINGS, 10, 7)).toBe("✅ прийшов (Сеня 16:00)");
    expect(last("editMessageText").payload).toMatchObject({ chat_id: ADMIN_CHAT });
    expect(last("editMessageText").payload.text).toContain("✅ Прийшов — відмітив Сеня, 19.11 16:00");
    expect(buttons(last("editMessageText"))).toEqual([came, waiting, noShow]); // можна передумати

    await click(waiting!, reminderMsg, inAdminChat);
    expect(google.get(BOOKINGS, 10, 7)).toBe("⏳ очікуємо (Сеня 16:00)");
    expect(last("editMessageText").payload.text).toContain("⏳ Очікуємо — відмітив Сеня, 19.11 16:00");

    await click(noShow!, reminderMsg, inAdminChat);
    expect(google.get(BOOKINGS, 10, 7)).toBe("❌ не прийшов (Сеня 16:00)");
    expect(google.calls.filter((c) => c.url.includes("batchUpdate")).at(-1)!.body.data).toEqual([
      { range: `'${BOOKINGS}'!H10`, values: [["❌ не прийшов (Сеня 16:00)"]] },
    ]);

    // Учасник адмін-чату без прав адміністратора бота — без доступу.
    calls = [];
    await click(came!, reminderMsg, { ...inAdminChat, from: NON_ADMIN });
    expect(toasts()).toEqual(["Немає доступу."]);
  });

  it("callback a:* з не-адмін-чату відхиляється, навіть з правильним ID нагадування", async () => {
    await cronAt("2026-11-20T16:30:00Z");
    const [came] = buttons(last("sendMessage")) as string[];
    const reminderMsg = msgId;
    for (const where of [{}, { chat: publicChat, thread: null }]) {
      calls = [];
      await click(came!, reminderMsg, where);
      expect(toasts()).toEqual(["Недоступно в цьому чаті."]);
    }
    expect(google.get(BOOKINGS, 10, 7)).toBeUndefined();
  });

  it("бронь бота: нагадування з кнопкою «Відкрити бронь»; відмітка шукається за ID; рядок видалили — кажемо, а не падаємо", async () => {
    addOleg();
    await cronAt("2026-11-20T19:30:00Z"); // 20:30
    const reminder = sentTo(ADMIN_CHAT).find((c) => String(c.payload.text).startsWith("⏰ Через 30 хв (21:00"))!;
    expect(reminder.payload.text).toBe("⏰ Через 30 хв (21:00–23:00): ПК 5 — Олег (tg)");
    const [came, , , open] = buttons(reminder) as string[];
    expect(open).toBe(`https://t.me/res_bot?start=bk_${OLEG}`);

    for (let c = 0; c <= 20; c++) google.set(BOOKINGS, 11, c, "");
    await click(came!, reminder.payload._message_id, { chat: adminChat, thread: null });
    expect(last("editMessageText").payload.text).toContain("❗ Броні в таблиці вже немає — відмітку не записано");
  });

  it("Telegram не прийняв повідомлення — ключ звільняється, наступний запуск надсилає", async () => {
    expect((await cronAt("2026-11-20T16:30:00Z", { failSend: true })).reminders).toEqual({ sent: 0, failed: 2 });
    calls = [];
    expect((await cronAt("2026-11-20T16:35:00Z")).reminders).toEqual({ sent: 2, failed: 0 });
    expect(sentTexts()[1]).toContain("⏰ Через 25 хв");
  });

  it("без ADMIN_CHAT_ID адмінських повідомлень немає — і в публічну гілку теж нічого", async () => {
    env.ADMIN_CHAT_ID = "";
    const r = await cronAt("2026-11-20T16:30:00Z");
    expect(r.reminders).toMatchObject({ sent: 0, failed: 0, skipped: expect.stringContaining("ADMIN_CHAT_ID") });
    expect(calls.filter((c) => c.method === "sendMessage")).toEqual([]);
  });

  it("журнал: /log у ЛС і в адмін-чаті — лише для адміністратора; хто, коли, що", async () => {
    addOleg();
    await dmClick(`ap:y:${OLEG}`, 1);
    await dmClick(`ap:cc:${OLEG}`, 1);

    calls = [];
    await send("/log", { from: NON_ADMIN, chat: adminChat, thread: null });
    expect(calls).toEqual([]);
    await send("/log", { from: OWNER, chat: adminChat, thread: null });
    expect(last("sendMessage").payload.chat_id).toBe(ADMIN_CHAT);
    await dm("/log", { from: OWNER });
    const log = last("sendMessage").payload.text as string;
    expect(last("sendMessage").payload.chat_id).toBe(OWNER);
    expect(log).toContain("📜 <b>Останні дії</b>");
    for (const what of ["Власник · 🔗 прив'язав гілку", "Сеня · ✅ відмітив «прийшов»", "Сеня · 🗑 скасував бронь"]) {
      expect(log).toContain(what);
    }
    expect(log).toContain(`<code>${OLEG}</code>`);
  });

  it("кнопки старого адмін-меню і старих карток у ЛС — «застаріла, відкрийте адмін-панель»", async () => {
    for (const data of ["m:today", "s|R-x", "nd:46346|R-x"]) {
      calls = [];
      await dmClick(data, 1);
      expect(toasts()).toEqual(["Ця кнопка застаріла. Відкрийте 🛠 Адмін-панель: /admin"]);
      expect(calls.some((c) => c.method === "sendMessage" || c.method === "editMessageText")).toBe(false);
    }
  });
});
