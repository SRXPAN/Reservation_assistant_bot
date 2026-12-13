// Підключення логіки до grammY. Модель приватності:
// - публічна гілка «Reservation» — лише закріплене повідомлення з кнопкою переходу в ЛС; бот там нічого не читає;
// - клієнти бронюють у ЛС (client_flow.ts), адміни працюють у ЛС в адмін-панелі (admin_panel.ts);
// - персональні дані (нові броні, нагадування, зведення) — лише в закритий адмін-чат (ADMIN_CHAT_ID).
// Права адміна — лише isAdminAsync (власник + ADMIN_IDS + додані кнопками), на кожну дію.

import { Bot, type Context } from "grammy";
import type { Message, UserFromGetMe } from "grammy/types";
import { isAdminAsync, isOwnerId } from "./admins";
import {
  CANCEL_PICK_TEXT,
  onAdminCallback,
  onAdminPicked,
  onAdminReply,
  onInviteAccept,
  onInviteStart,
  sendAdminClubSettings,
  sendAdminHome,
  sendBookingCard,
  sendDayList,
  showAdminChatPanel,
  type PanelUser,
} from "./admin_panel";
import { esc } from "./card";
import { onClientCallback, onClientContact, onClientStart, onClientText, type ClientUser } from "./client_flow";
import { deepLink, getBotUsername, getConfig, type Env } from "./config";
import {
  PUBLIC_ENTRY_BUTTONS,
  PUBLIC_ENTRY_TEXT,
  PUBLIC_REDIRECT_BUTTON,
  PUBLIC_REDIRECT_TEXT,
  chooseLang,
  detectLang,
  isLang,
  resolveLang,
  tr,
} from "./i18n";
import { auditText, type Deps } from "./flow";
import { safeError } from "./log";
import { onAttendance } from "./reminders";
import { audit, getAdminChannel, getBinding, getClubContactInfo, setBinding, type Binding } from "./store";

export interface BotOptions {
  /** До якого моменту (мс) треба закінчити обробку. */
  deadline: number;
  now?: () => Date;
  fetch?: typeof fetch;
}

/** Службовий акаунт, від імені якого Telegram показує повідомлення анонімних адміністраторів. */
const ANONYMOUS_ADMIN = 1087968824;

const displayName = (u: { first_name: string; last_name?: string; username?: string; id: number }) =>
  [u.first_name, u.last_name].filter(Boolean).join(" ") || u.username || String(u.id);

const panelUser = (ctx: Context): PanelUser => {
  const u = ctx.from!;
  return { id: u.id, name: displayName(u), username: u.username };
};

/** Гілка повідомлення: для тем — message_thread_id, для «General» і звичайних груп — null. */
const threadOf = (m: Pick<Message, "is_topic_message" | "message_thread_id"> | undefined): number | null =>
  m?.is_topic_message && m.message_thread_id ? m.message_thread_id : null;

const inBinding = (b: Binding | null, chatId: number | undefined, thread: number | null) =>
  !!b && b.chat_id === chatId && b.thread_id === thread;

/** Закріплене повідомлення в публічній гілці (4 мови): лише вхід у приватний чат з ботом. */
export const MENU_TEXT = PUBLIC_ENTRY_TEXT;

/** Кнопки мов (2×2): кожна відкриває ЛС бота одразу потрібною мовою (?start=book_pl тощо). */
export const entryKeyboard = (username: string | null) => {
  if (!username) return { inline_keyboard: [] };
  const btns = PUBLIC_ENTRY_BUTTONS.map((b) => ({ text: b.text, url: `https://t.me/${username}?start=book_${b.lang}` }));
  return { inline_keyboard: [btns.slice(0, 2), btns.slice(2, 4)] };
};

/** Кнопки старого адмін-меню і старих карток (до адмін-панелі). */
const LEGACY_BUTTON = /^(m:|nd:|p:|[sefwkcdbuRXD]\|)/;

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
  const isAdmin = (userId: number | undefined) => isAdminAsync(env.DB, userId, env);
  /** Клієнт з мовою інтерфейсу (обрана ним або з налаштувань Telegram). */
  const clientUser = async (ctx: Context): Promise<ClientUser> => {
    const u = ctx.from!;
    const lang = await resolveLang(env.DB, u.id, u.language_code);
    return { id: u.id, first_name: u.first_name, last_name: u.last_name, username: u.username, displayName: displayName(u), lang };
  };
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
    const reply_markup = username ? { inline_keyboard: [[{ text: PUBLIC_REDIRECT_BUTTON, url: `https://t.me/${username}?start=book` }]] } : undefined;
    await ctx.reply(PUBLIC_REDIRECT_TEXT, { message_thread_id: thread ?? undefined, reply_markup });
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

  // /start у ЛС: клієнтське меню або (з параметром посилання) адмін-панель, картка броні, запрошення в адміни.
  // У групі: власник — прив'язка публічної гілки, а в адмін-чаті — закріплена панель адміністратора; інші — редирект у ЛС.
  bot.command("start", async (ctx) => {
    const chat = ctx.chat;
    if (chat.type === "private") {
      if (ctx.from?.is_bot) return;
      const payload = typeof ctx.match === "string" ? ctx.match.trim() : "";
      if (payload.startsWith("adm_")) return onInviteStart(deps, panelUser(ctx), payload.slice(4));
      if (/^(admin|cfg)$|^(bk_|day_)/.test(payload) && (await isAdmin(ctx.from?.id))) {
        if (payload === "cfg") return sendAdminClubSettings(deps, panelUser(ctx));
        if (payload.startsWith("bk_")) return sendBookingCard(deps, panelUser(ctx), payload.slice(3));
        if (payload.startsWith("day_") && Number.isInteger(Number(payload.slice(4)))) return sendDayList(deps, panelUser(ctx), Number(payload.slice(4)));
        return sendAdminHome(deps, panelUser(ctx));
      }
      // Кнопка мови в публічній гілці: ?start=book_pl → одразу польською.
      const chosen = /^book_([a-z]{2})$/.exec(payload)?.[1];
      if (isLang(chosen) && ctx.from) await chooseLang(env.DB, ctx.from.id, chosen);
      await onClientStart(deps, await clientUser(ctx), chat.type);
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
      await showAdminChatPanel(deps, chat.id, thread, ctx.me.username);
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

  // /admin: адмін-панель лише в ЛС (лише для адмінів). У групах — тільки редирект у ЛС.
  bot.command("admin", async (ctx) => {
    if (ctx.chat.type !== "private") {
      await replyDmRedirect(ctx, threadOf(ctx.msg));
      return;
    }
    if (!(await isAdmin(ctx.from?.id))) {
      await ctx.reply(tr((await clientUser(ctx)).lang).adminsOnly);
      return;
    }
    await sendAdminHome(deps, panelUser(ctx));
  });

  // /settings: контакти та адреса клубу (в ЛС — редагування; в закритому адмін-чаті — поточні дані + кнопка переходу).
  bot.command("settings", async (ctx) => {
    const thread = threadOf(ctx.msg);
    if (ctx.chat.type === "private") {
      if (!(await isAdmin(ctx.from?.id))) {
        await ctx.reply(tr((await clientUser(ctx)).lang).adminsOnly);
        return;
      }
      await sendAdminClubSettings(deps, panelUser(ctx));
      return;
    }
    if (!inAdminChannel(ctx.chat.id, thread) || !(await isAdmin(ctx.from?.id))) {
      await replyDmRedirect(ctx, thread);
      return;
    }
    const c = await getClubContactInfo(env.DB, env);
    const val = (s: string) => (s ? esc(s) : "<i>не вказано</i>");
    const cfgUrl = deepLink(env, "cfg", ctx.me?.username);
    const text = [
      "⚙️ <b>Контакти та адреса клубу</b>",
      `📍 <b>Адреса:</b> ${val(c.address)}`,
      `🗺 <b>Google Maps:</b> ${val(c.mapsUrl)}`,
      `📞 <b>Телефон:</b> ${val(c.phone)}`,
      `💬 <b>Адмін:</b> ${val(c.adminUrl)}`,
    ].join("\n");
    await ctx.reply(text, {
      parse_mode: "HTML",
      message_thread_id: thread ?? undefined,
      link_preview_options: { is_disabled: true },
      ...(cfgUrl ? { reply_markup: { inline_keyboard: [[{ text: "⚙️ Змінити контакти", url: cfgUrl }]] } } : {}),
    });
  });

  // /log: останні дії (лише адміністратор; в особистих або в закритому адмін-чаті).
  bot.command("log", async (ctx) => {
    const thread = threadOf(ctx.msg);
    if (!(await isAdmin(ctx.from?.id))) {
      if (ctx.chat.type === "private") await ctx.reply(tr((await clientUser(ctx)).lang).adminsOnly);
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
    await audit(env.DB, { user_id: ctx.from.id, user_name: displayName(ctx.from), action: "bind", details: binding });
  });

  // Кнопки: c:* — клієнт (ЛС); inv:* — запрошення в адміни (ЛС, будь-хто з посиланням);
  // ap:/aw:/ape:/ad:* — адмін-панель (ЛС, лише адмін); a:* — «Прийшов / Не прийшов» (лише адмін, у ЛС або закритому адмін-чаті).
  bot.on("callback_query:data", async (ctx) => {
    const msg = ctx.callbackQuery.message;
    const data = ctx.callbackQuery.data;
    let answered = false;
    const answer = async (r: { toast?: string; alert?: boolean }) => {
      if (answered) return;
      answered = true;
      await ctx.answerCallbackQuery({ text: r.toast, show_alert: r.alert }).catch(() => {});
    };
    const finish = async () => {
      if (!answered) await ctx.answerCallbackQuery().catch(() => {});
    };

    if (!msg) return answer({});
    const q = { data, chat_id: msg.chat.id, message_id: msg.message_id };

    if (data.startsWith("c:") || data.startsWith("inv:")) {
      if (msg.chat.type !== "private") return answer({ toast: tr(detectLang(ctx.from.language_code)).onlyPrivate });
      if (data.startsWith("inv:")) await onInviteAccept(deps, q, panelUser(ctx), data.slice(4), answer);
      else await onClientCallback(deps, { ...q, chat_type: msg.chat.type }, await clientUser(ctx), answer);
      return finish();
    }

    const thread = threadOf(msg as Message);
    if (msg.chat.type !== "private" && !(data.startsWith("a:") && inAdminChannel(msg.chat.id, thread))) {
      return answer({ toast: "Недоступно в цьому чаті." });
    }
    if (!(await isAdmin(ctx.from?.id))) return answer({ toast: "Немає доступу." });

    if (data.startsWith("a:")) {
      const [act, id] = data.slice(2).split("|");
      const status = act === "y" ? "came" : act === "w" ? "waiting" : "no_show";
      await onAttendance(deps, { status, reminderId: Number(id), chat_id: msg.chat.id, message_id: msg.message_id }, { id: ctx.from.id, name: displayName(ctx.from) }, answer);
    } else if (/^(ap|aw|ape|ad):/.test(data)) {
      await onAdminCallback(deps, q, panelUser(ctx), answer);
    } else if (LEGACY_BUTTON.test(data)) {
      await answer({ toast: "Ця кнопка застаріла. Відкрийте 🛠 Адмін-панель: /admin", alert: true });
    }
    return finish();
  });

  // Власник обрав людину кнопкою «👤 Обрати людину» (додати адміна з контактів).
  bot.on("message:users_shared", async (ctx) => {
    if (ctx.chat.type !== "private" || !isOwnerId(ctx.from?.id, env)) return;
    await onAdminPicked(deps, panelUser(ctx), ctx.msg.users_shared);
  });

  // Контакт (номер телефону) дозволено виключно у ЛС клієнта.
  bot.on("message:contact", async (ctx) => {
    if (ctx.chat.type !== "private" || ctx.from?.is_bot) return;
    await onClientContact(
      deps,
      { chat_id: ctx.chat.id, message_id: ctx.msg.message_id, phone_number: ctx.msg.contact.phone_number, chat_type: ctx.chat.type },
      await clientUser(ctx),
    );
  });

  // Текст у ЛС: відповідь адміна на запит бота (пошук, ім'я/контакт) або клієнтський майстер.
  // У групах бот нічого не читає і не розбирає: лише відсилає в ЛС, якщо його покликали.
  bot.on("message:text", async (ctx) => {
    if (ctx.from.is_bot) return;
    const text = ctx.msg.text;

    if (ctx.chat.type === "private") {
      if (text.startsWith("/")) return;
      if (text === CANCEL_PICK_TEXT) {
        await ctx.reply("Добре, нікого не додаю.", { reply_markup: { remove_keyboard: true } });
        return;
      }
      const reply = ctx.msg.reply_to_message;
      if (reply && reply.from?.id === ctx.me.id && (await isAdmin(ctx.from.id))) {
        const handled = await onAdminReply(deps, { chat_id: ctx.chat.id, message_id: ctx.msg.message_id, reply_to: reply.message_id, text }, panelUser(ctx));
        if (handled) return;
      }
      await onClientText(deps, { chat_id: ctx.chat.id, message_id: ctx.msg.message_id, text, chat_type: ctx.chat.type }, await clientUser(ctx));
      return;
    }

    if (text.startsWith("/") || mentionsBot(text, ctx)) await replyDmRedirect(ctx, threadOf(ctx.msg));
  });

  bot.catch((err) => {
    console.error("Помилка в обробнику", safeError(err));
  });

  return bot;
}
