// Адмін-панель у ЛС: меню, списки, картки, зміна/скасування броней, блокування ПК, «Нова бронь»,
// «👥 Адміни» (контакти, запрошення, видалення), «✅ Перевірка налаштувань», посилання з адмін-чату.
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Update } from "grammy/types";
import { parseBookingRows, rowFingerprint } from "../src/bookings";
import { createBot } from "../src/bot";
import type { Env } from "../src/config";
import { resetTokenMemory } from "../src/google";
import { BOOKINGS, SETTINGS } from "../src/sheet";
import { getClientBooking, recentAudit, saveClientBooking } from "../src/store";
import { dateToSerial } from "../src/time";
import { FakeGoogle, makeServiceAccountKey } from "./fakeSheets";
import { CLUB_HOURS_ROWS, PC_LIST, fakeD1, sheetRow } from "./helpers";

const OWNER = 1000;
const ADMIN = 2000; // з ADMIN_IDS (налаштування)
const NEWBIE = 4000; // людина, яку додають в адміни
const NON_ADMIN = 3000;
const CLIENT = 5001;
const CHAT = -100500;
const THREAD = 7;
const ADMIN_CHAT = -100777;
const BOT_ID = 42;
// Четвер 19.11.2026, 16:00 за Варшавою.
const NOW = new Date("2026-11-19T15:00:00Z");
const THU = dateToSerial(2026, 11, 19);
const FRI = THU + 1;
const SAT = THU + 2;
const at = (day: number, h: number, m = 0) => day * 1440 + h * 60 + m;
const SHEET_URL = "https://docs.google.com/spreadsheets/d/SHEET/edit";
const OLEG = "R-oleg-000001";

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
/** Відповіді фейкового Telegram для окремих методів (getChatMember, getWebhookInfo…). */
let tg: Record<string, (payload: any) => unknown>;
/** Кому бот не може написати (людина ще не відкривала бота). */
let unreachable: Set<number>;

beforeEach(() => {
  resetTokenMemory();
  google = new FakeGoogle();
  CLUB_HOURS_ROWS.forEach((r, i) => google.setRow(SETTINGS, 5 + i, r));
  PC_LIST.forEach((pc, i) => google.setRow(SETTINGS, 19 + i, [pc, pc === 18 || pc === 19 ? "Stream" : "Regular"]));
  google.set(SETTINGS, 15, 2, 12);
  google.set(BOOKINGS, 3, 5, dateToSerial(2026, 11, 16));
  // Ручна бронь (без ID) і бронь бота (з ID).
  google.setRow(BOOKINGS, 10, sheetRow({ date: FRI, b: 14, from: "18:00", to: "20:00", name: "Андрій", contact: "+48 501 234 567" }));
  google.setRow(BOOKINGS, 11, sheetRow({ date: FRI, b: 5, from: "21:00", to: "23:00", name: "Олег", contact: "tg", id: OLEG }));
  env = {
    DB: fakeD1(),
    BOT_TOKEN: `${BOT_ID}:test`,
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
  tg = {};
  unreachable = new Set();
});

async function handle(update: Omit<Update, "update_id">, now: Date = NOW) {
  const bot = createBot(env, { deadline: Date.now() + 60_000, now: () => now, fetch: google.fetch });
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, any> });
    const chatId = (payload as any).chat_id;
    if (method === "sendMessage" && unreachable.has(chatId)) return { ok: false, error_code: 403, description: "Forbidden: bot can't initiate conversation with a user" } as any;
    const custom = tg[method];
    const result = custom
      ? custom(payload)
      : method === "sendMessage"
        ? { message_id: ++msgId, date: 0, chat: { id: chatId, type: chatId > 0 ? "private" : "supergroup" }, text: "" }
        : true;
    if (method === "sendMessage") calls.at(-1)!.payload._message_id = msgId;
    return { ok: true, result } as any;
  });
  await bot.handleUpdate({ update_id: 1, ...update } as Update);
}

const NAMES: Record<number, string> = { [OWNER]: "Власник", [ADMIN]: "Сеня", [NEWBIE]: "Іра", [NON_ADMIN]: "Гість", [CLIENT]: "Марія" };
const user = (id: number) => ({ id, is_bot: false, first_name: NAMES[id] ?? "Хтось" });
const pm = (id: number) => ({ id, type: "private" as const, first_name: NAMES[id] ?? "Хтось" });
const botFrom = { id: BOT_ID, is_bot: true, first_name: "Бот" };

function dm(text: string, opts: { from?: number; replyTo?: number; now?: Date } = {}) {
  const from = opts.from ?? ADMIN;
  const cmd = text.startsWith("/") ? { entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }] } : {};
  return handle(
    {
      message: {
        message_id: ++msgId,
        date: 0,
        chat: pm(from),
        from: user(from),
        text,
        ...cmd,
        ...(opts.replyTo ? { reply_to_message: { message_id: opts.replyTo, date: 0, chat: pm(from), from: botFrom } } : {}),
      } as any,
    },
    opts.now,
  );
}

/** Натискання в ЛС; за замовчуванням — на «панелі» з message_id 1 від адміна. */
function click(data: string, opts: { from?: number; msg?: number; chat?: any; thread?: number } = {}) {
  const from = opts.from ?? ADMIN;
  return handle({
    callback_query: {
      id: "q",
      chat_instance: "c",
      from: user(from),
      data,
      message: { message_id: opts.msg ?? 1, date: 0, chat: opts.chat ?? pm(from), ...(opts.thread ? { is_topic_message: true, message_thread_id: opts.thread } : {}) },
    } as any,
  });
}

const last = (method: string) => [...calls].reverse().find((c) => c.method === method)!;
const toasts = () => calls.filter((c) => c.method === "answerCallbackQuery").map((c) => c.payload.text);
/** Останній показаний екран (edit або send). */
const screen = () => [...calls].reverse().find((c) => c.method === "editMessageText" || c.method === "sendMessage")!;
const screenText = () => screen().payload.text as string;
const buttons = (c: Call = screen()) => (c.payload.reply_markup?.inline_keyboard ?? []).flat().map((b: any) => b.callback_data ?? b.url);
const sentTo = (chatId: number) => calls.filter((c) => c.method === "sendMessage" && c.payload.chat_id === chatId);
const rows = () => parseBookingRows(google.read(`'${BOOKINGS}'!A10:U40`));
const isAdminInDb = async (id: number) => (await env.DB.prepare("SELECT 1 FROM admins WHERE tg_id = ?1").bind(id).first()) !== null;

async function bindPublicThread() {
  const chat = { id: CHAT, type: "supergroup" as const, title: "Клуб", is_forum: true };
  await handle({ message: { message_id: ++msgId, date: 0, chat, from: user(OWNER), text: "/start", is_topic_message: true, message_thread_id: THREAD, entities: [{ type: "bot_command", offset: 0, length: 6 }] } as any });
  await handle({ callback_query: { id: "q", chat_instance: "c", from: user(OWNER), data: `bind|${THREAD}`, message: { message_id: msgId, date: 0, chat, is_topic_message: true, message_thread_id: THREAD } } as any });
}

/** Бронь клієнта: рядок у таблиці з ID + прив'язка в D1. */
async function clientBooking(row: number, id: string, b: Parameters<typeof sheetRow>[0]) {
  google.setRow(BOOKINGS, row, sheetRow({ ...b, id }));
  await saveClientBooking(env.DB, id, CLIENT);
}

describe("адмін-панель: меню, списки дня, картка броні", () => {
  it("/admin: меню з розділами; власнику — ще «Адміни» і «Перевірка налаштувань»; у /start адміна — кнопка панелі; не-адміну — відмова", async () => {
    await dm("/admin");
    const menu = last("sendMessage");
    expect(menu.payload.text).toContain("Адмін-панель");
    expect(buttons(menu)).toEqual(["ap:today", "ap:tomorrow", "ap:cal", "ap:find", "ap:new", "ap:blk", "ap:pcs", "ap:cfg", SHEET_URL, "ap:help"]);

    await dm("/admin", { from: OWNER });
    expect(buttons(last("sendMessage"))).toEqual(["ap:today", "ap:tomorrow", "ap:cal", "ap:find", "ap:new", "ap:blk", "ap:pcs", "ap:cfg", SHEET_URL, "ap:help", "ap:adm", "ap:health"]);

    await dm("/start");
    expect(buttons(last("sendMessage"))).toContain("ap:home");
    await dm("/start", { from: NON_ADMIN });
    expect(buttons(last("sendMessage"))).not.toContain("ap:home");

    await dm("/admin", { from: NON_ADMIN });
    expect(last("sendMessage").payload.text).toContain("лише адміністраторам");
    calls = [];
    await click("ap:home", { from: NON_ADMIN });
    expect(toasts()).toEqual(["Немає доступу."]);
    expect(calls.some((c) => c.method === "editMessageText" || c.method === "sendMessage")).toBe(false);
  });

  it("📅 Завтра: броні кнопками → картка з датою, часом, ПК, ім'ям, контактом, хто створив і статусом", async () => {
    await click("ap:tomorrow");
    expect(screen().method).toBe("editMessageText");
    expect(screenText()).toContain("Пт 20.11");
    expect(screenText()).toContain("2 бронювання");
    const fp = rowFingerprint(rows().find((r) => r.row === 10)!);
    expect(buttons()).toEqual([`ap:m:10:${fp}`, `ap:b:${OLEG}`, `ap:day:${THU}`, `ap:day:${SAT}`, "ap:cal", "ap:home"]);
    expect(screen().payload.reply_markup.inline_keyboard[1][0].text).toBe("📝 21:00–23:00 · ПК 5 · Олег");

    await click(`ap:b:${OLEG}`);
    const card = screenText();
    for (const part of ["📅 Пт 20.11.2026", "🕒 21:00 – 23:00 · 2 год", "💻 ПК 5 · Regular", "👤 Олег", "📞 tg", "🧾 Створено: вручну в таблиці", "🚶 Прихід: ще не відмічено"]) {
      expect(card).toContain(part);
    }
    expect(buttons()).toEqual([`ap:e:${OLEG}`, `ap:c:${OLEG}`, `ap:y:${OLEG}`, `ap:w:${OLEG}`, `ap:n:${OLEG}`, `ap:day:${FRI}`, "ap:home"]);
  });

  it("ручна бронь без ID: відкриття дає їй ID у колонці U (за відбитком, навіть якщо рядок пересунули)", async () => {
    const fp = rowFingerprint(rows().find((r) => r.row === 10)!);
    // Таблицю пересортували: рядок Андрія переїхав у 15-й.
    for (let c = 0; c <= 20; c++) {
      const v = google.get(BOOKINGS, 10, c);
      google.set(BOOKINGS, 10, c, "");
      if (v !== undefined) google.set(BOOKINGS, 15, c, v);
    }
    await click(`ap:m:10:${fp}`);
    const id = rows().find((r) => r.row === 15)!.botId;
    expect(id).toMatch(/^R-/);
    expect(screenText()).toContain("👤 Андрій");
    expect(buttons()).toContain(`ap:c:${id}`);

    // Рядок змінили — стара кнопка не відкриває чужу бронь.
    await click(`ap:m:10:${fp}`);
    expect(rows().filter((r) => r.botId)).toHaveLength(2); // нічого нового
  });

  it("📆 Інша дата: календар місяця, гортання і вибір дня", async () => {
    await click("ap:cal");
    expect(buttons()).toContain("ap:cal:2026:10");
    expect(buttons()).toContain("ap:cal:2026:12");
    expect(buttons()).toContain(`ap:day:${dateToSerial(2026, 11, 25)}`);
    expect(screen().payload.reply_markup.inline_keyboard[0][1].text).toBe("Листопад 2026");
    await click("ap:cal:2026:12");
    expect(buttons()).toContain(`ap:day:${dateToSerial(2026, 12, 1)}`);
    await click(`ap:day:${FRI}`);
    expect(screenText()).toContain("Пт 20.11");
  });

  it("🔎 Знайти бронь: запит → відповідь (reply) → результати кнопками; запит і відповідь прибрано; reply не-адміна ігнорується", async () => {
    await click("ap:find");
    const prompt = last("sendMessage");
    expect(prompt.payload.reply_markup).toMatchObject({ force_reply: true });
    const promptId = msgId;

    calls = [];
    await dm("андр", { replyTo: promptId });
    expect(screenText()).toContain("Пошук «андр»");
    expect(screenText()).toContain("знайдено 1");
    expect(buttons()[0]).toMatch(/^ap:m:10:/);
    expect(calls.filter((c) => c.method === "deleteMessage").map((c) => c.payload.message_id)).toEqual([promptId, promptId + 1]);

    // Не-адмін відповідає на запит бота — це не пошук, а звичайне клієнтське меню.
    await click("ap:find");
    await dm("андр", { from: NON_ADMIN, replyTo: msgId });
    expect(last("sendMessage").payload.text).toContain("Користуйтесь кнопками меню");

    await click("ap:find");
    await dm("501 234", { replyTo: msgId });
    expect(screenText()).toContain("знайдено 1");
  });

  it("✅ Прийшов / ❌ Не прийшов з картки — примітка в таблиці і в картці", async () => {
    await click(`ap:y:${OLEG}`);
    expect(google.get(BOOKINGS, 11, 7)).toBe("✅ прийшов (Сеня 16:00)");
    expect(screenText()).toContain("✅ Відмічено: прийшов.");
    expect(screenText()).toContain("🚶 Прихід: ✅ прийшов (Сеня 16:00)");
    await click(`ap:n:${OLEG}`);
    expect(google.get(BOOKINGS, 11, 7)).toBe("❌ не прийшов (Сеня 16:00)");
  });

  it("ℹ️ Як це працює — коротка інструкція", async () => {
    await click("ap:help");
    const lines = screenText().split("\n");
    expect(lines[0]).toContain("Як це працює");
    expect(lines.length).toBeLessThanOrEqual(10);
    expect(buttons()).toEqual(["ap:home"]);
  });

  it("таблиця недоступна — зрозуміле повідомлення з «🔄 Ще раз», без технічних подробиць", async () => {
    google.failReads = true;
    await click("ap:tomorrow");
    expect(screenText()).toBe("⚠️ Таблиця зараз недоступна. Спробуйте за хвилину.");
    expect(buttons()).toEqual(["ap:tomorrow", "ap:home"]);
    google.failReads = false;
    await click("ap:tomorrow");
    expect(screenText()).toContain("2 бронювання");
  });
});

describe("зміна броні з перевіркою накладок", () => {
  it("час: зайнятий час не пропонується; якщо його зайняли в мить зміни — не зберігає і каже з ким; вільний — той самий рядок і ID", async () => {
    google.setRow(BOOKINGS, 12, sheetRow({ date: FRI, b: 5, from: "18:00", to: "20:00", name: "Ліна" }));
    await click(`ap:et:${OLEG}`);
    expect(buttons()).not.toContain(`ap:ett:${OLEG}:${at(FRI, 19)}`);
    expect(buttons()).toContain(`ap:ett:${OLEG}:${at(FRI, 20)}`);

    // Натиснули на вже показаний час, а його тим часом зайняли.
    await click(`ap:etd:${OLEG}:${at(FRI, 19)}:120`);
    expect(screenText()).toContain("Не збережено: на цей час ці ПК уже зайняті");
    expect(screenText()).toContain("• ПК 5: Ліна 18:00–20:00");
    expect(rows().find((r) => r.botId === OLEG)).toMatchObject({ row: 11, from: 21 * 60, to: 23 * 60 });

    await click(`ap:ett:${OLEG}:${at(FRI, 20)}`);
    expect(buttons()).toContain(`ap:etd:${OLEG}:${at(FRI, 20)}:120`);
    await click(`ap:etd:${OLEG}:${at(FRI, 20)}:120`);
    expect(screenText()).toContain("✅ Збережено.");
    expect(screenText()).toContain("🕒 20:00 – 22:00 · 2 год");
    expect(rows().filter((r) => r.botId === OLEG)).toMatchObject([{ row: 11, pcB: 5, from: 20 * 60, to: 22 * 60, name: "Олег" }]);
    expect((await recentAudit(env.DB)).map((a) => a.action)).toContain("admin_edit");
  });

  it("дата і ПК броні клієнта: ті самі рядки, клієнту — повідомлення з новими даними; зайнятий ПК вибрати не можна", async () => {
    await clientBooking(12, "R-client-1", { date: FRI, b: 3, from: "12:00", to: "13:00", name: "Марія", contact: "+48 111 222 333" });
    await click("ap:ed:R-client-1");
    expect(buttons()).toContain(`ap:edd:R-client-1:${SAT}`);
    await click(`ap:edd:R-client-1:${SAT}`);
    expect(rows().find((r) => r.botId === "R-client-1")).toMatchObject({ row: 12, date: SAT, from: 12 * 60 });
    const told = sentTo(CLIENT).at(-1)!;
    expect(told.payload.text).toContain("Адміністратор змінив вашу бронь");
    expect(told.payload.text).toContain("📅 Дата: Пт 20.11.2026 → Сб 21.11.2026");
    expect(told.payload.text).toContain("Сб 21.11.2026");
    expect(screenText()).toContain("Клієнту надіслано повідомлення");

    // ПК 4 в сб о 12:00 зайнятий — у виборі його немає.
    google.setRow(BOOKINGS, 13, sheetRow({ date: SAT, b: 4, from: "11:00", to: "14:00", name: "Зайнято" }));
    await click("ap:ep:R-client-1", { msg: 50 });
    expect(buttons()).not.toContain("ape:pc:4");
    expect(buttons()).toContain("ape:pc:6");
    await click("ape:pc:4", { msg: 50 });
    expect(toasts().at(-1)).toBe("Цей ПК зайнятий");
    await click("ape:pc:6", { msg: 50 });
    await click("ape:pc:3", { msg: 50 });
    await click("ape:pcok", { msg: 50 });
    expect(rows().filter((r) => r.botId === "R-client-1")).toMatchObject([{ row: 12, pcB: 6, pcC: null }]);
    expect(sentTo(CLIENT).at(-1)!.payload.text).toContain("💻 ПК: ПК 3 → ПК 6");
  });

  it("ім'я і контакт — відповіддю (reply) на запит; картка оновлюється в тому ж повідомленні", async () => {
    await click(`ap:en:${OLEG}`, { msg: 77 });
    expect(last("sendMessage").payload.reply_markup).toMatchObject({ force_reply: true });
    await dm("Олег Петренко", { replyTo: msgId });
    expect(google.get(BOOKINGS, 11, 5)).toBe("Олег Петренко");
    expect(last("editMessageText").payload).toMatchObject({ message_id: 77 });
    expect(last("editMessageText").payload.text).toContain("👤 Олег Петренко");

    await click(`ap:ec:${OLEG}`, { msg: 77 });
    await dm("-", { replyTo: msgId });
    expect(google.get(BOOKINGS, 11, 6)).toBeUndefined();
    expect(last("editMessageText").payload.text).toContain("📞 —");
  });
});

describe("скасування броні адміністратором", () => {
  it("бронь клієнта: підтвердження → рядок очищено, статус cancelled, клієнту повідомлення, ліміт клієнта звільнився", async () => {
    await clientBooking(12, "R-c1", { date: FRI, b: 3, from: "12:00", to: "13:00", name: "Марія", contact: "+48 111" });
    await clientBooking(13, "R-c2", { date: FRI, b: 4, from: "12:00", to: "13:00", name: "Марія", contact: "+48 111" });
    await click("c:book", { from: CLIENT });
    expect(screenText()).toContain("Досягнуто ліміт бронювань");

    await click("ap:c:R-c1");
    expect(screenText()).toContain("Скасувати бронь?");
    expect(screenText()).toContain("клієнт отримає повідомлення");
    expect(buttons()).toEqual(["ap:cc:R-c1", "ap:b:R-c1"]);
    expect(rows().some((r) => r.botId === "R-c1")).toBe(true); // ще нічого не скасовано

    await click("ap:cc:R-c1");
    expect(rows().some((r) => r.botId === "R-c1")).toBe(false);
    expect(google.get(BOOKINGS, 12, 5)).toBeUndefined();
    expect(await getClientBooking(env.DB, "R-c1")).toMatchObject({ status: "cancelled" });
    expect(sentTo(CLIENT).at(-1)!.payload.text).toContain("Вашу бронь скасовано адміністратором");
    expect(screenText()).toContain("Бронь скасовано.");
    expect((await recentAudit(env.DB)).map((a) => a.action)).toContain("admin_cancel");

    await click("c:book", { from: CLIENT });
    expect(screenText()).toContain("Оберіть дату");
  });

  it("бронь, якої вже немає, — зрозуміле повідомлення", async () => {
    await click("ap:cc:R-nope");
    expect(screenText()).toContain("Цієї броні вже немає в таблиці");
  });
});

describe("➕ Нова бронь і 🚫 Заблокувати ПК/час (майстер кнопками)", () => {
  const W = 500; // повідомлення майстра

  it("➕ Нова бронь: дата → зона → кількість → час → тривалість → ім'я → контакт → запис з позначкою «адмін», без клієнта", async () => {
    await click("ap:new", { msg: W });
    expect(screenText()).toContain("Нова бронь");
    expect(buttons()).toContain(`aw:d:${FRI}`);
    await click(`aw:d:${FRI}`, { msg: W });
    expect(buttons()).toEqual(expect.arrayContaining(["aw:z:0", "aw:z:1"]));
    await click("aw:z:0", { msg: W });
    expect(buttons()).toEqual(expect.arrayContaining(["aw:n:1", "aw:n:8", "aw:pick"]));
    await click("aw:n:2", { msg: W });
    expect(buttons()).toContain(`aw:t:${at(FRI, 19, 30)}`); // крок 30 хв
    await click(`aw:t:${at(FRI, 19)}`, { msg: W });
    await click("aw:dur:120", { msg: W });
    expect(last("sendMessage").payload.reply_markup).toMatchObject({ force_reply: true });
    await dm("Іван", { replyTo: msgId });
    expect(last("sendMessage").payload.text).toContain("телефон або нік");
    await dm("+48 600 700 800", { replyTo: msgId });
    expect(last("editMessageText").payload).toMatchObject({ message_id: W });
    expect(last("editMessageText").payload.text).toContain("👤 Іван");
    expect(buttons(last("editMessageText"))).toEqual(["aw:ok", "aw:back", "aw:cancel"]);

    await click("aw:ok", { msg: W });
    const mine = rows().filter((r) => r.name === "Іван");
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ date: FRI, from: 19 * 60, to: 21 * 60, contact: "+48 600 700 800", note: "адмін (Сеня)" });
    expect(mine[0]!.botId).toMatch(/^R-/);
    expect(await getClientBooking(env.DB, mine[0]!.botId)).toBeNull();
    expect(screenText()).toContain("✅ Бронь записано.");
    expect(screenText()).toContain("🧾 Створено: адміністратором");

    // Повторне натискання на стару форму — нічого не пише вдруге.
    await click("aw:ok", { msg: W });
    expect(toasts().at(-1)).toBe("Ця форма застаріла. Почніть заново з головного меню.");
    expect(rows().filter((r) => r.name === "Іван")).toHaveLength(1);
  });

  it("🚫 Блок Stream (усі ПК зони) у пт 19:00–22:00: рядок «Блок» у таблиці, клієнт цього часу не бачить", async () => {
    await click("ap:blk", { msg: W });
    expect(screenText()).toContain("Заблокувати ПК/час");
    await click(`aw:d:${FRI}`, { msg: W });
    await click("aw:z:1", { msg: W }); // Stream: ПК 18, 19
    expect(buttons()).toContain("aw:all");
    await click("aw:all", { msg: W });
    await click("aw:pcok", { msg: W });
    await click(`aw:t:${at(FRI, 19)}`, { msg: W });
    expect(buttons()).toContain("aw:dur:180");
    await click("aw:dur:180", { msg: W });
    expect(buttons()).toEqual(["aw:ok", "aw:back", "aw:cancel"]);
    await click("aw:ok", { msg: W });

    const block = rows().find((r) => r.name === "🚫 Блок")!;
    expect(block).toMatchObject({ date: FRI, pcB: 18, pcC: 19, from: 19 * 60, to: 22 * 60, contact: "", note: "Блок (Сеня)" });
    expect(screenText()).toContain("ПК заблоковано");
    expect(buttons()).toContain(`ap:c:${block.botId}`); // «Зняти блок»

    // Клієнт: Stream, 1 ПК — 19:00, 20:00, 21:00 недоступні; 18:00 (18–19) і 22:00 — так.
    await click("c:book", { from: CLIENT, msg: 600 });
    await click(`c:d:${FRI}`, { from: CLIENT, msg: 600 });
    await click("c:z:1", { from: CLIENT, msg: 600 });
    await click("c:n:1", { from: CLIENT, msg: 600 });
    const slots = buttons();
    for (const h of [19, 20, 21]) expect(slots).not.toContain(`c:t:${at(FRI, h)}`);
    expect(slots).toContain(`c:t:${at(FRI, 18)}`);
    expect(slots).toContain(`c:t:${at(FRI, 22)}`);

    // У списку дня — позначка 🚫.
    await click("ap:tomorrow");
    expect(screen().payload.reply_markup.inline_keyboard.flat().some((b: any) => b.text.startsWith("🚫 19:00–22:00"))).toBe(true);
  });

  it("❌ Скасувати в майстрі — назад у головне меню, нічого не записано", async () => {
    await click("ap:new", { msg: W });
    await click(`aw:d:${FRI}`, { msg: W });
    await click("aw:cancel", { msg: W });
    expect(screenText()).toContain("Адмін-панель");
    expect(rows()).toHaveLength(2);
  });
});

describe("👥 Адміни (лише власник)", () => {
  it("не-власник не відкриє «Адміни» і «Перевірку налаштувань» і не підтвердить запит", async () => {
    for (const data of ["ap:adm", "ap:ada", "ap:adc", "ap:adi", `ap:adrx:${NEWBIE}`, "ap:health"]) {
      calls = [];
      await click(data);
      expect(toasts()).toEqual(["Цей розділ — лише для власника клубу"]);
      expect(calls.some((c) => c.method === "editMessageText" || c.method === "sendMessage")).toBe(false);
    }
    await click("ad:y:sometoken");
    expect(toasts().at(-1)).toBe("Лише для власника");
  });

  it("з контактів: власник обирає людину → вона адмін, отримує повідомлення і /admin у меню; список показує її", async () => {
    await click("ap:adc", { from: OWNER });
    const pick = last("sendMessage");
    expect(pick.payload.reply_markup.keyboard[0][0]).toMatchObject({ request_users: { request_id: 1, max_quantity: 1, user_is_bot: false } });

    // Не-власник надсилає users_shared — ігнорується.
    await handle({ message: { message_id: ++msgId, date: 0, chat: pm(ADMIN), from: user(ADMIN), users_shared: { request_id: 1, users: [{ user_id: NEWBIE, first_name: "Іра" }] } } as any });
    expect(await isAdminInDb(NEWBIE)).toBe(false);

    calls = [];
    await handle({ message: { message_id: ++msgId, date: 0, chat: pm(OWNER), from: user(OWNER), users_shared: { request_id: 1, users: [{ user_id: NEWBIE, first_name: "Іра" }] } } as any });
    expect(await isAdminInDb(NEWBIE)).toBe(true);
    expect(sentTo(NEWBIE)[0]!.payload.text).toContain("Вас додано до адміністраторів клубу");
    expect(calls.find((c) => c.method === "setMyCommands")!.payload).toMatchObject({ scope: { type: "chat", chat_id: NEWBIE } });
    const note = sentTo(OWNER)[0]!;
    expect(note.payload.text).toContain("Іра тепер адміністратор");
    expect(note.payload.reply_markup).toEqual({ remove_keyboard: true });
    expect(sentTo(OWNER)[1]!.payload.text).toContain("• Іра — з ");
    expect((await recentAudit(env.DB)).find((a) => a.action === "admin_add")!.details).toContain(String(NEWBIE));

    await dm("/admin", { from: NEWBIE });
    expect(last("sendMessage").payload.text).toContain("Адмін-панель");
  });

  it("людина ще не відкривала бота — власник отримує посилання на панель", async () => {
    unreachable.add(NEWBIE);
    await handle({ message: { message_id: ++msgId, date: 0, chat: pm(OWNER), from: user(OWNER), users_shared: { request_id: 1, users: [{ user_id: NEWBIE, first_name: "Іра" }] } } as any });
    expect(await isAdminInDb(NEWBIE)).toBe(true);
    expect(sentTo(OWNER)[0]!.payload.text).toContain("Написати Іра не вдалося");
    expect(sentTo(OWNER)[0]!.payload.text).toContain("https://t.me/res_bot?start=admin");
  });

  it("видалення з підтвердженням: людина одразу втрачає доступ до панелі, кнопок в адмін-чаті та /log", async () => {
    await handle({ message: { message_id: ++msgId, date: 0, chat: pm(OWNER), from: user(OWNER), users_shared: { request_id: 1, users: [{ user_id: NEWBIE, first_name: "Іра" }] } } as any });
    await click("ap:home", { from: NEWBIE });
    expect(screenText()).toContain("Адмін-панель");

    await click("ap:adm", { from: OWNER });
    expect(buttons()).toContain(`ap:adr:${NEWBIE}`);
    await click(`ap:adr:${NEWBIE}`, { from: OWNER });
    expect(screenText()).toContain("Видалити <b>Іра</b> з адмінів?");
    expect(await isAdminInDb(NEWBIE)).toBe(true); // ще ні
    await click(`ap:adrx:${NEWBIE}`, { from: OWNER });
    expect(await isAdminInDb(NEWBIE)).toBe(false);
    expect(sentTo(NEWBIE).at(-1)!.payload.text).toContain("Вас видалено з адміністраторів");
    expect(calls.some((c) => c.method === "deleteMyCommands" && c.payload.scope.chat_id === NEWBIE)).toBe(true);
    expect(screenText()).toContain("Іра більше не адміністратор");

    calls = [];
    await click("ap:home", { from: NEWBIE });
    await click(`ap:b:${OLEG}`, { from: NEWBIE });
    await click("a:y|1", { from: NEWBIE, chat: { id: ADMIN_CHAT, type: "supergroup", title: "Адміни" } });
    expect(toasts()).toEqual(["Немає доступу.", "Немає доступу.", "Немає доступу."]);
    await dm("/log", { from: NEWBIE });
    expect(last("sendMessage").payload.text).toContain("лише адміністраторам");
    await dm("/admin", { from: NEWBIE });
    expect(last("sendMessage").payload.text).toContain("лише адміністраторам");
  });

  it("власника видалити не можна; адміна з налаштувань — лише там; у списку вони без кнопки 🗑", async () => {
    await click("ap:adm", { from: OWNER });
    expect(screenText()).toContain("👑 ID 1000 — власник");
    expect(screenText()).toContain("🔒 ID 2000 — задано в налаштуваннях бота");
    expect(buttons()).toEqual(["ap:ada", "ap:home"]);
    await click(`ap:adrx:${OWNER}`, { from: OWNER });
    expect(toasts().at(-1)).toBe("Власника видалити не можна");
    await click(`ap:adrx:${ADMIN}`, { from: OWNER });
    expect(toasts().at(-1)).toContain("задано в налаштуваннях бота");
    await dm("/admin");
    expect(last("sendMessage").payload.text).toContain("Адмін-панель");
  });

  it("запрошення за посиланням: власник створює → людина натискає «Стати адміністратором» → власник «Так» → адмін; посилання одноразове", async () => {
    await click("ap:adi", { from: OWNER });
    const link = /https:\/\/t\.me\/res_bot\?start=adm_([A-Za-z0-9_-]+)/.exec(screenText())!;
    expect(link).toBeTruthy();
    expect(screenText()).toContain("одноразове і діє 24 години");
    const token = link[1]!;

    await dm(`/start adm_${token}`, { from: NEWBIE });
    expect(last("sendMessage").payload.text).toContain("Вас запрошують стати адміністратором");
    expect(buttons(last("sendMessage"))).toEqual([`inv:${token}`]);

    await click(`inv:${token}`, { from: NEWBIE, msg: 70 });
    expect(last("editMessageText").payload.text).toContain("Запит надіслано власнику");
    const ask = sentTo(OWNER).at(-1)!;
    expect(ask.payload.text).toContain("Іра");
    expect(buttons(ask)).toEqual([`ad:y:${token}`, `ad:n:${token}`]);
    expect(await isAdminInDb(NEWBIE)).toBe(false); // ще не підтверджено

    // Хтось інший з тим самим посиланням — уже використано.
    await dm(`/start adm_${token}`, { from: NON_ADMIN });
    expect(last("sendMessage").payload.text).toContain("вже використано");
    await click(`inv:${token}`, { from: NON_ADMIN, msg: 71 });
    expect(last("editMessageText").payload.text).toContain("вже використано");

    await click(`ad:y:${token}`, { from: OWNER });
    expect(await isAdminInDb(NEWBIE)).toBe(true);
    expect(sentTo(NEWBIE).at(-1)!.payload.text).toContain("Вас додано до адміністраторів клубу");
    expect(screenText()).toContain("Іра тепер адміністратор");
    await click(`ad:y:${token}`, { from: OWNER });
    expect(toasts().at(-1)).toBe("Цей запит уже оброблено");
  });

  it("запрошення: «Ні» — не адмін; протерміноване і вигадане посилання не працюють", async () => {
    await click("ap:adi", { from: OWNER });
    const token = /start=adm_([A-Za-z0-9_-]+)/.exec(screenText())![1]!;
    await click(`inv:${token}`, { from: NEWBIE, msg: 70 });
    await click(`ad:n:${token}`, { from: OWNER });
    expect(await isAdminInDb(NEWBIE)).toBe(false);
    expect(sentTo(NEWBIE).at(-1)!.payload.text).toContain("відхилив");

    await click("ap:adi", { from: OWNER });
    const token2 = /start=adm_([A-Za-z0-9_-]+)/.exec(screenText())![1]!;
    const later = new Date(NOW.getTime() + 25 * 60 * 60 * 1000);
    await dm(`/start adm_${token2}`, { from: NEWBIE, now: later });
    expect(last("sendMessage").payload.text).toContain("Термін дії посилання минув");
    await dm("/start adm_vygadanyi-token", { from: NEWBIE });
    expect(last("sendMessage").payload.text).toContain("посилання недійсне");
  });
});

describe("✅ Перевірка налаштувань (власник)", () => {
  it("усе налаштовано — усі пункти зелені", async () => {
    await bindPublicThread();
    tg.getChatMember = () => ({ status: "administrator", can_pin_messages: true, can_delete_messages: true, user: botFrom });
    tg.getWebhookInfo = () => ({ url: "https://bot.example/webhook", has_custom_certificate: false, pending_update_count: 0 });
    await click("ap:health", { from: OWNER });
    const text = screenText();
    expect(text).toContain("Усе гаразд");
    expect(text.match(/🟢/g)).toHaveLength(5);
    expect(text).not.toContain("🔴");
    expect(buttons()).toEqual(["ap:health", "ap:home"]);
  });

  it("проблеми — червоні пункти з підказками простими словами, без технічних помилок", async () => {
    google.failReads = true;
    tg.getChatMember = () => ({ status: "member", user: botFrom });
    tg.getWebhookInfo = () => ({ url: "", has_custom_certificate: false, pending_update_count: 0 });
    await click("ap:health", { from: OWNER });
    const text = screenText();
    expect(text).toContain("Потрібно виправити: 4");
    expect(text).toContain("🔴 Бот не може відкрити таблицю");
    expect(text).toContain("«Поділитися»");
    expect(text).toContain("bot@test.iam.gserviceaccount.com");
    expect(text).toContain("🔴 Бот є в адмін-чаті, але не адміністратор");
    expect(text).toContain("🔴 Публічну гілку «Reservation» не підключено");
    expect(text).toContain("напишіть /start");
    expect(text).toContain("🔴 Бот не підключений до Telegram");
    expect(text).toContain("🟢 База даних бота оновлена");
    expect(text).not.toMatch(/503|Error|Google Sheets/);
  });

  it("бракує прав у групі з гілкою — підказує, які саме права ввімкнути", async () => {
    await bindPublicThread();
    tg.getChatMember = (p) => (p.chat_id === CHAT ? { status: "administrator", can_pin_messages: true, can_delete_messages: false, user: botFrom } : { status: "administrator", user: botFrom });
    tg.getWebhookInfo = () => ({ url: "https://bot.example/webhook", pending_update_count: 0 });
    await click("ap:health", { from: OWNER });
    expect(screenText()).toContain("🔴 Боту бракує прав у групі: «Видаляти повідомлення»");
  });
});

describe("сповіщення в адмін-чаті з кнопкою «Відкрити бронь»", () => {
  it("нова бронь клієнта → в адмін-чат з кнопкою; адмін відкриває посилання → картка; не-адміну — звичайне меню без даних", async () => {
    const W = 700;
    const c = { from: CLIENT, msg: W };
    await click("c:book", c);
    await click(`c:d:${FRI}`, c);
    await click("c:z:0", c);
    await click("c:n:1", c);
    await click(`c:t:${at(FRI, 19)}`, c);
    await click("c:dur:60", c);
    await click("c:nm:tg", c);
    await click("c:ct:phone", c);
    await dm("+48 777 888 999", { from: CLIENT });
    await click("c:ok", c);
    const note = sentTo(ADMIN_CHAT).find((m) => String(m.payload.text).includes("Нова бронь від клієнта"))!;
    const id = rows().find((r) => r.name === "Марія")!.botId;
    expect(buttons(note)).toEqual([`https://t.me/res_bot?start=bk_${id}`]);

    calls = [];
    await dm(`/start bk_${id}`);
    expect(last("sendMessage").payload.chat_id).toBe(ADMIN);
    expect(last("sendMessage").payload.text).toContain("🧾 Створено: клієнтом через бот");
    expect(last("sendMessage").payload.text).toContain("+48 777 888 999");

    calls = [];
    await dm(`/start bk_${id}`, { from: NON_ADMIN });
    expect(last("sendMessage").payload.text).toContain("Вітаємо в комп'ютерному клубі");
    expect(calls.some((m) => String(m.payload.text).includes("777"))).toBe(false);

    await dm(`/start day_${FRI}`);
    expect(last("sendMessage").payload.text).toContain("Пт 20.11");
    await dm("/start admin");
    expect(last("sendMessage").payload.text).toContain("Адмін-панель");
    await dm("/start admin", { from: NON_ADMIN });
    expect(last("sendMessage").payload.text).toContain("Вітаємо в комп'ютерному клубі");
  });
});

describe("вільні ПК зараз, вимкнені ПК і контакти при скасуванні", () => {
  it("⏳ Очікуємо з картки броні клієнта — пише примітку, нагадує клієнту в ЛС і логує", async () => {
    await clientBooking(12, "R-wait-1", { date: FRI, b: 3, from: "19:00", to: "21:00", name: "Марія" });
    await click("ap:w:R-wait-1");
    expect(google.get(BOOKINGS, 12, 7)).toBe("⏳ очікуємо (Сеня 16:00)");
    expect(screenText()).toContain("⏳ Відмічено: очікуємо. Клієнту надіслано нагадування в ЛС.");
    expect(screenText()).toContain("🚶 Прихід: ⏳ очікуємо (Сеня 16:00)");
    const msg = sentTo(CLIENT).at(-1)!;
    expect(msg.payload.text).toContain("Ми чекаємо на вас у клубі");
    expect(buttons(msg)).toEqual(["c:rem:ok:R-wait-1", "c:rem:can:R-wait-1"]);
    expect((await recentAudit(env.DB)).some((a) => a.action === "waiting")).toBe(true);
  });

  it("🔧 Статус ПК: вимкнення ПК з активною бронню дає попередження та виключає ПК з нової броні/редагування", async () => {
    await click("ap:pcs");
    expect(screenText()).toContain("Статус ПК");
    await click("ap:pct:5");
    expect(toasts().at(-1)).toContain("ПК 5 вимкнено (є активні броні");
    expect(screenText()).toContain("Увага:</b> на ПК 5 є активні броні");

    // У новому бронюванні «➕ Нова бронь» ПК 5 недоступний
    await click("ap:new", { msg: 300 });
    await click(`aw:d:${SAT}`, { msg: 300 });
    await click("aw:z:0", { msg: 300 });
    await click("aw:pick", { msg: 300 });
    expect(buttons()).not.toContain("aw:pc:5");

    // Повернути ПК 5 в роботу
    await click("ap:pct:5", { msg: 301 });
    expect(toasts().at(-1)).toBe("ПК 5 увімкнено");
    expect(screenText()).toContain("<b>ПК 5</b> повернено в роботу");
  });

  it("скасування броні клієнта з ADMIN_CONTACT додає кнопку «Написати адміну», а при збої доставки не каже «надіслано»", async () => {
    env.ADMIN_CONTACT = "@club_adm";
    await clientBooking(12, "R-cancel-1", { date: SAT, b: 3, from: "14:00", to: "16:00", name: "Тарас" });
    await click("ap:cc:R-cancel-1");
    expect(buttons(sentTo(CLIENT).at(-1)!)).toEqual(["c:my", "https://t.me/club_adm"]);
    expect(screenText()).toContain("Клієнту надіслано повідомлення");

    await clientBooking(13, "R-cancel-2", { date: SAT, b: 4, from: "14:00", to: "16:00", name: "Оля" });
    unreachable.add(CLIENT);
    await click("ap:cc:R-cancel-2", { msg: 55 });
    expect(screenText()).toContain("Бронь скасовано.");
    expect(screenText()).not.toContain("Клієнту надіслано повідомлення");
  });

  it("⚙️ Контакти клубу: адмін змінює адресу, карту, телефон та @admin, а клієнт бачить нові дані одразу", async () => {
    env.CLUB_ADDRESS = "Стара адреса";
    await click("ap:cfg", { msg: 77 });
    expect(screenText()).toContain("Стара адреса");

    // Редагуємо адресу
    await click("ap:cfge:address", { msg: 77 });
    await dm("Нова адреса, 25", { replyTo: msgId });
    expect(screenText()).toContain("Контакти клубу оновлено");
    expect(screenText()).toContain("Нова адреса, 25");

    // Некоректний URL карти відхиляється, валідний зберігається
    await click("ap:cfge:mapsUrl", { msg: 77 });
    await dm("ftp://bad-url", { replyTo: msgId });
    expect(screenText()).toContain("починатися з <code>https://</code>");
    await click("ap:cfge:mapsUrl", { msg: 77 });
    await dm("https://maps.google.com/?q=50.45,30.52", { replyTo: msgId });

    // Новий телефон і новий адмін
    await click("ap:cfge:phone", { msg: 77 });
    await dm("+48 999 888 777", { replyTo: msgId });
    await click("ap:cfge:adminContact", { msg: 77 });
    await dm("@new_admin", { replyTo: msgId });

    // Клієнт у ЛС бачить оновлені дані
    await click("c:info", { from: NON_ADMIN, msg: 700 });
    expect(screenText()).toContain("Нова адреса, 25");
    expect(screenText()).toContain("+48 999 888 777");
    expect(buttons()).toContain("https://maps.google.com/?q=50.45,30.52");
    expect(buttons()).toContain("https://t.me/new_admin");

    // Очищення поля через "-"
    await click("ap:cfge:phone", { msg: 77 });
    await dm("-", { replyTo: msgId });
    await click("c:info", { from: NON_ADMIN, msg: 700 });
    expect(screenText()).not.toContain("+48 999 888 777");

    // Пряме посилання /start cfg та команда /settings
    await dm("/start cfg");
    expect(last("sendMessage").payload.text).toContain("Контакти та адреса клубу");
    await dm("/start cfg", { from: NON_ADMIN });
    expect(last("sendMessage").payload.text).toContain("Вітаємо в комп'ютерному клубі");
    await dm("/settings");
    expect(last("sendMessage").payload.text).toContain("Нова адреса, 25");
    await dm("/settings", { from: NON_ADMIN });
    expect(last("sendMessage").payload.text).toContain("лише адміністраторам");
    expect((await recentAudit(env.DB)).some((a) => a.action === "admin_club_config")).toBe(true);
  });
});
