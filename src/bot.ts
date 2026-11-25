// Підключення логіки до grammY. Модель приватності:
// - публічна гілка «Reservation» — лише закріплене повідомлення з кнопкою переходу в ЛС; бот там нічого не читає;
// - клієнти бронюють у ЛС (client_flow.ts), адміни працюють у ЛС через /admin (flow.ts);
// - персональні дані (нові броні, нагадування, зведення) — лише в закритий адмін-чат (ADMIN_CHAT_ID).

import { Bot, type Context } from "grammy";
import type { Message, UserFromGetMe } from "grammy/types";
import { menuKeyboard } from "./card";
import { onClientCallback, onClientContact, onClientStart, onClientText, type ClientUser } from "./client_flow";
import { getBotUsername, getConfig, isAdmin, sheetUrl, type Env } from "./config";
import { auditText, onCallback, onMenu, onPromptReply, type Deps, type Who } from "./flow";
import { safeError } from "./log";
import { onAttendance } from "./reminders";
import { audit, getAdminChannel, getBinding, setBinding, type Binding } from "./store";

export interface BotOptions {
  /** До якого моменту (мс) треба закінчити обробку. */
  deadline: number;
  now?: () => Date;
  fetch?: typeof fetch;
}

/** Службовий акаунт, від імені якого Telegram показує повідомлення анонімних адміністраторів. */
const ANONYMOUS_ADMIN = 1087968824;

const who = (ctx: Context): Who => {
  const u = ctx.from!;
  return { id: u.id, name: [u.first_name, u.last_name].filter(Boolean).join(" ") || u.username || String(u.id) };
};

const clientUser = (ctx: Context): ClientUser => {
  const u = ctx.from!;
  return {
    id: u.id,
    first_name: u.first_name,
    last_name: u.last_name,
    username: u.username,
    displayName: [u.first_name, u.last_name].filter(Boolean).join(" ") || u.username || String(u.id),
  };
};

/** Гілка повідомлення: для тем — message_thread_id, для «General» і звичайних груп — null. */
const threadOf = (m: Pick<Message, "is_topic_message" | "message_thread_id"> | undefined): number | null =>
  m?.is_topic_message && m.message_thread_id ? m.message_thread_id : null;

const inBinding = (b: Binding | null, chatId: number | undefined, thread: number | null) =>
  !!b && b.chat_id === chatId && b.thread_id === thread;

/** Закріплене повідомлення в публічній гілці: лише вхід у приватний чат з ботом. */
export const MENU_TEXT = [
  "📌 <b>Бронювання ПК</b>",
  "Натисніть кнопку нижче — бронь робиться в особистих повідомленнях з ботом.",
  "🔒 Ваші дані бачите тільки ви та адміністрація клубу.",
].join("\n");

/** Меню адміністратора (лише в особистих повідомленнях). */
export const ADMIN_MENU_TEXT = "🛠 <b>Адмін-меню</b>\nПерегляд броней, пошук і бронь кнопками. Усі броні також видно в таблиці.";

/** Кнопка переходу в ЛС бота для закріпленого повідомлення. */
export const entryKeyboard = (username: string | null) => ({
  inline_keyboard: username ? [[{ text: "📅 Забронювати ПК", url: `https://t.me/${username}?start=book` }]] : [],
});

const ADMIN_CHAT_BIND_REFUSAL =
  "⛔ Ця група — закритий адмін-чат (ADMIN_CHAT_ID). Публічну гілку «Reservation» тут прив'язати не можна: учасники групи бачили б адмінські повідомлення з персональними даними.";

export function createBot(env: Env, opts: BotOptions): Bot {
  const botInfo = env.BOT_INFO ? (JSON.parse(env.BOT_INFO) as UserFromGetMe) : undefined;
  const bot = new Bot(env.BOT_TOKEN, { botInfo });
  const config = getConfig(env);
  const deps: Deps = {
    env,
    api: bot.api,
    db: env.DB,
    sheet: { db: env.DB, sheetId: env.SHEET_ID, saKey: env.GOOGLE_SA_KEY, fetch: opts.fetch },
    deadline: opts.deadline,
    now: opts.now,
  };
  const isOwner = (ctx: Context) => ctx.from?.id === config.ownerId;
  const adminMenuMarkup = menuKeyboard(sheetUrl(env.SHEET_ID));
  const entryMarkup = () => entryKeyboard(getBotUsername(env, bot.botInfo.username));

  /** Чи це закритий адмін-чат (ADMIN_CHAT_ID / ADMIN_THREAD_ID). */
  function inAdminChannel(chatId: number, thread: number | null): boolean {
    const ch = getAdminChannel(env);
    return !!ch && ch.chat_id === chatId && ch.thread_id === thread;
  }

  /** Будь-яка гілка групи, що є адмін-чатом: публічну гілку туди прив'язувати не можна. */
  const isAdminChat = (chatId: number) => getAdminChannel(env)?.chat_id === chatId;

  /** Перенаправлення з публічної групи в приватні повідомлення бота без розкриття жодних броней. */
  async function replyDmRedirect(ctx: Context, thread: number | null) {
    const username = getBotUsername(env, ctx.me?.username);
    const text = "🔒 Бронювання ПК та перегляд вільних місць доступні лише в особистих повідомленнях бота.";
    const reply_markup = username
      ? { inline_keyboard: [[{ text: "💬 Перейти в особисті повідомлення", url: `https://t.me/${username}?start=book` }]] }
      : undefined;
    await ctx.reply(text, {
      message_thread_id: thread ?? undefined,
      reply_markup,
    });
  }

  function mentionsBot(text: string, ctx: Context): boolean {
    const username = getBotUsername(env, ctx.me?.username);
    if (!username) return false;
    return text.toLowerCase().includes(`@${username.toLowerCase()}`);
  }

  /** Закріплене повідомлення: оновити вже наявне, а якщо його немає — надіслати нове і закріпити. */
  async function showMenu(chatId: number, thread: number | null, binding: Binding) {
    if (binding.menu_message_id) {
      const updated = await bot.api
        .editMessageText(chatId, binding.menu_message_id, MENU_TEXT, { parse_mode: "HTML", reply_markup: entryMarkup(), link_preview_options: { is_disabled: true } })
        .then(() => true)
        .catch((err) => String(err).includes("message is not modified"));
      if (updated) {
        await bot.api.pinChatMessage(chatId, binding.menu_message_id, { disable_notification: true }).catch(() => {});
        return;
      }
    }
    const menu = await bot.api.sendMessage(chatId, MENU_TEXT, {
      parse_mode: "HTML",
      message_thread_id: thread ?? undefined,
      reply_markup: entryMarkup(),
      link_preview_options: { is_disabled: true },
    });
    await bot.api.pinChatMessage(chatId, menu.message_id, { disable_notification: true }).catch((err) => {
      console.warn("Не вдалося закріпити меню (потрібне право «Закріплювати повідомлення»)", safeError(err));
    });
    await setBinding(env.DB, { ...binding, menu_message_id: menu.message_id });
  }

  // /start: у ЛС — клієнтське меню; у групі — прив'язка публічної гілки (лише власник) або редирект у DM.
  bot.command("start", async (ctx) => {
    const chat = ctx.chat;
    if (chat.type === "private") {
      if (ctx.from?.is_bot) return;
      await onClientStart(deps, clientUser(ctx), chat.type);
      return;
    }
    const thread = threadOf(ctx.msg);
    const binding = await getBinding(env.DB);
    if (!isOwner(ctx)) {
      const anonymous = ctx.from?.id === ANONYMOUS_ADMIN || ctx.msg.sender_chat?.id === chat.id;
      if (!binding && anonymous) {
        await ctx.reply(
          "Ви пишете анонімно (від імені групи), тож я не можу перевірити, що це власник. Вимкніть «Залишатися анонімним» у своїх правах адміністратора або напишіть /start з особистого акаунта власника.",
          { message_thread_id: thread ?? undefined },
        );
        return;
      }
      await replyDmRedirect(ctx, thread);
      return;
    }
    if (isAdminChat(chat.id)) {
      await ctx.reply(ADMIN_CHAT_BIND_REFUSAL, { message_thread_id: thread ?? undefined });
      return;
    }
    if (inBinding(binding, chat.id, thread)) {
      await showMenu(chat.id, thread, binding!);
      return;
    }
    await ctx.reply(
      binding
        ? "Перенести публічну гілку бронювань сюди? Стара прив'язка перестане діяти."
        : "Прив'язати цю гілку для бронювань? Тут буде лише кнопка переходу в особисті повідомлення бота.",
      {
        message_thread_id: thread ?? undefined,
        reply_markup: { inline_keyboard: [[{ text: "Так", callback_data: `bind|${thread ?? 0}` }, { text: "Ні", callback_data: "nobind|" }]] },
      },
    );
  });

  // /admin: адмін-меню лише в особистих повідомленнях (лише для isAdmin). У групах — тільки редирект у ЛС.
  bot.command("admin", async (ctx) => {
    const thread = threadOf(ctx.msg);
    if (ctx.chat.type !== "private") {
      await replyDmRedirect(ctx, thread);
      return;
    }
    if (!isAdmin(ctx.from?.id, env)) {
      await ctx.reply("⛔ Команда доступна лише адміністраторам.");
      return;
    }
    await ctx.reply(ADMIN_MENU_TEXT, {
      parse_mode: "HTML",
      reply_markup: adminMenuMarkup,
      link_preview_options: { is_disabled: true },
    });
  });

  // /log: останні дії (лише адміністратор; в особистих або в закритому адмін-чаті).
  bot.command("log", async (ctx) => {
    const thread = threadOf(ctx.msg);
    if (!isAdmin(ctx.from?.id, env)) {
      if (ctx.chat.type === "private") {
        await ctx.reply("⛔ Команда доступна лише адміністраторам.");
      }
      return;
    }
    if (ctx.chat.type !== "private" && !inAdminChannel(ctx.chat.id, thread)) return;
    await ctx.reply(await auditText(deps), { parse_mode: "HTML", message_thread_id: thread ?? undefined });
  });

  bot.callbackQuery(/^(bind|nobind)\|/, async (ctx) => {
    if (!isOwner(ctx)) {
      await ctx.answerCallbackQuery({ text: "Прив'язати гілку може лише власник" });
      return;
    }
    const msg = ctx.callbackQuery.message;
    if (!msg) return;
    if (ctx.callbackQuery.data.startsWith("nobind")) {
      await ctx.answerCallbackQuery();
      await ctx.api.deleteMessage(msg.chat.id, msg.message_id).catch(() => {});
      return;
    }
    if (msg.chat.type === "private" || isAdminChat(msg.chat.id)) {
      await ctx.answerCallbackQuery({ text: "Тут гілку прив'язати не можна", show_alert: true });
      return;
    }
    const thread = threadOf(msg as Message);
    const binding: Binding = { chat_id: msg.chat.id, thread_id: thread };
    await setBinding(env.DB, binding);
    await ctx.answerCallbackQuery({ text: "Гілку прив'язано" });
    await ctx.api.editMessageText(msg.chat.id, msg.message_id, "✅ Гілку прив'язано. Тут — лише кнопка переходу в особисті повідомлення бота.").catch(() => {});
    await showMenu(msg.chat.id, thread, binding);
    await audit(env.DB, { user_id: ctx.from.id, user_name: who(ctx).name, action: "bind", details: binding });
  });

  // Кнопки: c:* — клієнтський режим (лише ЛС); адмінські (m:*, картки) — лише isAdmin у ЛС;
  // у групах дозволено тільки a:* («Прийшов / Не прийшов») і тільки в закритому адмін-чаті.
  bot.on("callback_query:data", async (ctx) => {
    const msg = ctx.callbackQuery.message;
    const data = ctx.callbackQuery.data;
    let answered = false;
    const answer = async (r: { toast?: string; alert?: boolean }) => {
      if (answered) return;
      answered = true;
      await ctx.answerCallbackQuery({ text: r.toast, show_alert: r.alert }).catch(() => {});
    };

    if (!msg) {
      await answer({});
      return;
    }

    if (data.startsWith("c:")) {
      if (msg.chat.type !== "private") {
        await answer({ toast: "Доступно лише в особистих повідомленнях." });
        return;
      }
      await onClientCallback(deps, { data, chat_id: msg.chat.id, message_id: msg.message_id, chat_type: msg.chat.type }, clientUser(ctx), answer);
      if (!answered) await ctx.answerCallbackQuery().catch(() => {});
      return;
    }

    const thread = threadOf(msg as Message);
    if (msg.chat.type !== "private" && !(data.startsWith("a:") && inAdminChannel(msg.chat.id, thread))) {
      await answer({ toast: "Недоступно в цьому чаті." });
      return;
    }

    if (!isAdmin(ctx.from?.id, env)) {
      await answer({ toast: "Немає доступу." });
      return;
    }

    if (data.startsWith("m:")) await onMenu(deps, data.slice(2), { chat_id: msg.chat.id, thread_id: thread }, who(ctx), answer);
    else if (data.startsWith("a:")) {
      const [act, id] = data.slice(2).split("|");
      await onAttendance(deps, { came: act === "y", reminderId: Number(id), chat_id: msg.chat.id, message_id: msg.message_id }, who(ctx), answer);
    } else await onCallback(deps, { data, chat_id: msg.chat.id, message_id: msg.message_id }, who(ctx), answer);
    if (!answered) await ctx.answerCallbackQuery().catch(() => {});
  });

  // Контакт (номер телефону) дозволено виключно у ЛС клієнта.
  bot.on("message:contact", async (ctx) => {
    if (ctx.chat.type !== "private" || ctx.from?.is_bot) return;
    await onClientContact(
      deps,
      { chat_id: ctx.chat.id, message_id: ctx.msg.message_id, phone_number: ctx.msg.contact.phone_number, chat_type: ctx.chat.type },
      clientUser(ctx),
    );
  });

  // Текст: у ЛС — відповіді адміна на запити бота («Пошук», «Бронь кнопками», «Змінити»), інакше клієнтський майстер.
  // У групах бот нічого не читає і не розбирає: лише відсилає в ЛС, якщо його покликали.
  bot.on("message:text", async (ctx) => {
    if (ctx.from.is_bot) return;
    const text = ctx.msg.text;

    if (ctx.chat.type === "private") {
      if (text.startsWith("/")) return;
      const reply = ctx.msg.reply_to_message;
      if (reply && reply.from?.id === ctx.me.id && isAdmin(ctx.from.id, env)) {
        const handled = await onPromptReply(
          deps,
          { chat_id: ctx.chat.id, thread_id: null, message_id: ctx.msg.message_id, reply_to: reply.message_id, text },
          who(ctx),
        );
        if (handled) return;
      }
      await onClientText(deps, { chat_id: ctx.chat.id, message_id: ctx.msg.message_id, text, chat_type: ctx.chat.type }, clientUser(ctx));
      return;
    }

    if (text.startsWith("/") || mentionsBot(text, ctx)) await replyDmRedirect(ctx, threadOf(ctx.msg));
  });

  bot.catch((err) => {
    console.error("Помилка в обробнику", safeError(err));
  });

  return bot;
}
