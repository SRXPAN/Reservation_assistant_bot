import { Api } from "grammy";
import type { Update } from "grammy/types";
import { MENU_TEXT, createBot, entryKeyboard } from "./bot";
import { getBotUsername, type Env } from "./config";
import type { Deps } from "./flow";
import { safeError } from "./log";
import { runReminders, type RunResult } from "./reminders";
import { loadSettings } from "./sheet";
import { getAdminChannel, getBinding } from "./store";

const ALLOWED_UPDATES = ["message", "callback_query", "my_chat_member"] as const;
const SECRET_HEADER = "X-Telegram-Bot-Api-Secret-Token";
/** waitUntil живе до 30 с після відповіді; лишаємо запас. */
const BACKGROUND_BUDGET_MS = 27_000;
/** Бюджет одного запуску Cron. */
const CRON_BUDGET_MS = 50_000;

/** Секрет приймається лише в заголовку: в адресі він лишився б в історії браузера і в логах. */
function authorized(request: Request, env: Env): boolean {
  return Boolean(env.WEBHOOK_SECRET) && request.headers.get(SECRET_HEADER) === env.WEBHOOK_SECRET;
}

/** Короткий опис оновлення для логів: тип, чат, гілка, відправник, команда. Без тексту повідомлень. */
export function describeUpdate(u: Update): string {
  const kind = Object.keys(u).find((k) => k !== "update_id") ?? "?";
  const m = u.message ?? u.callback_query?.message;
  const from = u.message?.from ?? u.callback_query?.from ?? u.my_chat_member?.from;
  const chat = m?.chat ?? u.my_chat_member?.chat;
  const parts = [kind, `chat=${chat?.id ?? "-"}${chat && "is_forum" in chat && chat.is_forum ? "(теми)" : ""}`];
  if (m && "message_thread_id" in m) parts.push(`гілка=${m.is_topic_message ? m.message_thread_id : "-"}`);
  parts.push(`від=${from?.id ?? "-"}`);
  if (u.message?.sender_chat) parts.push(`від_імені_чату=${u.message.sender_chat.id}`);
  const text = u.message?.text;
  if (text?.startsWith("/")) parts.push(`команда=${text.split(/\s/)[0]}`);
  if (u.callback_query?.data) parts.push(`кнопка=${u.callback_query.data.split("|")[0]}`);
  if (u.my_chat_member) parts.push(`статус=${u.my_chat_member.old_chat_member.status}→${u.my_chat_member.new_chat_member.status}`);
  return parts.join(" ");
}

interface Inject {
  api?: Api;
  fetch?: typeof fetch;
  now?: () => Date;
}

function cronDeps(env: Env, deadline: number, inject: Inject): Deps {
  return {
    env,
    api: inject.api ?? new Api(env.BOT_TOKEN),
    db: env.DB,
    sheet: { db: env.DB, sheetId: env.SHEET_ID, saKey: env.GOOGLE_SA_KEY, fetch: inject.fetch },
    deadline,
    now: inject.now,
  };
}

/**
 * Після оновлення бота — оновити текст і кнопки вже закріпленого повідомлення в публічній гілці.
 * Лише редагує наявне повідомлення бота; нічого нового в групу не надсилає (для цього — /start власника в гілці).
 */
export async function refreshPublicEntry(env: Env, api: Api, username: string): Promise<string> {
  const binding = await getBinding(env.DB);
  if (!binding?.menu_message_id) return "гілку не прив'язано — власнику: /start у гілці «Reservation»";
  try {
    await api.editMessageText(binding.chat_id, binding.menu_message_id, MENU_TEXT, {
      parse_mode: "HTML",
      reply_markup: entryKeyboard(getBotUsername(env, username)),
      link_preview_options: { is_disabled: true },
    });
    return "оновлено";
  } catch (err) {
    if (String(err).includes("message is not modified")) return "без змін";
    console.warn("Оновлення закріпленого повідомлення", safeError(err));
    return "не вдалося — власнику: /start у гілці «Reservation»";
  }
}

/** Усе, що робить Cron кожні 5 хв: нагадування клієнтам у ЛС, нагадування і зведення в адмін-чат. */
export async function runCron(env: Env, inject: Inject = {}): Promise<{ reminders: RunResult }> {
  const deadline = Date.now() + CRON_BUDGET_MS;
  return { reminders: await runReminders(cronDeps(env, deadline, inject)) };
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (!["/webhook", "/setup", "/status", "/run-check"].includes(url.pathname)) return new Response("Not found", { status: 404 });
    if (!authorized(request, env)) return new Response("Unauthorized", { status: 401 });

    if (url.pathname === "/webhook") {
      if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
      // Читання таблиці після будь-якої зміни чекає її перерахунку (~17 с), тому Telegram відповідаємо
      // одразу, а оновлення обробляємо у фоні. Помилки — лише в лог: повтор того самого оновлення не допоможе.
      const update = (await request.json()) as Update;
      console.log("Оновлення", describeUpdate(update));
      const deadline = Date.now() + BACKGROUND_BUDGET_MS;
      ctx.waitUntil(
        (async () => {
          const bot = createBot(env, { deadline });
          if (!env.BOT_INFO) await bot.init();
          await bot.handleUpdate(update);
        })().catch((err) => console.error("Помилка обробки оновлення", safeError(err))),
      );
      return new Response("ok");
    }

    if (url.pathname === "/setup") {
      const api = new Api(env.BOT_TOKEN);
      await api.setWebhook(`${url.origin}/webhook`, { secret_token: env.WEBHOOK_SECRET, allowed_updates: ALLOWED_UPDATES });
      await api.setMyCommands([{ command: "start", description: "Меню бронювання" }]);
      // Опис /start мовою інтерфейсу Telegram користувача.
      for (const [language_code, description] of [
        ["pl", "Menu rezerwacji"],
        ["en", "Booking menu"],
        ["ru", "Меню бронирования"],
      ] as const) {
        await api.setMyCommands([{ command: "start", description }], { language_code }).catch(() => {});
      }
      // Власнику в його ЛС — ще й /admin (іншим адмінам бот додає його сам, коли їх додають кнопками).
      await api.setMyCommands(
        [
          { command: "start", description: "Головне меню" },
          { command: "admin", description: "Адмін-панель" },
        ],
        { scope: { type: "chat", chat_id: Number(env.OWNER_ID) } },
      ).catch(() => {});
      const me = await api.getMe();
      const public_entry = await refreshPublicEntry(env, api, me.username);
      // Скопіюйте bot_info у BOT_INFO в wrangler.toml, щоб бот не викликав getMe на кожен запит.
      return Response.json({ ok: true, webhook: `${url.origin}/webhook`, public_entry, bot_info: JSON.stringify(me) });
    }

    // Ручний запуск того самого, що робить Cron (без дублів — ті самі ключі).
    if (url.pathname === "/run-check") return Response.json(await runCron(env));

    // Стан: вебхук у Telegram, доступ до таблиці (ключ Google), публічна гілка, адмін-чат.
    const [telegram, sheet, binding] = await Promise.all([
      new Api(env.BOT_TOKEN)
        .getWebhookInfo()
        .then((info) => ({
          url: info.url,
          pending_update_count: info.pending_update_count,
          last_error_date: info.last_error_date ? new Date(info.last_error_date * 1000).toISOString() : null,
          last_error_message: info.last_error_message ?? null,
        }))
        .catch((err) => ({ error: err instanceof Error ? err.message : String(err) })),
      loadSettings({ db: env.DB, sheetId: env.SHEET_ID, saKey: env.GOOGLE_SA_KEY }, { fresh: true })
        .then((s) => ({ ok: true, pcs: s.pcList.length, stream: s.pcList.filter((p) => s.zones[p] === "Stream") }))
        .catch((err) => ({ ok: false, error: err instanceof Error ? err.message : String(err) })),
      getBinding(env.DB),
    ]);
    const admin_channel = getAdminChannel(env);
    // Адмін-чат у тій самій групі, що й публічна гілка, — учасники групи бачили б персональні дані.
    const admin_channel_warning = !admin_channel
      ? "ADMIN_CHAT_ID не задано: сповіщення адмінам, нагадування «Прийшов / Не прийшов» і зведення не надсилаються"
      : binding && binding.chat_id === admin_channel.chat_id
        ? "ADMIN_CHAT_ID збігається з групою публічної гілки — винесіть адмін-чат в окрему закриту групу"
        : null;
    return Response.json({ telegram, sheet, binding, admin_channel, admin_channel_warning, bot_info_cached: Boolean(env.BOT_INFO) });
  },

  // Кожні 5 хв: нагадування за 30 хв, зведення в годину відкриття.
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      runCron(env)
        .then((r) => {
          if (r.reminders.sent || r.reminders.failed) console.log("Cron:", JSON.stringify(r));
        })
        .catch((err) => console.error("Cron завершився помилкою", safeError(err))),
    );
  },
};
