// Повний шлях через grammY: публічна гілка (лише кнопка в ЛС) → адмін у ЛС (меню, «Бронь кнопками», картки)
// → рядок у (фейковій) таблиці → нагадування і зведення в закритий адмін-чат.
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Api } from "grammy";
import type { Update } from "grammy/types";
import { parseBookingRows } from "../src/bookings";
import { createBot } from "../src/bot";
import type { Env } from "../src/config";
import { resetTokenMemory } from "../src/google";
import { runCron, runPendingVerifications } from "../src/index";
import { BOOKINGS, SETTINGS, loadSettings } from "../src/sheet";
import { getCard } from "../src/store";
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
/** Останній текст картки (edit або send). */
const cardText = () => [...calls].reverse().find((c) => c.method === "editMessageText" || c.method === "sendMessage")!.payload.text as string;
const buttons = (c: Call) => (c.payload.reply_markup?.inline_keyboard ?? []).flat().map((b: any) => b.callback_data ?? b.url);
const sentTo = (chatId: number) => calls.filter((c) => c.method === "sendMessage" && c.payload.chat_id === chatId);

/** Власник прив'язує публічну гілку. */
async function bind() {
  await send("/start", { from: OWNER });
  await click(`bind|${THREAD}`, msgId, { from: OWNER });
  calls = [];
}

/** «➕ Бронь кнопками» в ЛС адміна: дата кнопкою → ПК → час → ім'я → контакт. Повертає { id, cardMsg }. */
async function newCard(pcs: string, time: string, name: string, contact = "-", date = FRI) {
  await dmClick("m:new", 1);
  const cardMsg = msgId;
  const id = (buttons(last("sendMessage"))[0] as string).split("|")[1]!;
  await dmClick(`nd:${date}|${id}`, cardMsg);
  for (const answer of [pcs, time, name, contact]) await dm(answer, { replyTo: msgId });
  return { id, cardMsg };
}

/** Записати бронь через картку в ЛС. */
async function savedCard(pcs: string, time: string, name: string, contact = "-") {
  const b = await newCard(pcs, time, name, contact);
  await dmClick(`s|${b.id}`, b.cardMsg);
  expect(cardText()).toContain("✅ Записано");
  return b;
}

const sheetRows = (to = 20) => parseBookingRows(google.read(`'${BOOKINGS}'!A10:U${to}`));

describe("публічна гілка: лише кнопка переходу в ЛС", () => {
  it("до прив'язки бот мовчить; не-власник не може прив'язати; власник закріплює повідомлення з URL-кнопкою", async () => {
    await send("пт пк 5 з 19 до 21 Олег tg");
    expect(calls).toEqual([]);

    await send("/start", { from: ADMIN });
    expect(last("sendMessage").payload.text).toContain("доступні лише в особистих повідомленнях");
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
    // Лише URL-кнопка в ЛС — жодних адмінських callback-кнопок.
    expect(menu.payload.reply_markup.inline_keyboard).toEqual([[{ text: "📅 Забронювати ПК", url: DM_LINK }]]);
    expect(last("pinChatMessage").payload.message_id).toBe(msgId);
  });

  it("повторний /start оновлює те саме закріплене повідомлення (URL-кнопка), нового не надсилає", async () => {
    await bind();
    await send("/start", { from: OWNER });
    const edit = last("editMessageText");
    expect(edit.payload.text).toContain("Бронювання ПК");
    expect(buttons(edit)).toEqual([DM_LINK]);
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

  it("в адмін-чаті публічну гілку прив'язати не можна", async () => {
    await send("/start", { from: OWNER, chat: adminChat, thread: null });
    expect(last("sendMessage").payload.text).toContain("закритий адмін-чат");
    expect(buttons(last("sendMessage"))).toEqual([]);
    // Навіть підроблене натискання «Так».
    await click("bind|0", 1, { from: OWNER, chat: adminChat, thread: null });
    expect(toasts().at(-1)).toBe("Тут гілку прив'язати не можна");
    calls = [];
    await send("/start", { from: OWNER });
    expect(last("sendMessage").payload.text).toContain("Прив'язати цю гілку"); // прив'язки так і не з'явилось
  });
});

describe("адмін у ЛС: меню і картки броні", () => {
  beforeEach(bind);

  it("/admin у ЛС — адмін-меню з 6 кнопками; не-адміну — відмова без даних", async () => {
    await dm("/admin");
    const menu = last("sendMessage");
    expect(menu.payload.chat_id).toBe(ADMIN);
    expect(menu.payload.text).toContain("Адмін-меню");
    expect(buttons(menu)).toEqual(["m:today", "m:tomorrow", "m:free", "m:search", "m:new", SHEET_URL]);

    for (const cmd of ["/admin", "/log"]) {
      calls = [];
      await dm(cmd, { from: NON_ADMIN });
      expect(last("sendMessage").payload.text).toContain("лише адміністраторам");
    }
  });

  it("📅 Сьогодні / Завтра і 🟢 Вільні зараз — у ЛС адміна", async () => {
    await dmClick("m:today", 1);
    expect(last("sendMessage").payload.chat_id).toBe(ADMIN);
    expect(last("sendMessage").payload.text).toContain("Сьогодні · чт 19.11</b> (12:00–06:00) — 0 бронювань");
    await dmClick("m:tomorrow", 1);
    expect(last("sendMessage").payload.text).toContain("18:00–20:00 · ПК 14 · Андрій · +48 501 234 567");
    await dmClick("m:free", 1);
    expect(last("sendMessage").payload.text).toContain("🟢 <b>Вільні зараз</b> · чт 19.11 16:00");
    expect(last("sendMessage").payload.text).toContain("• ПК 1–29 — до закриття (06:00)");
    expect(calls.some((c) => c.payload.chat_id === CHAT)).toBe(false);
  });

  it("🔎 Пошук: запит → reply у ЛС → результат; запит і відповідь прибрано", async () => {
    await dmClick("m:search", 1);
    const prompt = last("sendMessage");
    expect(prompt.payload).toMatchObject({ chat_id: ADMIN, reply_markup: { force_reply: true, selective: true } });
    const promptId = msgId;
    await dm("андр", { replyTo: promptId });
    expect(last("sendMessage").payload.chat_id).toBe(ADMIN);
    expect(last("sendMessage").payload.text).toContain("🔎 <b>Пошук «андр»</b>");
    expect(last("sendMessage").payload.text).toContain("пт 20.11 18:00–20:00 · ПК 14 · Андрій");
    expect(calls.filter((c) => c.method === "deleteMessage").map((c) => c.payload.message_id)).toEqual([promptId, promptId + 1]);
  });

  it("текст адміна в ЛС без reply — клієнтське меню, а не адмінська картка; reply не-адміна на запит — теж", async () => {
    await dm("пт пк 5 з 19 до 21 Олег tg");
    expect(last("sendMessage").payload.text).toContain("Користуйтесь кнопками меню");
    expect(calls.some((c) => String(c.payload.text).includes("Нова бронь"))).toBe(false);

    await dmClick("m:search", 1);
    const promptId = msgId;
    calls = [];
    await dm("андр", { from: NON_ADMIN, replyTo: promptId });
    expect(last("sendMessage").payload.text).toContain("Користуйтесь кнопками меню");
    expect(calls.some((c) => String(c.payload.text).includes("Андрій"))).toBe(false);
  });

  it("➕ Бронь кнопками → картка → ✅ → рядок у таблиці → статус K; повторне ✅ не пише вдруге", async () => {
    await dmClick("m:new", 1);
    const card = last("sendMessage");
    expect(card.payload.chat_id).toBe(ADMIN);
    expect(buttons(card).slice(0, 2).map((b: string) => b.split("|")[0])).toEqual([`nd:${THU}`, `nd:${FRI}`]);
    expect(card.payload.reply_markup.inline_keyboard[0].map((b: any) => b.text)).toEqual(["Сьогодні", "Завтра", "Сб 21.11"]);
    calls = [];

    const { id, cardMsg } = await newCard("5", "19-21", "Олег", "+48 600 111 222");
    expect(calls.filter((c) => c.method === "sendMessage").every((c) => c.payload.chat_id === ADMIN)).toBe(true);
    const text = cardText();
    expect(text).toContain("📅 Пт 20.11.2026");
    expect(text).toContain("💻 ПК 5 · Regular");
    expect(text).toContain("🕒 19:00 – 21:00 · 2 год");
    expect(text).toContain("👤 Олег · +48 600 111 222");
    expect(text).toContain("✅ Вільно");
    expect(buttons(last("editMessageText"))).toEqual([`s|${id}`, `e|${id}`, `c|${id}`]);

    await dmClick(`s|${id}`, cardMsg);
    expect(sheetRows().find((r) => r.botId === id)).toMatchObject({ row: 11, date: FRI, pcB: 5, pcC: null, from: 1140, to: 1260, name: "Олег", contact: "+48 600 111 222" });
    expect(cardText()).toContain("✅ Записано · рядок 11 · статус таблиці: ✓ OK · записав Сеня");
    expect(buttons(last("editMessageText"))).toEqual([`e|${id}`, `d|${id}`, SHEET_URL]);
    expect((await getCard(env.DB, id))!.verify_pending).toBe(0);

    await dmClick(`s|${id}`, cardMsg);
    expect(toasts().at(-1)).toBe("Картку вже оброблено");
    expect(sheetRows().filter((r) => r.botId === id)).toHaveLength(1);
  });

  it("нічна бронь до 02:00 і група ПК 12–17 — один рядок B=12, C=17", async () => {
    const { id, cardMsg } = await newCard("12-17", "22-2", "Дмитро", "tg");
    expect(cardText()).toContain("💻 ПК 12–17 (6 ПК) · Regular");
    expect(cardText()).toContain("🕒 22:00 – 02:00 (до сб) · 4 год");
    expect(cardText()).toContain("✅ Вільно");
    await dmClick(`s|${id}`, cardMsg);
    expect(sheetRows().find((r) => r.botId === id)).toMatchObject({ pcB: 12, pcC: 17 });
  });

  it("несуміжні ПК — кілька рядків з одним ID; 🗑 очищає всі", async () => {
    const { id, cardMsg } = await newCard("1, 3, 20", "15-17", "Ян", "tg");
    expect(cardText()).toContain("💻 ПК 1, 3, 20 (3 ПК)");
    await dmClick(`s|${id}`, cardMsg);
    expect(sheetRows().filter((r) => r.botId === id).map((r) => r.pcB)).toEqual([1, 3, 20]);
    expect(cardText()).toContain("рядок 11, 12, 13");

    await dmClick(`d|${id}`, cardMsg);
    expect(buttons(last("editMessageReplyMarkup"))).toEqual([`D|${id}`, `b|${id}`]);
    await dmClick(`D|${id}`, cardMsg);
    expect(sheetRows().filter((r) => r.botId === id)).toEqual([]);
    expect(cardText()).toContain("🗑 Скасовано · Сеня, 19.11 16:00");
    expect(google.get(BOOKINGS, 10, 5)).toBe("Андрій"); // чужий рядок не чіпали
  });

  it("впритул (20–22 після 18–20 на тому ж ПК) — не накладка", async () => {
    await newCard("14", "20-22", "Ліна", "tg");
    expect(cardText()).toContain("✅ Вільно");
  });

  it("накладка: з ким і які ПК; лише «попри накладку» з підтвердженням", async () => {
    const { id, cardMsg } = await newCard("13-15", "19-21", "Олег", "tg");
    expect(cardText()).toContain("ПК 14 зайнятий: Андрій 18:00–20:00");
    expect(buttons(last("editMessageText"))).toEqual([`w|${id}`, `e|${id}`, `c|${id}`]);

    await dmClick(`s|${id}`, cardMsg); // прямого «Записати» немає — навіть підроблене натискання перевіряється
    expect(google.calls.some((c) => c.url.includes("batchUpdate"))).toBe(false);
    expect(cardText()).toContain("Таблиця змінилась — перевірте ще раз");

    await dmClick(`w|${id}`, cardMsg);
    expect(buttons(last("editMessageReplyMarkup"))).toEqual([`f|${id}`, `b|${id}`]);
    await dmClick(`f|${id}`, cardMsg);
    expect(sheetRows().find((r) => r.botId === id)).toMatchObject({ pcB: 13, pcC: 15 });
  });

  it("поза годинами і в минулому — попередження", async () => {
    await newCard("3", "10-12", "Іра", "tg");
    expect(cardText()).toContain("⏰ Поза годинами роботи (пт 12:00–06:00)");
    await newCard("2", "12-13", "Ліна", "tg", THU);
    expect(cardText()).toContain("🕓 Цей час уже минув");
  });

  it("«Інша дата» і помилка в кроці — перепитує", async () => {
    await dmClick("m:new", 1);
    const cardMsg = msgId;
    const id = buttons(last("sendMessage"))[0].split("|")[1];
    await dmClick(`nd:x|${id}`, cardMsg);
    await dm("25.11", { replyTo: msgId });
    expect(last("editMessageText").payload.text).toContain("📅 Ср 25.11.2026");
    await dm("сорок", { replyTo: msgId });
    expect(last("sendMessage").payload.text).toContain("не зрозумів ПК");
  });

  it("✏️ Змінити записану бронь: інший ПК → той самий рядок, той самий ID", async () => {
    const { id, cardMsg } = await savedCard("5", "19-21", "Олег", "tg");
    await dmClick(`e|${id}`, cardMsg);
    expect(cardText()).toContain("✏️ <b>Зміна броні</b>");
    await dmClick(`p:pcs|${id}`, cardMsg);
    await dm("6-7", { replyTo: msgId });
    expect(cardText()).toContain("💻 ПК 6–7 (2 ПК)");
    expect(buttons(last("editMessageText"))).toEqual([`s|${id}`, `e|${id}`, `u|${id}`]);
    await dmClick(`s|${id}`, cardMsg);
    expect(sheetRows().filter((r) => r.botId === id)).toMatchObject([{ row: 11, pcB: 6, pcC: 7 }]);
    expect(cardText()).toContain("📌 <b>Бронь</b>");
  });

  it("❌ Відміна чернетки — без запису", async () => {
    const { id, cardMsg } = await newCard("5", "19-21", "Олег", "tg");
    await dmClick(`c|${id}`, cardMsg);
    expect(cardText()).toContain("❌ <b>Відмінено</b>");
    expect(last("editMessageText").payload.reply_markup.inline_keyboard).toEqual([]);
    expect(google.calls.some((c) => c.url.includes("batchUpdate"))).toBe(false);
  });

  it("статус таблиці розходиться з ботом — показуємо обидва", async () => {
    google.statusFor = () => "⚠ НАКЛАДКА: ПК вже зайнятий";
    const { id, cardMsg } = await newCard("5", "19-21", "Олег", "tg");
    await dmClick(`s|${id}`, cardMsg);
    expect(cardText()).toContain("статус таблиці: ⚠ НАКЛАДКА: ПК вже зайнятий");
    expect(cardText()).toContain("❗ Перевірка бота (все гаразд) і таблиці розходяться");
  });

  it("не встигли перечитати K — дочитує Cron", async () => {
    const { id, cardMsg } = await newCard("5", "19-21", "Олег", "tg");
    deadline = Date.now() + 2_000; // бюджету на перечитування немає
    await dmClick(`s|${id}`, cardMsg);
    expect(cardText()).toContain("статус таблиці: ⏳ перевіряю…");
    expect((await getCard(env.DB, id))!.verify_pending).toBe(1);

    const api = new Api(env.BOT_TOKEN);
    const telegram: string[] = [];
    api.config.use(async (_prev, method) => {
      telegram.push(method);
      return { ok: true, result: true } as any;
    });
    expect(await runPendingVerifications(env, Date.now() + 30_000, { api, fetch: google.fetch })).toBe(1);
    expect((await getCard(env.DB, id))!).toMatchObject({ k_status: "✓ OK", verify_pending: 0 });
    expect(telegram).toEqual(["editMessageText"]);
  });

  /** Людина вручну видалила рядки броні в таблиці. */
  function deleteRowsManually(id: string) {
    for (const r of sheetRows(40).filter((x) => x.botId === id)) {
      for (let c = 0; c <= 20; c++) google.set(BOOKINGS, r.row, c, "");
    }
  }

  it("✏️ на записаній: рядок видалили вручну → кажемо про це; ➕ Записати заново — той самий ID", async () => {
    const { id, cardMsg } = await savedCard("5", "19-21", "Олег", "tg");
    deleteRowsManually(id);
    await dmClick(`e|${id}`, cardMsg);
    expect(cardText()).toContain("❗ У таблиці цієї броні вже немає — схоже, рядок видалили вручну");
    expect(buttons(last("editMessageText"))).toEqual([`R|${id}`, `X|${id}`]);

    await dmClick(`R|${id}`, cardMsg);
    expect(cardText()).toContain("📝 <b>Нова бронь</b>");
    expect(cardText()).toContain("✅ Вільно");
    await dmClick(`s|${id}`, cardMsg);
    expect(sheetRows().filter((r) => r.botId === id)).toHaveLength(1);
  });

  it("✖️ Закрити картку, якщо броні в таблиці немає", async () => {
    const { id, cardMsg } = await savedCard("5", "19-21", "Олег", "tg");
    deleteRowsManually(id);
    await dmClick(`e|${id}`, cardMsg);
    await dmClick(`X|${id}`, cardMsg);
    expect(cardText()).toContain("Картку закрито: броні в таблиці немає");
    expect(last("editMessageText").payload.reply_markup.inline_keyboard).toEqual([]);
  });

  it("💾 Зберегти зміни, а рядок тим часом видалили — не падаємо, кажемо", async () => {
    const { id, cardMsg } = await savedCard("5", "19-21", "Олег", "tg");
    await dmClick(`e|${id}`, cardMsg);
    await dmClick(`p:name|${id}`, cardMsg);
    await dm("Олег Петренко", { replyTo: msgId });
    deleteRowsManually(id);
    await dmClick(`s|${id}`, cardMsg);
    expect(cardText()).toContain("❗ У таблиці цієї броні вже немає");
    expect(buttons(last("editMessageText"))).toEqual([`R|${id}`, `X|${id}`]);
    expect(sheetRows().filter((r) => r.botId === id)).toEqual([]);
  });

  it("🗑, а рядок уже видалили вручну — картка закривається з поясненням", async () => {
    const { id, cardMsg } = await savedCard("5", "19-21", "Олег", "tg");
    deleteRowsManually(id);
    await dmClick(`d|${id}`, cardMsg);
    await dmClick(`D|${id}`, cardMsg);
    expect(cardText()).toContain("🗑 Скасовано · Сеня");
    expect(cardText()).toContain("У таблиці цієї броні вже не було — рядок видалили вручну");
  });

  it("✏️ на записаній: бронь змінили в таблиці вручну і пересортували — беремо актуальні дані за ID", async () => {
    const { id, cardMsg } = await savedCard("5", "19-21", "Олег", "tg");
    // Хтось вручну змінив «До» на 22:00 і пересортував: бронь переїхала з рядка 11 у рядок 25.
    for (let c = 0; c <= 20; c++) {
      const v = google.get(BOOKINGS, 11, c);
      google.set(BOOKINGS, 11, c, "");
      if (v !== undefined) google.set(BOOKINGS, 25, c, v);
    }
    google.set(BOOKINGS, 25, 4, 22 / 24);
    await dmClick(`e|${id}`, cardMsg);
    expect(cardText()).toContain("🕒 19:00 – 22:00 · 3 год");
    expect(cardText()).toContain("У таблиці бронь змінили вручну");
    await dmClick(`p:pcs|${id}`, cardMsg);
    await dm("6", { replyTo: msgId });
    await dmClick(`s|${id}`, cardMsg);
    expect(sheetRows(30).filter((r) => r.botId === id)).toMatchObject([{ row: 25, pcB: 6, to: 22 * 60 }]);
  });

  it("не-адмін у ЛС не може викликати адмін-меню, картки чи відмітки", async () => {
    const { id, cardMsg } = await newCard("5", "19-21", "Олег", "tg");
    for (const data of ["m:today", "m:new", `s|${id}`, "a:y|1"]) {
      calls = [];
      await dmClick(data, data.startsWith("s|") ? cardMsg : 1, { from: NON_ADMIN });
      expect(toasts()).toEqual(["Немає доступу."]);
      expect(calls.some((c) => c.method === "sendMessage" || c.method === "editMessageText")).toBe(false);
    }
    expect(google.calls.some((c) => c.url.includes("batchUpdate"))).toBe(false);
  });
});

describe("Google не відповідає — нічого не зависає", () => {
  beforeEach(bind);

  it("бронь кнопками: картка з помилкою і [🔄 Перевірити ще раз]; після відновлення — звичайна картка", async () => {
    await loadSettings({ db: env.DB, sheetId: "SHEET", saKey: rawKey, fetch: google.fetch }); // налаштування в кеші
    await dmClick("m:new", 1);
    const cardMsg = msgId;
    const id = (buttons(last("sendMessage"))[0] as string).split("|")[1]!;
    await dmClick(`nd:${FRI}|${id}`, cardMsg);
    for (const answer of ["5", "19-21", "Олег"]) await dm(answer, { replyTo: msgId });
    google.failReads = true;
    await dm("tg", { replyTo: msgId });
    expect(cardText()).toContain("❗ Не вдалося прочитати таблицю (Google Sheets 503");
    const [retry, cancel] = buttons(last("editMessageText")) as string[];
    expect(retry).toBe(`k|${id}`);
    expect(cancel).toBe(`c|${id}`);

    google.failReads = false;
    await dmClick(retry!, cardMsg);
    expect(cardText()).toContain("✅ Вільно");
    expect(cardText()).not.toContain("❗");
  });

  it("меню: зрозуміле повідомлення замість тиші", async () => {
    google.failReads = true;
    await dmClick("m:today", 1);
    expect(last("sendMessage").payload.text).toContain("❗ Не вдалося прочитати таблицю");
  });

  it("✏️ на записаній картці: помилка в картці, кнопки на місці", async () => {
    const { id, cardMsg } = await savedCard("5", "19-21", "Олег", "tg");
    google.failReads = true;
    await dmClick(`e|${id}`, cardMsg);
    expect(cardText()).toContain("❗ Не вдалося: Google Sheets 503");
    expect(buttons(last("editMessageText"))[0]).toBe(`e|${id}`);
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
    expect(buttons(reminder!).map((b: string) => b.split("|")[0])).toEqual(["a:y", "a:n"]);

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

  it("[✅ Прийшов] в адмін-чаті → примітка в таблиці і в повідомленні; [❌ Не прийшов] — замінює відмітку", async () => {
    await cronAt("2026-11-20T16:30:00Z");
    const reminder = last("sendMessage");
    const reminderMsg = msgId;
    const [came, noShow] = buttons(reminder) as string[];
    const inAdminChat = { chat: adminChat, thread: null };

    await click(came!, reminderMsg, inAdminChat);
    expect(google.get(BOOKINGS, 10, 7)).toBe("✅ прийшов (Сеня 16:00)");
    expect(last("editMessageText").payload).toMatchObject({ chat_id: ADMIN_CHAT });
    expect(last("editMessageText").payload.text).toContain("✅ Прийшов — відмітив Сеня, 19.11 16:00");
    expect(buttons(last("editMessageText"))).toEqual([came, noShow]); // можна передумати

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

  it("бронь бота: відмітка шукається за ID; рядок видалили — кажемо, а не падаємо", async () => {
    const { id } = await savedCard("5", "21-23", "Олег", "tg");
    calls = [];
    await cronAt("2026-11-20T19:30:00Z"); // 20:30
    const reminder = sentTo(ADMIN_CHAT).find((c) => String(c.payload.text).startsWith("⏰ Через 30 хв (21:00"))!;
    expect(reminder.payload.text).toBe("⏰ Через 30 хв (21:00–23:00): ПК 5 — Олег (tg)");
    const [came] = buttons(reminder) as string[];

    for (const r of sheetRows().filter((x) => x.botId === id)) for (let c = 0; c <= 20; c++) google.set(BOOKINGS, r.row, c, "");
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
    const { id, cardMsg } = await savedCard("5", "19-21", "Олег", "tg");
    await dmClick(`d|${id}`, cardMsg);
    await dmClick(`D|${id}`, cardMsg);
    await dmClick("m:today", 1);

    calls = [];
    await send("/log", { from: NON_ADMIN, chat: adminChat, thread: null });
    expect(calls).toEqual([]);
    await send("/log", { from: OWNER, chat: adminChat, thread: null });
    expect(last("sendMessage").payload.chat_id).toBe(ADMIN_CHAT);
    await dm("/log", { from: OWNER });
    const log = last("sendMessage").payload.text as string;
    expect(last("sendMessage").payload.chat_id).toBe(OWNER);
    expect(log).toContain("📜 <b>Останні дії</b>");
    for (const what of ["Власник · 🔗 прив'язав гілку", "Сеня · ➕ бронь кнопками", "Сеня · ✅ записав", "Сеня · 🗑 скасував бронь", "Сеня · 📅 сьогодні"]) {
      expect(log).toContain(what);
    }
    expect(log).toContain(`<code>${id}</code>`);
  });
});
