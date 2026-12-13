// Мови клієнтської частини: визначення з Telegram, вибір кнопкою, увесь шлях броні без «витоку» української,
// нагадування і повідомлення від адміна мовою клієнта, кнопки мов у публічній гілці.
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Api } from "grammy";
import type { Update } from "grammy/types";
import { parseBookingRows } from "../src/bookings";
import { createBot } from "../src/bot";
import { durationLabel, pcsLabel } from "../src/card";
import type { Env } from "../src/config";
import { resetTokenMemory } from "../src/google";
import { detectLang, storedLang, tr } from "../src/i18n";
import { runCron } from "../src/index";
import { BOOKINGS, SETTINGS } from "../src/sheet";
import { saveClientBooking } from "../src/store";
import { dateToSerial } from "../src/time";
import { FakeGoogle, makeServiceAccountKey } from "./fakeSheets";
import { CLUB_HOURS_ROWS, PC_LIST, fakeD1, sheetRow } from "./helpers";

const OWNER = 1000;
const POLE = 6001;
const BRIT = 6002;
const RUS = 6003;
const ADMIN_CHAT = -100777;
const NOW = new Date("2026-11-19T15:00:00Z"); // чт 16:00 Варшава
const FRI = dateToSerial(2026, 11, 20);
const at = (day: number, h: number) => day * 1440 + h * 60;
/** Будь-яка кирилиця — ознака неперекладеного тексту для польської чи англійської. */
const CYRILLIC = /[А-Яа-яІіЇїЄєҐґЁё]/;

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

beforeEach(() => {
  resetTokenMemory();
  google = new FakeGoogle();
  CLUB_HOURS_ROWS.forEach((r, i) => google.setRow(SETTINGS, 5 + i, r));
  PC_LIST.forEach((pc, i) => google.setRow(SETTINGS, 19 + i, [pc, pc === 18 || pc === 19 ? "Stream" : "Regular"]));
  google.set(SETTINGS, 15, 2, 12);
  google.set(BOOKINGS, 3, 5, dateToSerial(2026, 11, 16));
  env = {
    DB: fakeD1(),
    BOT_TOKEN: "42:test",
    WEBHOOK_SECRET: "s",
    GOOGLE_SA_KEY: rawKey,
    OWNER_ID: String(OWNER),
    ADMIN_CHAT_ID: String(ADMIN_CHAT),
    TZ: "Europe/Warsaw",
    SHEET_ID: "SHEET",
    BOT_INFO: JSON.stringify({ id: 42, is_bot: true, first_name: "Бот", username: "res_bot", can_join_groups: true, can_read_all_group_messages: true, supports_inline_queries: false }),
  };
  calls = [];
  msgId = 100;
});

function fakeTelegram(api: Api) {
  api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, any> });
    const chatId = (payload as any).chat_id;
    const result = method === "sendMessage" ? { message_id: ++msgId, date: 0, chat: { id: chatId, type: chatId > 0 ? "private" : "supergroup" }, text: "" } : true;
    return { ok: true, result } as any;
  });
}

async function handle(update: Omit<Update, "update_id">) {
  const bot = createBot(env, { deadline: Date.now() + 60_000, now: () => NOW, fetch: google.fetch });
  fakeTelegram(bot.api);
  await bot.handleUpdate({ update_id: 1, ...update } as Update);
}

const NAMES: Record<number, string> = { [POLE]: "Ola", [BRIT]: "John", [RUS]: "Ivan", [OWNER]: "Власник" };
const CODES: Record<number, string> = { [POLE]: "pl", [BRIT]: "en", [RUS]: "ru", [OWNER]: "uk" };
const from = (id: number, code = CODES[id]) => ({ id, is_bot: false, first_name: NAMES[id]!, username: NAMES[id]!.toLowerCase(), ...(code ? { language_code: code } : {}) });
const pm = (id: number) => ({ id, type: "private" as const, first_name: NAMES[id]! });

function dm(id: number, text: string, code?: string) {
  const cmd = text.startsWith("/") ? { entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }] } : {};
  return handle({ message: { message_id: ++msgId, date: 0, chat: pm(id), from: from(id, code), text, ...cmd } as any });
}
function click(id: number, data: string, msg = 500) {
  return handle({ callback_query: { id: "q", chat_instance: "c", from: from(id), data, message: { message_id: msg, date: 0, chat: pm(id) } } as any });
}

const screen = () => [...calls].reverse().find((c) => c.method === "editMessageText" || c.method === "sendMessage")!;
const buttonTexts = (c: Call) => (c.payload.reply_markup?.inline_keyboard ?? c.payload.reply_markup?.keyboard ?? []).flat().map((b: any) => b.text as string);
const buttons = (c: Call = screen()) => (c.payload.reply_markup?.inline_keyboard ?? []).flat().map((b: any) => b.callback_data ?? b.url);
/** Усе, що побачив користувач: тексти повідомлень, підказки й підписи кнопок. */
const shown = () =>
  calls.flatMap((c) => [c.payload.text, ...(c.method === "answerCallbackQuery" ? [] : buttonTexts(c))]).filter((x): x is string => typeof x === "string" && x.length > 0);

/** Увесь шлях броні: меню → дата → зона → 1 ПК → 19:00 → 1 год → ім'я з Telegram → телефон → перевірка → підтвердити. */
async function fullBooking(id: number) {
  await dm(id, "/start");
  await click(id, "c:info");
  await click(id, "c:book");
  await click(id, `c:d:${FRI}`);
  await click(id, "c:z:0");
  await click(id, "c:n:1");
  await click(id, `c:t:${at(FRI, 19)}`);
  await click(id, "c:dur:60");
  await click(id, "c:nm:tg");
  await click(id, "c:ct:phone");
  await dm(id, "abc"); // помилка телефону
  await dm(id, "+48 600 700 800");
  await click(id, "c:edit");
  await click(id, "c:ed:back");
  await click(id, "c:ok");
  await click(id, "c:my");
}

describe("мова клієнта", () => {
  it("визначається з Telegram: uk/pl/ru/en; без коду — українська; інші мови — англійська", () => {
    expect(detectLang("uk")).toBe("uk");
    expect(detectLang("pl")).toBe("pl");
    expect(detectLang("ru")).toBe("ru");
    expect(detectLang("en")).toBe("en");
    expect(detectLang("en-GB")).toBe("en");
    expect(detectLang("de")).toBe("en");
    expect(detectLang("be")).toBe("ru");
    expect(detectLang(undefined)).toBe("uk");
  });

  it("одиниці і підписи: ПК / PC, год / godz. / h / ч", () => {
    expect(pcsLabel([12, 13, 14], PC_LIST, "pl")).toBe("PC 12–14 (3 PC)");
    expect(pcsLabel([12, 14], PC_LIST, "en")).toBe("PC 12, 14 (2 PCs)");
    expect(pcsLabel([12, 13], PC_LIST, "ru")).toBe("ПК 12–13 (2 ПК)");
    expect(durationLabel(150, "pl")).toBe("2 godz. 30 min");
    expect(durationLabel(120, "en")).toBe("2 h");
    expect(durationLabel(90, "ru")).toBe("1 ч 30 мин");
    expect(durationLabel(90)).toBe("1 год 30 хв");
  });

  for (const [who, lang, title] of [
    [POLE, "pl", "Rezerwacja potwierdzona"],
    [BRIT, "en", "Booking confirmed"],
  ] as const) {
    it(`${lang}: увесь шлях броні — жодного слова українською (тексти, кнопки, підказки)`, async () => {
      await fullBooking(who);
      const clientSaw = calls.filter((c) => c.payload.chat_id === who || c.method === "answerCallbackQuery");
      calls = clientSaw;
      const leaks = shown().filter((t) => CYRILLIC.test(t));
      expect(leaks).toEqual([]);
      expect(shown().some((t) => t.includes(title))).toBe(true);
      expect(shown().some((t) => t.includes(tr(lang).welcome.slice(0, 20)))).toBe(true);
      // Бронь справді записана; в адмін-чат — українською.
      expect(parseBookingRows(google.read(`'${BOOKINGS}'!A10:U20`))).toHaveLength(1);
    });
  }

  it("ru: увесь шлях броні — без українських літер (і, ї, є, ґ)", async () => {
    await fullBooking(RUS);
    calls = calls.filter((c) => c.payload.chat_id === RUS || c.method === "answerCallbackQuery");
    expect(shown().filter((t) => /[ІіЇїЄєҐґ]/.test(t))).toEqual([]);
    expect(shown().some((t) => t.includes("Бронь подтверждена"))).toBe(true);
  });

  it("сповіщення адмінам — українською незалежно від мови клієнта", async () => {
    await fullBooking(POLE);
    const note = calls.find((c) => c.payload.chat_id === ADMIN_CHAT)!;
    expect(note.payload.text).toContain("Нова бронь від клієнта");
  });

  it("🌐 Мова: вибір кнопкою міняє мову одразу і назавжди (Telegram-мова більше не перебиває)", async () => {
    await dm(POLE, "/start");
    expect(screen().payload.text).toContain("Witamy w klubie");
    expect(buttons()).toContain("c:lang");
    await click(POLE, "c:lang");
    expect(buttons()).toEqual(["c:lang:uk", "c:lang:pl", "c:lang:en", "c:lang:ru", "c:menu"]);
    await click(POLE, "c:lang:ru");
    expect(screen().payload.text).toContain("Добро пожаловать");
    expect(await storedLang(env.DB, POLE)).toBe("ru");
    await dm(POLE, "/start"); // language_code pl, але обрано ru
    expect(screen().payload.text).toContain("Добро пожаловать");
  });

  it("кнопка мови в публічній гілці (?start=book_en) відкриває бота англійською навіть для польського Telegram", async () => {
    await dm(POLE, "/start book_en");
    expect(screen().payload.text).toContain("Welcome to the gaming club");
    expect(await storedLang(env.DB, POLE)).toBe("en");
  });

  it("мова з Telegram запам'ятовується, і нагадування з Cron приходить нею", async () => {
    await dm(POLE, "/start"); // запам'ятали pl
    google.setRow(BOOKINGS, 10, sheetRow({ date: FRI, b: 3, from: "19:00", to: "21:00", name: "Ola", contact: "+48 600", id: "R-ola" }));
    await saveClientBooking(env.DB, "R-ola", POLE);
    calls = [];
    const api = new Api(env.BOT_TOKEN);
    fakeTelegram(api);
    await runCron(env, { api, fetch: google.fetch, now: () => new Date("2026-11-20T17:30:00Z") });
    const rem = calls.find((c) => c.method === "sendMessage" && c.payload.chat_id === POLE)!;
    expect(rem.payload.text).toBe("⏰ Przypominamy: Twoja rezerwacja PC 3 zaczyna się o 19:00 (za 30 min). Wszystko aktualne?");
    expect(buttonTexts(rem)).toEqual(["👍 Będę na czas", "❌ Anuluj rezerwację"]);
  });

  it("скасування адміном — клієнту його мовою", async () => {
    await dm(BRIT, "/start");
    google.setRow(BOOKINGS, 10, sheetRow({ date: FRI, b: 3, from: "19:00", to: "21:00", name: "John", contact: "@john", id: "R-john" }));
    await saveClientBooking(env.DB, "R-john", BRIT);
    calls = [];
    await click(OWNER, "ap:cc:R-john", 1);
    const told = calls.find((c) => c.method === "sendMessage" && c.payload.chat_id === BRIT)!;
    expect(told.payload.text).toContain("Your booking was cancelled by the club staff");
    expect(told.payload.text).toContain("Fri 20.11.2026");
    expect(CYRILLIC.test(told.payload.text)).toBe(false);
  });

  it("зміна ПК адміном — клієнту його мовою з деталями зміни, без змішування алфавітів", async () => {
    const UK_LETTERS = /[ІіЇїЄєҐґ]/;
    await dm(POLE, "/start");
    google.setRow(BOOKINGS, 10, sheetRow({ date: FRI, b: 3, from: "19:00", to: "21:00", name: "Ola", contact: "@ola", id: "R-ola2" }));
    await saveClientBooking(env.DB, "R-ola2", POLE);
    calls = [];
    await click(OWNER, "ap:ep:R-ola2", 1);
    await click(OWNER, "ape:pc:4", 1);
    await click(OWNER, "ape:pc:3", 1);
    await click(OWNER, "ape:pcok", 1);
    const told = calls.find((c) => c.method === "sendMessage" && c.payload.chat_id === POLE)!;
    expect(told.payload.text).toContain("PC 3 → PC 4");
    expect(CYRILLIC.test(told.payload.text)).toBe(false);

    // Російський клієнт: у повідомленнях перенесення та зміни немає українських літер і/ї/є/ґ.
    await dm(RUS, "/start");
    google.setRow(BOOKINGS, 11, sheetRow({ date: FRI, b: 6, from: "19:00", to: "21:00", name: "Иван", contact: "@ivan", id: "R-ivan" }));
    await saveClientBooking(env.DB, "R-ivan", RUS);
    calls = [];
    await click(OWNER, "ap:ep:R-ivan", 2);
    await click(OWNER, "ape:pc:7", 2);
    await click(OWNER, "ape:pc:6", 2);
    await click(OWNER, "ape:pcok", 2);
    const toldRu = calls.find((c) => c.method === "sendMessage" && c.payload.chat_id === RUS)!;
    expect(toldRu.payload.text).toContain("💻 ПК: ПК 6 → ПК 7");
    expect(UK_LETTERS.test(toldRu.payload.text)).toBe(false);

    // Не-адмін з польською мовою отримує локалізовану відмову на /log
    calls = [];
    await dm(POLE, "/log");
    const logDeny = calls.find((c) => c.method === "sendMessage" && c.payload.chat_id === POLE)!;
    expect(logDeny.payload.text).toContain("administratorów");
    expect(CYRILLIC.test(logDeny.payload.text)).toBe(false);
  });
});
