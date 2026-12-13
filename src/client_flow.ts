// Логіка клієнтського самозапису в особистих повідомленнях (`chat.type === 'private'`).
// Покроковий інлайн-майстер у одному повідомленні, «Мої броні», антиспам-ліміт (макс. 2 активні броні),
// ізоляція даних через `PublicSlotSummary`, захист від IDOR і сповіщення виключно у закритий адмін-канал.

import {
  allocateContiguousPCs,
  availableZones,
  complete,
  findAvailableDurations,
  findAvailableStartTimes,
  intervalToBookingTime,
  isOkStatus,
  newBookingId,
  zonePCs,
  type NewBooking,
  type PublicSlotSummary,
  type SheetBooking,
} from "./bookings";
import {
  adminClientCancelledText,
  adminClientRescheduledText,
  adminNewClientBookingText,
  clientConfirmDetails,
  clientConfirmKeyboard,
  clientContactKeyboard,
  clientCountKeyboard,
  clientDateKeyboard,
  clientDurationKeyboard,
  clientEditMenuKeyboard,
  clientInfoText,
  clientMainMenuKeyboard,
  clientNameKeyboard,
  clientPickPcsKeyboard,
  clientTimeKeyboard,
  clientWelcomeText,
  clientZoneKeyboard,
  dateLabel,
  durationLabel,
  esc,
  languageKeyboard,
  pcsLabel,
  type Button,
  type ClientConfirmView,
  type Keyboard,
} from "./card";
import { isAdminAsync } from "./admins";
import { deepLink } from "./config";
import { LockBusyError } from "./db";
import type { CallbackResult, Deps } from "./flow";
import { windowOf } from "./hours";
import { LANG_BUTTON, LANGS, chooseLang, isLang, tr, type Dict, type Lang } from "./i18n";
import { safeError } from "./log";
import { clientReminderKeyboard, onClientReminderConfirm } from "./reminders";
import {
  BookingConflictError,
  BookingMissingError,
  BookingOutOfHoursError,
  BookingOverlapError,
  PcDisabledError,
  SheetFullError,
  WriteVerifyError,
  changeBooking,
  clearBooking,
  loadSettings,
  placeClientBooking,
  readAuthorizedClientBooking,
  readClientOwnBookings,
  readPublicSnapshot,
  verifyBooking,
  type Settings,
} from "./sheet";
import {
  audit,
  clearClientSession,
  getAdminChannel,
  getAuthorizedClientBooking,
  getClientProfile,
  getClientSession,
  getClubContactInfo,
  getDisabledPcSet,
  listClientBookings,
  markClientBookingCancelled,
  saveClientBooking,
  saveClientProfile,
  saveClientSession,
  transitionClientSession,
} from "./store";
import { MIN_PER_DAY, formatDate, formatHHMM, nowAbs, zonedNow } from "./time";
import { businessDay, publicAvailabilityView } from "./views";

export const MAX_CLIENT_BOOKINGS = 2;
export const MAX_CLIENT_PCS = 5;
export const RESCHEDULE_CUTOFF_MIN = 30;
export const CLIENT_NOTE = "клієнт через бот";

export interface ClientUser {
  id: number;
  first_name: string;
  last_name?: string;
  username?: string;
  displayName: string;
  /** Мова інтерфейсу клієнта (uk / pl / en / ru). */
  lang: Lang;
}

/** Достатньо для кроків майстра: хто і якою мовою. */
type U = Pick<ClientUser, "id" | "lang">;

type Answer = (r: CallbackResult) => Promise<void>;

interface ClientWizardData {
  daySerial?: number;
  zone?: string;
  count?: number;
  pickedPcs?: number[];
  preferredPcs?: number[];
  startAbs?: number;
  durationMin?: number;
  pcs?: number[];
  name?: string;
  contact?: string;
  savedPhone?: string;
  phonePromptMsgId?: number;
  editing?: boolean;
  rescheduleId?: string;
}

interface PublicSnapshot {
  busySlots: PublicSlotSummary[];
  settings: Settings;
  disabledPcs?: number[];
}

function activeZonePcs(settings: Settings, zone: string, disabledPcs: readonly number[] | ReadonlySet<number> = []): number[] {
  const set = disabledPcs instanceof Set ? disabledPcs : new Set(disabledPcs);
  return zonePCs(settings.pcList, settings.zones, zone).filter((pc) => !set.has(pc));
}

const now = (d: Deps) => (d.now ? d.now() : new Date());
const tz = (d: Deps) => d.env.TZ || "Europe/Warsaw";
const nowMin = (d: Deps) => nowAbs(tz(d), now(d));
const notModified = (err: unknown) => String(err).includes("message is not modified");

async function editWizard(d: Deps, chatId: number, messageId: number, text: string, reply_markup: Keyboard) {
  await d.api
    .editMessageText(chatId, messageId, text, {
      parse_mode: "HTML",
      reply_markup,
      link_preview_options: { is_disabled: true },
    })
    .catch((err) => {
      if (!notModified(err)) throw err;
    });
}

async function cleanupPhonePrompt(d: Deps, chatId: number, data: ClientWizardData) {
  if (!data.phonePromptMsgId) return;
  await d.api.deleteMessage(chatId, data.phonePromptMsgId).catch(() => {});
  data.phonePromptMsgId = undefined;
  const rm = await d.api
    .sendMessage(chatId, "✓", { reply_markup: { remove_keyboard: true } })
    .catch(() => null);
  if (rm) await d.api.deleteMessage(chatId, rm.message_id).catch(() => {});
}

/** Кнопка-посилання в ЛС бота (адмін-панель): «Відкрити бронь», «Броні на цей день». */
export function openInBotKeyboard(d: Pick<Deps, "env">, text: string, payload: string): Keyboard | undefined {
  const url = deepLink(d.env, payload);
  return url ? { inline_keyboard: [[{ text, url }]] } : undefined;
}

/** Повідомлення з персональними даними — лише в закритий адмін-чат (ADMIN_CHAT_ID); без нього — нікуди. */
export async function notifyAdmins(d: Deps, text: string, reply_markup?: Keyboard) {
  const channel = getAdminChannel(d.env);
  if (!channel) return;
  await d.api
    .sendMessage(channel.chat_id, text, {
      parse_mode: "HTML",
      message_thread_id: channel.thread_id ?? undefined,
      link_preview_options: { is_disabled: true },
      reply_markup,
    })
    .catch((err) => console.error("Сповіщення адміну", safeError(err)));
}

function headerSummary(data: ClientWizardData, pcList: number[], lang: Lang): string {
  const t = tr(lang);
  const lines: string[] = [];
  if (data.daySerial !== undefined) lines.push(`📅 <b>${t.hDate}:</b> ${dateLabel(data.daySerial, lang)}`);
  if (data.zone) lines.push(`💻 <b>${t.hZone}:</b> ${esc(data.zone)}${data.count ? ` · ${t.countBtn(data.count)}` : ""}`);
  if (data.preferredPcs?.length) lines.push(`🔢 <b>${t.hPicked}:</b> ${pcsLabel(data.preferredPcs, pcList, lang)}`);
  if (data.startAbs !== undefined) {
    if (data.durationMin) {
      const endAbs = data.startAbs + data.durationMin;
      const endStr = endAbs % MIN_PER_DAY === 0 ? "24:00" : formatHHMM(endAbs);
      lines.push(`🕒 <b>${t.hTime}:</b> ${formatHHMM(data.startAbs)} – ${endStr} (${durationLabel(data.durationMin, lang)})`);
    } else {
      lines.push(`🕒 <b>${t.hStart}:</b> ${formatHHMM(data.startAbs)}`);
    }
  }
  return lines.join("\n");
}

/* ───────────── відображення кроків майстра (виключно PublicSlotSummary) ───────────── */

async function showDateStep(d: Deps, chatId: number, msgId: number, user: U, data: ClientWizardData, settings: Settings) {
  const t = tr(user.lang);
  const at = nowMin(d);
  const calToday = zonedNow(tz(d), now(d)).serial;
  const bizToday = businessDay(settings.schedule, at);
  await saveClientSession(d.db, { user_id: user.id, message_id: msgId, step: "date", data });
  await editWizard(
    d,
    chatId,
    msgId,
    t.step1,
    clientDateKeyboard(bizToday, calToday, settings.schedule, "c", [], user.lang),
  );
}

async function showZoneStep(d: Deps, chatId: number, msgId: number, user: U, data: ClientWizardData, settings: Settings) {
  const t = tr(user.lang);
  const zones = availableZones(settings.pcList, settings.zones);
  await saveClientSession(d.db, { user_id: user.id, message_id: msgId, step: "zone", data });
  const head = headerSummary(data, settings.pcList, user.lang);
  await editWizard(
    d,
    chatId,
    msgId,
    `${head}\n\n${t.step2}`,
    clientZoneKeyboard(zones, "c", user.lang),
  );
}

async function showCountStep(d: Deps, chatId: number, msgId: number, user: U, data: ClientWizardData, settings: Settings) {
  const t = tr(user.lang);
  const disabled = await getDisabledPcSet(d.db);
  const zPcs = activeZonePcs(settings, data.zone!, disabled);
  await saveClientSession(d.db, { user_id: user.id, message_id: msgId, step: "count", data });
  const head = headerSummary({ ...data, count: undefined, preferredPcs: undefined }, settings.pcList, user.lang);
  if (!zPcs.length) {
    await editWizard(d, chatId, msgId, `${head}\n\n${t.pcUnavailable}`, {
      inline_keyboard: [
        [
          { text: t.back, callback_data: "c:back" },
          { text: t.cancel, callback_data: "c:cancel" },
        ],
      ],
    });
    return;
  }
  await editWizard(
    d,
    chatId,
    msgId,
    `${head}\n\n${t.countTitle}`,
    clientCountKeyboard(zPcs.length, MAX_CLIENT_PCS, "c", true, user.lang),
  );
}

async function showPickPcsStep(d: Deps, chatId: number, msgId: number, user: U, data: ClientWizardData, settings: Settings) {
  const t = tr(user.lang);
  const disabled = await getDisabledPcSet(d.db);
  const zPcs = activeZonePcs(settings, data.zone!, disabled);
  const selected = (data.pickedPcs ?? []).filter((pc) => zPcs.includes(pc));
  await saveClientSession(d.db, { user_id: user.id, message_id: msgId, step: "pick_pcs", data });
  const head = headerSummary({ ...data, count: undefined, preferredPcs: undefined }, settings.pcList, user.lang);
  if (!zPcs.length) {
    await editWizard(d, chatId, msgId, `${head}\n\n${t.pcUnavailable}`, {
      inline_keyboard: [
        [
          { text: t.back, callback_data: "c:back" },
          { text: t.cancel, callback_data: "c:cancel" },
        ],
      ],
    });
    return;
  }
  await editWizard(
    d,
    chatId,
    msgId,
    `${head}\n\n${t.pickTitle(MAX_CLIENT_PCS)}`,
    clientPickPcsKeyboard(zPcs, selected, "c", [], user.lang),
  );
}

async function showTimeStep(
  d: Deps,
  chatId: number,
  msgId: number,
  user: U,
  data: ClientWizardData,
  pub: PublicSnapshot,
  customNotice?: string,
) {
  const t = tr(user.lang);
  const zPcs = activeZonePcs(pub.settings, data.zone!, pub.disabledPcs);
  const slots = findAvailableStartTimes({
    daySerial: data.daySerial!,
    schedule: pub.settings.schedule,
    zonePcs: zPcs,
    count: data.count!,
    bookings: pub.busySlots,
    nowAbs: nowMin(d),
    stepMinutes: 60,
    minDurationMinutes: 60,
    preferredPcs: data.preferredPcs,
  });
  await saveClientSession(d.db, { user_id: user.id, message_id: msgId, step: "time", data });
  const head = headerSummary({ ...data, startAbs: undefined, durationMin: undefined }, pub.settings.pcList, user.lang);
  if (!slots.length) {
    await editWizard(
      d,
      chatId,
      msgId,
      `${head}\n\n😔 ${customNotice ?? t.noHours}`,
      {
        inline_keyboard: [
          [
            { text: t.back, callback_data: "c:back" },
            { text: t.cancel, callback_data: "c:cancel" },
          ],
        ],
      },
    );
    return;
  }
  const prompt = customNotice ?? t.step3;
  await editWizard(d, chatId, msgId, `${head}\n\n${prompt}`, clientTimeKeyboard(slots, data.daySerial!, "c", user.lang));
}

async function showDurationStep(d: Deps, chatId: number, msgId: number, user: U, data: ClientWizardData, pub: PublicSnapshot) {
  const t = tr(user.lang);
  const zPcs = activeZonePcs(pub.settings, data.zone!, pub.disabledPcs);
  const options = findAvailableDurations({
    startAbs: data.startAbs!,
    schedule: pub.settings.schedule,
    zonePcs: zPcs,
    count: data.count!,
    bookings: pub.busySlots,
    preferredPcs: data.preferredPcs,
  });
  await saveClientSession(d.db, { user_id: user.id, message_id: msgId, step: "duration", data });
  const head = headerSummary({ ...data, durationMin: undefined }, pub.settings.pcList, user.lang);
  if (!options.length) {
    await editWizard(d, chatId, msgId, `${head}\n\n${t.noSlotsFromTime}`, {
      inline_keyboard: [
        [
          { text: t.back, callback_data: "c:back" },
          { text: t.cancel, callback_data: "c:cancel" },
        ],
      ],
    });
    return;
  }
  await editWizard(
    d,
    chatId,
    msgId,
    `${head}\n\n${t.step4}`,
    clientDurationKeyboard(options, "c", user.lang),
  );
}

async function showNameStep(d: Deps, chatId: number, msgId: number, user: ClientUser, data: ClientWizardData, settings: Settings) {
  const t = tr(user.lang);
  await saveClientSession(d.db, { user_id: user.id, message_id: msgId, step: "name", data });
  const tgName = [user.first_name, user.last_name].filter(Boolean).join(" ").trim();
  const profile = await getClientProfile(d.db, user.id);
  const head = headerSummary(data, settings.pcList, user.lang);
  await editWizard(
    d,
    chatId,
    msgId,
    `${head}\n\n${t.step5}`,
    clientNameKeyboard(tgName, user.lang, profile?.name ?? ""),
  );
}

async function enterPhoneInput(
  d: Deps,
  chatId: number,
  msgId: number,
  user: ClientUser,
  data: ClientWizardData,
  settings: Settings,
  errorText?: string,
) {
  const t = tr(user.lang);
  const profile = await getClientProfile(d.db, user.id);
  const savedPhone = profile?.phone ?? "";
  const head = headerSummary(data, settings.pcList, user.lang);
  const body = errorText ?? t.step6Phone;
  await editWizard(d, chatId, msgId, `${head}\n\n${body}`, clientContactKeyboard(false, user.lang, savedPhone));
  if (!data.phonePromptMsgId) {
    const sent = await d.api.sendMessage(chatId, t.phonePrompt, {
      reply_markup: {
        keyboard: [[{ text: t.sharePhone, request_contact: true }]],
        resize_keyboard: true,
        one_time_keyboard: true,
      },
    });
    data.phonePromptMsgId = sent.message_id;
  }
  await saveClientSession(d.db, { user_id: user.id, message_id: msgId, step: "phone_input", data });
}

async function showContactStep(d: Deps, chatId: number, msgId: number, user: ClientUser, data: ClientWizardData, settings: Settings) {
  const t = tr(user.lang);
  if (user.username) {
    const profile = await getClientProfile(d.db, user.id);
    await saveClientSession(d.db, { user_id: user.id, message_id: msgId, step: "contact", data });
    const head = headerSummary(data, settings.pcList, user.lang);
    await editWizard(
      d,
      chatId,
      msgId,
      `${head}\n\n${t.step6Username(esc(user.username))}`,
      clientContactKeyboard(true, user.lang, profile?.phone ?? ""),
    );
  } else {
    await enterPhoneInput(d, chatId, msgId, user, data, settings);
  }
}

async function showConfirmStep(d: Deps, chatId: number, msgId: number, user: U, data: ClientWizardData, settings: Settings) {
  const t = tr(user.lang);
  await saveClientSession(d.db, { user_id: user.id, message_id: msgId, step: "confirm", data });
  const details = clientConfirmDetails(viewOf(data), settings.pcList, user.lang);
  await editWizard(
    d,
    chatId,
    msgId,
    `${t.confirmTitle}\n\n${details}\n\n${t.confirmHint}`,
    clientConfirmKeyboard(user.lang),
  );
}

/* ───────────── «Мої броні» та захист від IDOR ───────────── */

async function showMyBookings(d: Deps, chatId: number, msgId: number, user: U) {
  const t = tr(user.lang);
  const { bookings, settings } = await readClientOwnBookings(d.sheet, d.db, user.id, nowMin(d));
  if (!bookings.length) {
    await editWizard(
      d,
      chatId,
      msgId,
      t.myEmpty,
      {
        inline_keyboard: [
          [{ text: t.bookPc, callback_data: "c:book" }],
          [{ text: t.mainMenu, callback_data: "c:menu" }],
        ],
      },
    );
    return;
  }

  const blocks = bookings.map((b, i) => {
    const endStr = b.end % MIN_PER_DAY === 0 ? "24:00" : formatHHMM(b.end);
    return `${i + 1}. 📅 <b>${dateLabel(b.date, user.lang)}</b> · ${formatHHMM(b.start)}–${endStr}\n   💻 ${pcsLabel(b.pcs, settings.pcList, user.lang)}${b.zone ? ` (${esc(b.zone)})` : ""} · 👤 ${esc(b.name)}`;
  });
  const actionRows = bookings.map((b) => [
    { text: t.detailsBtn(`${formatDate(b.date).slice(0, 5)} ${formatHHMM(b.start)}`), callback_data: `c:myview:${b.id}` },
    { text: t.cancel, callback_data: `c:mycan:${b.id}` },
  ]);
  await editWizard(
    d,
    chatId,
    msgId,
    `${t.myTitle(bookings.length, MAX_CLIENT_BOOKINGS)}\n\n${blocks.join("\n\n")}`,
    {
      inline_keyboard: [...actionRows, [{ text: t.mainMenu, callback_data: "c:menu" }]],
    },
  );
}

async function performClientCancel(
  d: Deps,
  bookingId: string,
  chatId: number,
  msgId: number,
  user: ClientUser,
  answer: Answer,
) {
  const t = tr(user.lang);
  const authorized = await readAuthorizedClientBooking(d.sheet, d.db, bookingId, user.id, d.env);
  if (!authorized) {
    await answer({ toast: t.unavailable });
    return;
  }
  await answer({ toast: t.cancelling });

  await clearBooking(d.sheet, bookingId);
  await markClientBookingCancelled(d.db, bookingId);
  await audit(d.db, {
    user_id: user.id,
    user_name: user.displayName,
    action: "client_cancel",
    card_id: bookingId,
  });

  const day = businessDay(authorized.settings.schedule, authorized.booking.start);
  await notifyAdmins(d, adminClientCancelledText(authorized.booking, authorized.settings.pcList), openInBotKeyboard(d, "📅 Броні на цей день", `day_${day}`));
  await editWizard(d, chatId, msgId, t.cancelledDone, {
    inline_keyboard: [
      [
        { text: t.myBookings, callback_data: "c:my" },
        { text: t.home, callback_data: "c:menu" },
      ],
    ],
  });
}

/* ───────────── підтвердження броні (c:ok) ───────────── */

/** Ліміт активних броней досягнуто (перевіряється під замком запису, на свіжій таблиці). */
class ClientLimitError extends Error {}
/** Не вдалося прив'язати бронь до клієнта в D1 — у таблицю нічого не писали. */
class ClientLinkError extends Error {
  constructor() {
    super("Не вдалося прив'язати бронь до клієнта в D1");
  }
}

const LINK_ATTEMPTS = 3;

const viewOf = (data: ClientWizardData): ClientConfirmView => ({
  startAbs: data.startAbs!,
  durationMin: data.durationMin!,
  zone: data.zone!,
  pcs: data.pcs!,
  name: data.name!,
  contact: data.contact!,
});

const doneKeyboard = (t: Dict): Keyboard => ({
  inline_keyboard: [
    [{ text: t.myBookings, callback_data: "c:my" }],
    [{ text: t.home, callback_data: "c:menu" }],
  ],
});

/** Прив'язати ID броні до клієнта в D1, з повторними спробами. */
async function linkClientBooking(d: Deps, id: string, userId: number): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await saveClientBooking(d.db, id, userId);
      return;
    } catch (err) {
      console.error("Прив'язка броні до клієнта в D1", id, `спроба ${attempt}/${LINK_ATTEMPTS}`, safeError(err));
      if (attempt >= LINK_ATTEMPTS) throw new ClientLinkError();
      await new Promise((r) => setTimeout(r, 250 * attempt));
    }
  }
}

/** Під замком запису: скільки в клієнта активних майбутніх броней у свіжій таблиці (як «Мої броні»). */
async function assertClientLimit(d: Deps, fresh: SheetBooking[], userId: number, newId: string): Promise<void> {
  const mine = new Set((await listClientBookings(d.db, userId)).map((r) => r.booking_id));
  mine.delete(newId);
  const at = nowMin(d);
  const active = new Set<string>();
  for (const raw of fresh) {
    if (!raw.botId || !mine.has(raw.botId)) continue;
    const b = complete(raw);
    if (b && b.end > at) active.add(raw.botId);
  }
  if (active.size >= MAX_CLIENT_BOOKINGS) throw new ClientLimitError();
}

export type VerifyOutcome = { kind: "ok"; statuses: string[] } | { kind: "missing"; reason: string } | { kind: "later" };

/** Перечитати бронь після запису (U/K), у межах бюджету waitUntil. Спільне для клієнта й адмін-панелі. */
export async function verifyWrittenBooking(d: Deps, id: string, expected: number): Promise<VerifyOutcome> {
  const budget = d.deadline - Date.now() - 1_500;
  if (budget < 3_000) return { kind: "later" };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      verifyBooking(d.sheet, id, expected),
      new Promise<null>((r) => {
        timer = setTimeout(() => r(null), budget);
      }),
    ]);
    return result ? { kind: "ok", statuses: result.statuses } : { kind: "later" };
  } catch (err) {
    if (err instanceof WriteVerifyError) return { kind: "missing", reason: err.message };
    console.error("Перевірка клієнтської броні", id, safeError(err));
    return { kind: "later" };
  } finally {
    clearTimeout(timer);
  }
}

/** Повернути клієнта на крок підтвердження з поясненням і кнопками «Підтвердити / Змінити / Скасувати». */
async function showConfirmRetry(
  d: Deps,
  q: { chat_id: number; message_id: number },
  user: U,
  data: ClientWizardData,
  settings: Settings | null,
  notice: string,
) {
  const t = tr(user.lang);
  await saveClientSession(d.db, { user_id: user.id, message_id: q.message_id, step: "confirm", data });
  const details = settings ? `\n\n${clientConfirmDetails(viewOf(data), settings.pcList, user.lang)}` : "";
  await editWizard(
    d,
    q.chat_id,
    q.message_id,
    `⚠️ ${notice}${details}\n\n${t.retryHint}`,
    clientConfirmKeyboard(user.lang),
  );
}

/**
 * [✅ Підтвердити бронь]. Порядок: прив'язка в D1 → запис у таблицю під замком (там же — ліміт броней,
 * години й накладки на свіжих даних) → перечитування. Так у таблиці не з'являється бронь без власника:
 * якщо D1 недоступна, у таблицю нічого не пишемо, а зайвий запис у D1 без рядка в таблиці нічого не показує.
 */
async function confirmClientBooking(
  d: Deps,
  q: { chat_id: number; message_id: number },
  user: ClientUser,
  data: ClientWizardData,
  answer: Answer,
): Promise<void> {
  const t = tr(user.lang);
  if (!(await transitionClientSession(d.db, user.id, "confirm", "saving"))) {
    return answer({ toast: t.processing });
  }
  await answer({ toast: t.writingToast });
  await editWizard(d, q.chat_id, q.message_id, t.writing, { inline_keyboard: [] });

  const { date, from, to } = intervalToBookingTime(data.startAbs!, data.startAbs! + data.durationMin!);
  const booking: NewBooking = { date, pcs: data.pcs!, from, to, name: data.name!, contact: data.contact!, note: CLIENT_NOTE };
  const id = newBookingId(now(d).getTime());
  let settings: Settings | null = null;
  let linked = false;
  let rows: number[];
  try {
    settings = await loadSettings(d.sheet);
    await linkClientBooking(d, id, user.id);
    linked = true;
    rows = await placeClientBooking(d.sheet, booking, id, settings.pcList, settings.schedule, settings.zones, {
      beforeWrite: (fresh) => assertClientLimit(d, fresh, user.id, id),
    });
  } catch (err) {
    return onConfirmError(d, q, user, data, settings, { id, linked }, err);
  }

  await clearClientSession(d.db, user.id);
  await saveClientProfile(d.db, user.id, {
    name: data.name,
    ...(data.savedPhone ? { phone: data.savedPhone } : {}),
  }).catch(() => {});
  await audit(d.db, {
    user_id: user.id,
    user_name: user.displayName,
    action: "client_book",
    card_id: id,
    details: { rows, pcs: booking.pcs, date: booking.date, from: booking.from, to: booking.to },
  });
  const view = viewOf(data);
  const details = clientConfirmDetails(view, settings.pcList, user.lang);
  const adminText = adminNewClientBookingText(view, settings.pcList);
  // Бронь уже в таблиці: збій Telegram на редагуванні не має зупиняти сповіщення адмінам і перевірку.
  const show = (text: string, kb: Keyboard) =>
    editWizard(d, q.chat_id, q.message_id, text, kb).catch((err) => console.error("Повідомлення клієнту про бронь", id, safeError(err)));
  // Перечитування таблиці після запису йде ~17 с — показуємо бронь одразу, з явним статусом «перевіряється».
  await show(`${t.written}\n\n${details}\n\n${t.checkingSheet}`, { inline_keyboard: [] });
  await notifyAdmins(d, adminText, openInBotKeyboard(d, "🔎 Відкрити бронь", `bk_${id}`));

  const outcome = await verifyWrittenBooking(d, id, rows.length);
  if (outcome.kind === "missing") {
    await audit(d.db, { user_id: user.id, user_name: user.displayName, action: "client_verify_error", card_id: id, details: outcome.reason });
    await notifyAdmins(
      d,
      `❗ Бронь клієнта <code>${esc(id)}</code> не підтвердилась у таблиці: ${esc(outcome.reason)}\n${adminText}`,
      openInBotKeyboard(d, "🔎 Відкрити бронь", `bk_${id}`),
    );
    await show(`${t.notConfirmed}\n\n${details}\n\n${t.adminNotified}`, doneKeyboard(t));
    return;
  }
  if (outcome.kind === "ok" && !outcome.statuses.every(isOkStatus)) {
    const k = outcome.statuses.join(" | ");
    await audit(d.db, { action: "client_verify_mismatch", card_id: id, details: { k } });
    await notifyAdmins(
      d,
      `⚠ Для броні клієнта <code>${esc(id)}</code> таблиця показує «${esc(k)}» — перевірте.\n${adminText}`,
      openInBotKeyboard(d, "🔎 Відкрити бронь", `bk_${id}`),
    );
  }
  const title = outcome.kind === "ok" ? t.confirmed : t.written;
  await show(`${title}\n\n${details}\n\n${t.seeYou}`, doneKeyboard(t));
}

async function onConfirmError(
  d: Deps,
  q: { chat_id: number; message_id: number },
  user: ClientUser,
  data: ClientWizardData,
  settings: Settings | null,
  attempt: { id: string; linked: boolean },
  err: unknown,
): Promise<void> {
  const t = tr(user.lang);
  // Ці помилки виникають до запису в таблицю — прив'язку в D1 можна закрити.
  const beforeWrite =
    err instanceof ClientLimitError ||
    err instanceof BookingConflictError ||
    err instanceof BookingOutOfHoursError ||
    err instanceof PcDisabledError ||
    err instanceof SheetFullError ||
    err instanceof LockBusyError;
  if (attempt.linked && beforeWrite) {
    await markClientBookingCancelled(d.db, attempt.id).catch((e) => console.error("Закриття прив'язки броні", attempt.id, safeError(e)));
  }

  if (err instanceof ClientLimitError) {
    await clearClientSession(d.db, user.id);
    await editWizard(
      d,
      q.chat_id,
      q.message_id,
      t.limitAtConfirm(MAX_CLIENT_BOOKINGS),
      {
        inline_keyboard: [
          [{ text: t.myBookings, callback_data: "c:my" }],
          [{ text: t.mainMenu, callback_data: "c:menu" }],
        ],
      },
    );
    return;
  }

  if (err instanceof PcDisabledError && settings) {
    await saveClientSession(d.db, { user_id: user.id, message_id: q.message_id, step: "confirm", data });
    const head = headerSummary(data, settings.pcList, user.lang);
    await editWizard(d, q.chat_id, q.message_id, `${head}\n\n${t.pcUnavailable}`, {
      inline_keyboard: [
        [
          { text: t.editZone, callback_data: "c:ed:zone" },
          { text: t.cancel, callback_data: "c:cancel" },
        ],
      ],
    });
    return;
  }

  if (err instanceof BookingConflictError && settings) {
    const disabled = await getDisabledPcSet(d.db);
    const zPcs = activeZonePcs(settings, data.zone!, disabled);
    const slots = findAvailableStartTimes({
      daySerial: data.daySerial!,
      schedule: settings.schedule,
      zonePcs: zPcs,
      count: data.count!,
      bookings: err.busySlots,
      nowAbs: nowMin(d),
      stepMinutes: 60,
      minDurationMinutes: 60,
      preferredPcs: data.preferredPcs,
    });
    const nearest = [...slots]
      .sort((a, b) => Math.abs(a - data.startAbs!) - Math.abs(b - data.startAbs!))
      .slice(0, 8)
      .sort((a, b) => a - b);

    const nextData: ClientWizardData = {
      daySerial: data.daySerial,
      zone: data.zone,
      count: data.count,
      preferredPcs: data.preferredPcs,
      name: data.name,
      contact: data.contact,
    };
    await saveClientSession(d.db, { user_id: user.id, message_id: q.message_id, step: "time", data: nextData });
    const head = headerSummary(nextData, settings.pcList, user.lang);
    if (nearest.length) {
      await editWizard(
        d,
        q.chat_id,
        q.message_id,
        `${head}\n\n${t.takenPickNearest}`,
        clientTimeKeyboard(nearest, data.daySerial!, "c", user.lang),
      );
    } else {
      await editWizard(
        d,
        q.chat_id,
        q.message_id,
        `${head}\n\n${t.takenNoMore}`,
        {
          inline_keyboard: [
            [
              { text: t.back, callback_data: "c:back" },
              { text: t.cancel, callback_data: "c:cancel" },
            ],
          ],
        },
      );
    }
    return;
  }

  if (err instanceof BookingOutOfHoursError || err instanceof SheetFullError) {
    await saveClientSession(d.db, { user_id: user.id, message_id: q.message_id, step: "confirm", data });
    await editWizard(d, q.chat_id, q.message_id, `⚠️ ${err instanceof SheetFullError ? t.sheetFull : t.outOfHours}`, {
      inline_keyboard: [
        [
          { text: t.back, callback_data: "c:back" },
          { text: t.home, callback_data: "c:menu" },
        ],
      ],
    });
    return;
  }

  if (err instanceof LockBusyError) {
    return showConfirmRetry(d, q, user, data, settings, t.lockBusy);
  }

  // Збій прив'язки вже залоговано в linkClientBooking (кожна спроба).
  if (!(err instanceof ClientLinkError)) console.error("Запис клієнтської броні", attempt.id, safeError(err));
  if (attempt.linked) {
    // Помилка під час запису в таблицю: рядок міг і записатися. Прив'язку в D1 лишаємо (без рядка вона нічого
    // не показує), а адмінам — сигнал перевірити таблицю.
    await audit(d.db, { user_id: user.id, user_name: user.displayName, action: "client_book_error", card_id: attempt.id, details: String(err) });
    await notifyAdmins(
      d,
      `❗ Запис броні клієнта <code>${esc(attempt.id)}</code> завершився помилкою — рядок міг записатися. Перевірте таблицю (колонка U).` +
        (settings ? `\n${adminNewClientBookingText(viewOf(data), settings.pcList)}` : ""),
    );
  }
  await showConfirmRetry(d, q, user, data, settings, t.writeFailed);
}

/* ───────────── публічні обробники (тільки chatType === 'private') ───────────── */

export async function onClientStart(d: Deps, user: ClientUser, chatType: string = "private"): Promise<void> {
  if (chatType !== "private") return;
  const existing = await getClientSession(d.db, user.id);
  if (existing) {
    const data = JSON.parse(existing.data) as ClientWizardData;
    await cleanupPhonePrompt(d, user.id, data);
    await clearClientSession(d.db, user.id);
  }
  await d.api.sendMessage(user.id, clientWelcomeText(user.lang), {
    parse_mode: "HTML",
    reply_markup: clientMainMenuKeyboard(await isAdminAsync(d.db, user.id, d.env), user.lang),
    link_preview_options: { is_disabled: true },
  });
}

export async function onClientCallback(
  d: Deps,
  q: { data: string; chat_id: number; message_id: number; chat_type?: string },
  user: ClientUser,
  answer: Answer,
): Promise<void> {
  const t = tr(user.lang);
  if ((q.chat_type ?? "private") !== "private") {
    await answer({ toast: t.onlyPrivate });
    return;
  }
  try {
    await handleClientCallback(d, q, user, answer);
  } catch (err) {
    console.error("Помилка клієнтського меню", q.data.split(":")[1] ?? "unknown", safeError(err));
    await answer({});
    await editWizard(
      d,
      q.chat_id,
      q.message_id,
      t.tempError,
      { inline_keyboard: [[{ text: t.mainMenu, callback_data: "c:menu" }]] },
    ).catch(() => {});
  }
}

async function handleClientCallback(
  d: Deps,
  q: { data: string; chat_id: number; message_id: number },
  user: ClientUser,
  answer: Answer,
): Promise<void> {
  const t = tr(user.lang);
  const dataStr = q.data;

  // 🌐 Мова: список мов → обрати → головне меню новою мовою.
  if (dataStr === "c:lang") {
    await answer({});
    await editWizard(d, q.chat_id, q.message_id, t.chooseLanguage, languageKeyboard(LANGS.map((l) => ({ lang: l, text: LANG_BUTTON[l] })), user.lang));
    return;
  }
  if (dataStr.startsWith("c:lang:")) {
    const lang = dataStr.slice("c:lang:".length);
    if (!isLang(lang)) return answer({});
    await chooseLang(d.db, user.id, lang);
    await answer({ toast: tr(lang).languageSaved });
    await editWizard(d, q.chat_id, q.message_id, clientWelcomeText(lang), clientMainMenuKeyboard(await isAdminAsync(d.db, user.id, d.env), lang));
    return;
  }

  // Нагадування клієнту за 30 хв (з обов'язковою перевіркою власника для кожної дії)
  if (dataStr.startsWith("c:rem:")) {
    const rest = dataStr.slice("c:rem:".length);
    const sep = rest.indexOf(":");
    const act = sep === -1 ? rest : rest.slice(0, sep);
    const bookingId = sep === -1 ? "" : rest.slice(sep + 1);
    const who = { id: user.id, name: user.displayName };

    if (act === "ok") {
      return onClientReminderConfirm(d, bookingId, { chat_id: q.chat_id, message_id: q.message_id }, who, answer, user.lang);
    }
    if (act === "can") {
      const owner = await getAuthorizedClientBooking(d.db, bookingId, user.id, d.env);
      if (!owner) return answer({ toast: t.unavailable });
      await answer({});
      await editWizard(d, q.chat_id, q.message_id, t.remCancelAsk, {
        inline_keyboard: [
          [{ text: t.yesCancel, callback_data: `c:rem:canok:${bookingId}` }],
          [{ text: t.back, callback_data: `c:rem:back:${bookingId}` }],
        ],
      });
      return;
    }
    if (act === "back") {
      const owner = await getAuthorizedClientBooking(d.db, bookingId, user.id, d.env);
      if (!owner) return answer({ toast: t.unavailable });
      await answer({});
      const row = await d.db
        .prepare("SELECT text FROM sent_reminders WHERE chat_id = ?1 AND message_id = ?2")
        .bind(q.chat_id, q.message_id)
        .first<{ text: string | null }>();
      await editWizard(
        d,
        q.chat_id,
        q.message_id,
        row?.text ?? t.remDefault,
        clientReminderKeyboard(bookingId, user.lang),
      );
      return;
    }
    if (act === "canok") {
      return performClientCancel(d, bookingId, q.chat_id, q.message_id, user, answer);
    }
    return answer({});
  }

  // Головне меню
  if (dataStr === "c:menu") {
    await answer({});
    const existing = await getClientSession(d.db, user.id);
    if (existing) {
      await cleanupPhonePrompt(d, q.chat_id, JSON.parse(existing.data) as ClientWizardData);
      await clearClientSession(d.db, user.id);
    }
    await editWizard(d, q.chat_id, q.message_id, clientWelcomeText(user.lang), clientMainMenuKeyboard(await isAdminAsync(d.db, user.id, d.env), user.lang));
    return;
  }

  if (dataStr === "c:info") {
    await answer({});
    const pub = await readPublicSnapshot(d.sheet);
    const disabledSet = new Set(pub.disabledPcs ?? []);
    const contact = await getClubContactInfo(d.db, d.env);
    const availability = publicAvailabilityView(pub.busySlots, pub.settings, nowMin(d), user.lang, disabledSet);
    const linkRow: Button[] = [];
    if (contact.mapsUrl) linkRow.push({ text: t.openMaps, url: contact.mapsUrl });
    if (contact.adminUrl) linkRow.push({ text: t.contactAdminBtn, url: contact.adminUrl });
    await editWizard(d, q.chat_id, q.message_id, `${clientInfoText(pub.settings, user.lang, contact, disabledSet)}\n\n${availability}`, {
      inline_keyboard: [
        [{ text: t.bookPc, callback_data: "c:book" }],
        ...(linkRow.length ? [linkRow] : []),
        [{ text: t.mainMenu, callback_data: "c:menu" }],
      ],
    });
    return;
  }

  if (dataStr === "c:my") {
    await answer({ toast: t.updating });
    await showMyBookings(d, q.chat_id, q.message_id, user);
    return;
  }

  if (dataStr.startsWith("c:myview:")) {
    const bookingId = dataStr.slice("c:myview:".length);
    return showBookingDetailsCard(d, q.chat_id, q.message_id, user, bookingId, answer);
  }

  if (dataStr.startsWith("c:myres:")) {
    const bookingId = dataStr.slice("c:myres:".length);
    return startClientReschedule(d, q.chat_id, q.message_id, user, bookingId, answer);
  }

  if (dataStr.startsWith("c:rs:")) {
    return onRescheduleCallback(d, q, user, dataStr, answer);
  }

  if (dataStr.startsWith("c:mycan:")) {
    const bookingId = dataStr.slice("c:mycan:".length);
    const owner = await getAuthorizedClientBooking(d.db, bookingId, user.id, d.env);
    if (!owner) return answer({ toast: t.unavailable });
    await answer({});
    await editWizard(d, q.chat_id, q.message_id, t.confirmCancelTitle, {
      inline_keyboard: [
        [{ text: t.yesCancel, callback_data: `c:mycanok:${bookingId}` }],
        [{ text: t.back, callback_data: "c:my" }],
      ],
    });
    return;
  }

  if (dataStr.startsWith("c:mycanok:")) {
    const bookingId = dataStr.slice("c:mycanok:".length);
    return performClientCancel(d, bookingId, q.chat_id, q.message_id, user, answer);
  }

  // Старт нового бронювання + перевірка антиспам-ліміту (макс. 2 активні броні)
  if (dataStr === "c:book") {
    await answer({});
    const existing = await getClientSession(d.db, user.id);
    if (existing) {
      await cleanupPhonePrompt(d, q.chat_id, JSON.parse(existing.data) as ClientWizardData);
      await clearClientSession(d.db, user.id);
    }
    const { bookings, settings } = await readClientOwnBookings(d.sheet, d.db, user.id, nowMin(d));
    if (bookings.length >= MAX_CLIENT_BOOKINGS) {
      await editWizard(
        d,
        q.chat_id,
        q.message_id,
        t.limitReached(MAX_CLIENT_BOOKINGS),
        {
          inline_keyboard: [
            [{ text: t.myBookings, callback_data: "c:my" }],
            [{ text: t.mainMenu, callback_data: "c:menu" }],
          ],
        },
      );
      return;
    }
    await showDateStep(d, q.chat_id, q.message_id, user, {}, settings);
    return;
  }

  // Далі — кроки активної сесії майстра
  const session = await getClientSession(d.db, user.id);
  if (dataStr === "c:cancel") {
    await answer({ toast: t.bookingCancelledToast });
    if (session) {
      await cleanupPhonePrompt(d, q.chat_id, JSON.parse(session.data) as ClientWizardData);
      await clearClientSession(d.db, user.id);
    }
    await editWizard(d, q.chat_id, q.message_id, clientWelcomeText(user.lang), clientMainMenuKeyboard(await isAdminAsync(d.db, user.id, d.env), user.lang));
    return;
  }

  if (!session || (session.message_id !== null && session.message_id !== q.message_id)) {
    return answer({ toast: t.staleForm });
  }

  const data = JSON.parse(session.data) as ClientWizardData;

  if (dataStr === "c:back") {
    await answer({});
    const settings = await loadSettings(d.sheet);
    switch (session.step) {
      case "zone":
        return showDateStep(d, q.chat_id, q.message_id, user, {}, settings);
      case "count":
        return showZoneStep(d, q.chat_id, q.message_id, user, { daySerial: data.daySerial }, settings);
      case "pick_pcs":
        return showCountStep(d, q.chat_id, q.message_id, user, { daySerial: data.daySerial, zone: data.zone }, settings);
      case "time":
        if (data.preferredPcs?.length) {
          return showPickPcsStep(
            d,
            q.chat_id,
            q.message_id,
            user,
            { daySerial: data.daySerial, zone: data.zone, pickedPcs: data.preferredPcs },
            settings,
          );
        }
        return showCountStep(d, q.chat_id, q.message_id, user, { daySerial: data.daySerial, zone: data.zone }, settings);
      case "duration": {
        const pub = await readPublicSnapshot(d.sheet);
        return showTimeStep(d, q.chat_id, q.message_id, user, data, pub);
      }
      case "name": {
        const pub = await readPublicSnapshot(d.sheet);
        return showDurationStep(d, q.chat_id, q.message_id, user, data, pub);
      }
      case "name_input":
        return showNameStep(d, q.chat_id, q.message_id, user, data, settings);
      case "contact":
        return showNameStep(d, q.chat_id, q.message_id, user, data, settings);
      case "phone_input":
        await cleanupPhonePrompt(d, q.chat_id, data);
        if (user.username) return showContactStep(d, q.chat_id, q.message_id, user, data, settings);
        return showNameStep(d, q.chat_id, q.message_id, user, data, settings);
      case "confirm":
        return showContactStep(d, q.chat_id, q.message_id, user, data, settings);
      default:
        return showDateStep(d, q.chat_id, q.message_id, user, {}, settings);
    }
  }

  // Крок 1: Дата
  if (dataStr.startsWith("c:d:")) {
    const daySerial = Number(dataStr.slice("c:d:".length));
    const settings = await loadSettings(d.sheet);
    const w = windowOf(settings.schedule, daySerial);
    if (!Number.isInteger(daySerial) || w.end <= w.start) {
      return answer({ toast: t.closedDay });
    }
    if (daySerial < businessDay(settings.schedule, nowMin(d))) {
      return answer({ toast: t.pastDay });
    }
    await answer({});
    data.daySerial = daySerial;
    data.startAbs = undefined;
    data.durationMin = undefined;
    data.pcs = undefined;
    data.editing = false;
    return showZoneStep(d, q.chat_id, q.message_id, user, data, settings);
  }

  // Крок 2а: Зона
  if (dataStr.startsWith("c:z:")) {
    const idx = Number(dataStr.slice("c:z:".length));
    const settings = await loadSettings(d.sheet);
    const zones = availableZones(settings.pcList, settings.zones);
    const zone = zones[idx];
    if (!zone) return answer({ toast: t.zoneNotFound });
    await answer({});
    data.zone = zone;
    data.count = undefined;
    data.pickedPcs = undefined;
    data.preferredPcs = undefined;
    data.startAbs = undefined;
    data.durationMin = undefined;
    data.pcs = undefined;
    return showCountStep(d, q.chat_id, q.message_id, user, data, settings);
  }

  // Крок 2б: Кількість ПК
  if (dataStr.startsWith("c:n:")) {
    const count = Number(dataStr.slice("c:n:".length));
    if (!Number.isInteger(count) || count < 1 || count > MAX_CLIENT_PCS) {
      return answer({ toast: t.badCount });
    }
    await answer({ toast: t.searching });
    data.count = count;
    data.preferredPcs = undefined;
    data.pickedPcs = undefined;
    const pub = await readPublicSnapshot(d.sheet);
    return showTimeStep(d, q.chat_id, q.message_id, user, data, pub);
  }

  if (dataStr === "c:more") {
    await answer({});
    const settings = await loadSettings(d.sheet);
    const contact = await getClubContactInfo(d.db, d.env);
    const head = headerSummary(data, settings.pcList, user.lang);
    const body = `${head}\n\n${t.moreTitle(MAX_CLIENT_PCS)}${contact.phone ? `\n\n📞 ${esc(contact.phone)}` : ""}`;
    await editWizard(
      d,
      q.chat_id,
      q.message_id,
      body,
      {
        inline_keyboard: [
          ...(contact.adminUrl ? [[{ text: t.contactAdminBtn, url: contact.adminUrl }]] : []),
          [
            { text: t.upToMax(MAX_CLIENT_PCS), callback_data: "c:back" },
            { text: t.home, callback_data: "c:menu" },
          ],
        ],
      },
    );
    return;
  }

  if (dataStr === "c:pick") {
    await answer({});
    const settings = await loadSettings(d.sheet);
    data.pickedPcs = data.preferredPcs ? [...data.preferredPcs] : [];
    return showPickPcsStep(d, q.chat_id, q.message_id, user, data, settings);
  }

  if (dataStr.startsWith("c:pc:")) {
    const pc = Number(dataStr.slice("c:pc:".length));
    const [settings, disabled] = await Promise.all([loadSettings(d.sheet), getDisabledPcSet(d.db)]);
    const zPcs = activeZonePcs(settings, data.zone!, disabled);
    if (!zPcs.includes(pc)) return answer({ toast: t.badPc });
    const picked = new Set(data.pickedPcs ?? []);
    if (picked.has(pc)) {
      picked.delete(pc);
    } else {
      if (picked.size >= MAX_CLIENT_PCS) {
        return answer({ toast: t.maxPcs(MAX_CLIENT_PCS) });
      }
      picked.add(pc);
    }
    await answer({});
    data.pickedPcs = [...picked].sort((a, b) => a - b);
    return showPickPcsStep(d, q.chat_id, q.message_id, user, data, settings);
  }

  if (dataStr === "c:pcok") {
    const picked = [...(data.pickedPcs ?? [])].sort((a, b) => a - b);
    if (!picked.length) return answer({ toast: t.pickAtLeastOne });
    await answer({ toast: t.searching });
    data.preferredPcs = picked;
    data.count = picked.length;
    const pub = await readPublicSnapshot(d.sheet);
    return showTimeStep(d, q.chat_id, q.message_id, user, data, pub);
  }

  // Крок 3: Час початку
  if (dataStr.startsWith("c:t:")) {
    const startAbs = Number(dataStr.slice("c:t:".length));
    if (!Number.isFinite(startAbs)) return answer({ toast: t.badTime });
    await answer({});
    data.startAbs = startAbs;
    data.durationMin = undefined;
    data.pcs = undefined;
    const pub = await readPublicSnapshot(d.sheet);
    return showDurationStep(d, q.chat_id, q.message_id, user, data, pub);
  }

  // Крок 4: Тривалість
  if (dataStr.startsWith("c:dur:")) {
    const minutes = Number(dataStr.slice("c:dur:".length));
    const pub = await readPublicSnapshot(d.sheet);
    const zPcs = activeZonePcs(pub.settings, data.zone!, pub.disabledPcs);
    const pcs = allocateContiguousPCs({
      zonePcs: zPcs,
      count: data.count!,
      start: data.startAbs!,
      end: data.startAbs! + minutes,
      bookings: pub.busySlots,
      preferredPcs: data.preferredPcs,
    });
    if (!pcs) {
      await answer({ toast: t.justTakenToast });
      return showTimeStep(
        d,
        q.chat_id,
        q.message_id,
        user,
        data,
        pub,
        t.durationTaken,
      );
    }
    await answer({});
    data.durationMin = minutes;
    data.pcs = pcs;
    return showNameStep(d, q.chat_id, q.message_id, user, data, pub.settings);
  }

  // Крок 5: Ім'я
  if (dataStr === "c:nm:saved") {
    const profile = await getClientProfile(d.db, user.id);
    if (!profile?.name.trim()) return answer({ toast: t.enterNameManually });
    await answer({});
    data.name = profile.name.trim().slice(0, 60);
    const settings = await loadSettings(d.sheet);
    if (data.editing && data.contact) {
      data.editing = false;
      return showConfirmStep(d, q.chat_id, q.message_id, user, data, settings);
    }
    return showContactStep(d, q.chat_id, q.message_id, user, data, settings);
  }

  if (dataStr === "c:nm:tg") {
    const tgName = [user.first_name, user.last_name].filter(Boolean).join(" ").trim();
    if (!tgName) return answer({ toast: t.enterNameManually });
    await answer({});
    data.name = tgName.slice(0, 60);
    const settings = await loadSettings(d.sheet);
    if (data.editing && data.contact) {
      data.editing = false;
      return showConfirmStep(d, q.chat_id, q.message_id, user, data, settings);
    }
    return showContactStep(d, q.chat_id, q.message_id, user, data, settings);
  }

  if (dataStr === "c:nm:edit") {
    await answer({});
    const settings = await loadSettings(d.sheet);
    await saveClientSession(d.db, { user_id: user.id, message_id: q.message_id, step: "name_input", data });
    const head = headerSummary(data, settings.pcList, user.lang);
    await editWizard(d, q.chat_id, q.message_id, `${head}\n\n${t.sendName}`, {
      inline_keyboard: [
        [
          { text: t.back, callback_data: "c:back" },
          { text: t.cancel, callback_data: "c:cancel" },
        ],
      ],
    });
    return;
  }

  // Крок 6: Контакт
  if (dataStr === "c:ct:saved") {
    const profile = await getClientProfile(d.db, user.id);
    if (!profile?.phone.trim()) return answer({ toast: t.phoneRequired });
    await answer({});
    await cleanupPhonePrompt(d, q.chat_id, data);
    const phone = profile.phone.trim().slice(0, 30);
    data.savedPhone = phone;
    data.contact = user.username ? `@${user.username}, ${phone}` : phone;
    data.editing = false;
    const settings = await loadSettings(d.sheet);
    return showConfirmStep(d, q.chat_id, q.message_id, user, data, settings);
  }

  if (dataStr === "c:ct:skip") {
    if (!user.username) return answer({ toast: t.phoneRequired });
    await answer({});
    data.contact = `@${user.username}`;
    data.editing = false;
    const settings = await loadSettings(d.sheet);
    return showConfirmStep(d, q.chat_id, q.message_id, user, data, settings);
  }

  if (dataStr === "c:ct:phone") {
    await answer({});
    const settings = await loadSettings(d.sheet);
    return enterPhoneInput(d, q.chat_id, q.message_id, user, data, settings);
  }

  // Крок 7: Редагування або підтвердження
  if (dataStr === "c:edit") {
    await answer({});
    const settings = await loadSettings(d.sheet);
    const details = clientConfirmDetails(viewOf(data), settings.pcList, user.lang);
    await editWizard(d, q.chat_id, q.message_id, `${t.whatToChange}\n\n${details}`, clientEditMenuKeyboard(user.lang));
    return;
  }

  if (dataStr.startsWith("c:ed:")) {
    const what = dataStr.slice("c:ed:".length);
    await answer({});
    const settings = await loadSettings(d.sheet);
    if (what === "back") return showConfirmStep(d, q.chat_id, q.message_id, user, data, settings);
    if (what === "date") {
      data.editing = false;
      return showDateStep(d, q.chat_id, q.message_id, user, data, settings);
    }
    if (what === "zone") {
      data.editing = false;
      return showZoneStep(d, q.chat_id, q.message_id, user, data, settings);
    }
    if (what === "time") {
      data.editing = false;
      const pub = await readPublicSnapshot(d.sheet);
      return showTimeStep(d, q.chat_id, q.message_id, user, data, pub);
    }
    if (what === "name") {
      data.editing = true;
      return showNameStep(d, q.chat_id, q.message_id, user, data, settings);
    }
    if (what === "ct") {
      data.editing = true;
      return showContactStep(d, q.chat_id, q.message_id, user, data, settings);
    }
    return;
  }

  if (dataStr === "c:ok") return confirmClientBooking(d, q, user, data, answer);

  await answer({});
}

export async function onClientText(
  d: Deps,
  msg: { chat_id: number; message_id: number; text: string; chat_type?: string },
  user: ClientUser,
): Promise<void> {
  const t = tr(user.lang);
  if ((msg.chat_type ?? "private") !== "private") return;
  const session = await getClientSession(d.db, user.id);
  if (!session || !session.message_id || !["name_input", "phone_input"].includes(session.step)) {
    await d.api.sendMessage(msg.chat_id, t.useMenu, {
      reply_markup: clientMainMenuKeyboard(await isAdminAsync(d.db, user.id, d.env), user.lang),
    });
    return;
  }

  await d.api.deleteMessage(msg.chat_id, msg.message_id).catch(() => {});
  const data = JSON.parse(session.data) as ClientWizardData;
  const settings = await loadSettings(d.sheet);

  if (session.step === "name_input") {
    const clean = msg.text.trim();
    if (!clean || clean === "-") {
      const head = headerSummary(data, settings.pcList, user.lang);
      await editWizard(d, msg.chat_id, session.message_id, `${head}\n\n${t.nameEmpty}`, {
        inline_keyboard: [
          [
            { text: t.back, callback_data: "c:back" },
            { text: t.cancel, callback_data: "c:cancel" },
          ],
        ],
      });
      return;
    }
    data.name = clean.slice(0, 60);
    if (data.editing && data.contact) {
      data.editing = false;
      return showConfirmStep(d, msg.chat_id, session.message_id, user, data, settings);
    }
    return showContactStep(d, msg.chat_id, session.message_id, user, data, settings);
  }

  // session.step === "phone_input"
  const raw = msg.text.trim();
  const digits = raw.replace(/\D/g, "");
  if (!/^\+?[\d\s\-()]+$/.test(raw) || digits.length < 9 || digits.length > 15) {
    return enterPhoneInput(
      d,
      msg.chat_id,
      session.message_id,
      user,
      data,
      settings,
      t.badPhone,
    );
  }
  await cleanupPhonePrompt(d, msg.chat_id, data);
  const phone = raw.slice(0, 30);
  data.savedPhone = phone;
  data.contact = user.username ? `@${user.username}, ${phone}` : phone;
  data.editing = false;
  return showConfirmStep(d, msg.chat_id, session.message_id, user, data, settings);
}

export async function onClientContact(
  d: Deps,
  msg: { chat_id: number; message_id: number; phone_number: string; chat_type?: string },
  user: ClientUser,
): Promise<void> {
  if ((msg.chat_type ?? "private") !== "private") return;
  await d.api.deleteMessage(msg.chat_id, msg.message_id).catch(() => {});
  const session = await getClientSession(d.db, user.id);
  if (!session || !session.message_id || session.step !== "phone_input") return;
  const data = JSON.parse(session.data) as ClientWizardData;
  await cleanupPhonePrompt(d, msg.chat_id, data);
  const raw = msg.phone_number.trim();
  const phone = raw.startsWith("+") ? raw : `+${raw}`;
  data.savedPhone = phone;
  data.contact = user.username ? `@${user.username}, ${phone}` : phone;
  data.editing = false;
  const settings = await loadSettings(d.sheet);
  await showConfirmStep(d, msg.chat_id, session.message_id, user, data, settings);
}

/* ───────────── самостійне перенесення часу клієнтом ───────────── */

async function showBookingDetailsCard(
  d: Deps,
  chatId: number,
  msgId: number,
  user: U,
  bookingId: string,
  answer: Answer,
) {
  const t = tr(user.lang);
  const authorized = await readAuthorizedClientBooking(d.sheet, d.db, bookingId, user.id, d.env);
  if (!authorized) return answer({ toast: t.unavailable });
  await answer({});
  const b = authorized.booking;
  const details = clientConfirmDetails(
    {
      startAbs: b.start,
      durationMin: b.end - b.start,
      zone: b.zone || t.zoneGeneral,
      pcs: b.pcs,
      name: b.name,
      contact: b.contact || "—",
    },
    authorized.settings.pcList,
    user.lang,
  );
  const rows: Button[][] = [];
  if (b.end > nowMin(d)) rows.push([{ text: t.rescheduleBtn, callback_data: `c:myres:${b.id}` }]);
  rows.push([{ text: t.cancelBooking, callback_data: `c:mycan:${b.id}` }]);
  rows.push([{ text: t.backToMy, callback_data: "c:my" }]);
  await editWizard(d, chatId, msgId, `${t.detailsTitle}\n\n${details}`, { inline_keyboard: rows });
}

async function startClientReschedule(
  d: Deps,
  chatId: number,
  msgId: number,
  user: U,
  bookingId: string,
  answer: Answer,
) {
  const t = tr(user.lang);
  const authorized = await readAuthorizedClientBooking(d.sheet, d.db, bookingId, user.id, d.env);
  if (!authorized) return answer({ toast: t.unavailable });
  const b = authorized.booking;
  if (b.start - nowMin(d) < RESCHEDULE_CUTOFF_MIN) {
    return answer({ toast: t.rescheduleTooLate(RESCHEDULE_CUTOFF_MIN), alert: true });
  }
  const disabled = await getDisabledPcSet(d.db);
  if (b.pcs.some((pc) => disabled.has(pc))) {
    return answer({ toast: t.pcUnavailable, alert: true });
  }
  await answer({});
  const existing = await getClientSession(d.db, user.id);
  if (existing) {
    await cleanupPhonePrompt(d, chatId, JSON.parse(existing.data) as ClientWizardData);
    await clearClientSession(d.db, user.id);
  }
  const data: ClientWizardData = {
    rescheduleId: b.id,
    zone: b.zone || t.zoneGeneral,
    pcs: b.pcs,
    preferredPcs: b.pcs,
    count: b.pcs.length,
    name: b.name,
    contact: b.contact || "—",
  };
  await showRsDateStep(d, chatId, msgId, user, data, authorized.settings);
}

async function showRsDateStep(d: Deps, chatId: number, msgId: number, user: U, data: ClientWizardData, settings: Settings) {
  const t = tr(user.lang);
  await saveClientSession(d.db, { user_id: user.id, message_id: msgId, step: "rs_date", data });
  const cur = nowMin(d);
  const bizToday = businessDay(settings.schedule, cur);
  const calToday = zonedNow(tz(d), now(d)).serial;
  const head = `💻 ${pcsLabel(data.pcs!, settings.pcList, user.lang)}`;
  await editWizard(
    d,
    chatId,
    msgId,
    `${head}\n\n${t.rescheduleDateTitle}`,
    clientDateKeyboard(bizToday, calToday, settings.schedule, "c:rs", [], user.lang),
  );
}

async function showRsTimeStep(
  d: Deps,
  chatId: number,
  msgId: number,
  user: U,
  data: ClientWizardData,
  pub: PublicSnapshot,
  customNotice?: string,
) {
  const t = tr(user.lang);
  const disabledSet = new Set(pub.disabledPcs ?? []);
  if (data.pcs!.some((pc) => disabledSet.has(pc))) {
    await editWizard(d, chatId, msgId, t.pcUnavailable, {
      inline_keyboard: [[{ text: t.backToMy, callback_data: "c:my" }]],
    });
    return;
  }
  const zPcs = activeZonePcs(pub.settings, data.zone!, disabledSet);
  const pool = data.pcs!.every((pc) => zPcs.includes(pc)) ? zPcs : data.pcs!;
  const slots = findAvailableStartTimes({
    daySerial: data.daySerial!,
    schedule: pub.settings.schedule,
    zonePcs: pool,
    count: data.pcs!.length,
    bookings: pub.busySlots,
    nowAbs: nowMin(d),
    stepMinutes: 60,
    minDurationMinutes: 60,
    preferredPcs: data.pcs,
  });
  await saveClientSession(d.db, { user_id: user.id, message_id: msgId, step: "rs_time", data });
  const head = `📅 ${dateLabel(data.daySerial!, user.lang)} · ${pcsLabel(data.pcs!, pub.settings.pcList, user.lang)}`;
  if (!slots.length) {
    await editWizard(d, chatId, msgId, `${head}\n\n😔 ${customNotice ?? t.noHours}`, {
      inline_keyboard: [
        [
          { text: t.back, callback_data: "c:rs:back" },
          { text: t.cancel, callback_data: "c:rs:cancel" },
        ],
      ],
    });
    return;
  }
  await editWizard(d, chatId, msgId, `${head}\n\n${customNotice ?? t.rescheduleTimeTitle}`, clientTimeKeyboard(slots, data.daySerial!, "c:rs", user.lang));
}

async function showRsDurationStep(d: Deps, chatId: number, msgId: number, user: U, data: ClientWizardData, pub: PublicSnapshot) {
  const t = tr(user.lang);
  const disabledSet = new Set(pub.disabledPcs ?? []);
  const zPcs = activeZonePcs(pub.settings, data.zone!, disabledSet);
  const pool = data.pcs!.every((pc) => zPcs.includes(pc)) ? zPcs : data.pcs!;
  const options = findAvailableDurations({
    startAbs: data.startAbs!,
    schedule: pub.settings.schedule,
    zonePcs: pool,
    count: data.pcs!.length,
    bookings: pub.busySlots,
    preferredPcs: data.pcs,
  });
  await saveClientSession(d.db, { user_id: user.id, message_id: msgId, step: "rs_duration", data });
  const head = `📅 ${dateLabel(data.daySerial!, user.lang)} · 🕒 ${formatHHMM(data.startAbs!)} · ${pcsLabel(data.pcs!, pub.settings.pcList, user.lang)}`;
  if (!options.length) {
    await editWizard(d, chatId, msgId, `${head}\n\n${t.noSlotsFromTime}`, {
      inline_keyboard: [
        [
          { text: t.back, callback_data: "c:rs:back" },
          { text: t.cancel, callback_data: "c:rs:cancel" },
        ],
      ],
    });
    return;
  }
  await editWizard(d, chatId, msgId, `${head}\n\n${t.rescheduleDurTitle}`, clientDurationKeyboard(options, "c:rs", user.lang));
}

async function showRsConfirmStep(
  d: Deps,
  chatId: number,
  msgId: number,
  user: U,
  data: ClientWizardData,
  oldBooking: { start: number; end: number },
  settings: Settings,
) {
  const t = tr(user.lang);
  await saveClientSession(d.db, { user_id: user.id, message_id: msgId, step: "rs_confirm", data });
  const fmtSpan = (s: number, e: number) =>
    `${dateLabel(Math.floor(s / MIN_PER_DAY), user.lang)} · ${formatHHMM(s)}–${e % MIN_PER_DAY === 0 ? "24:00" : formatHHMM(e)}`;
  const newEnd = data.startAbs! + data.durationMin!;
  const text = [
    t.rescheduleConfirmTitle,
    "",
    `💻 <b>${t.hPcs}:</b> ${pcsLabel(data.pcs!, settings.pcList, user.lang)}`,
    `${t.wasLabel}: ${fmtSpan(oldBooking.start, oldBooking.end)}`,
    `${t.nowLabel}: <b>${fmtSpan(data.startAbs!, newEnd)}</b> (${durationLabel(data.durationMin!, user.lang)})`,
  ].join("\n");
  await editWizard(d, chatId, msgId, text, {
    inline_keyboard: [
      [{ text: t.rescheduleConfirmBtn, callback_data: "c:rs:ok" }],
      [
        { text: t.back, callback_data: "c:rs:back" },
        { text: t.cancel, callback_data: "c:rs:cancel" },
      ],
    ],
  });
}

async function onRescheduleCallback(
  d: Deps,
  q: { chat_id: number; message_id: number },
  user: ClientUser,
  dataStr: string,
  answer: Answer,
): Promise<void> {
  const t = tr(user.lang);
  const session = await getClientSession(d.db, user.id);
  const data = session ? (JSON.parse(session.data) as ClientWizardData) : null;
  if (!session || !data?.rescheduleId || (session.message_id !== null && session.message_id !== q.message_id)) {
    return answer({ toast: t.staleForm });
  }
  const bookingId = data.rescheduleId;

  if (dataStr === "c:rs:menu" || dataStr === "c:rs:cancel") {
    await clearClientSession(d.db, user.id);
    return showBookingDetailsCard(d, q.chat_id, q.message_id, user, bookingId, answer);
  }

  if (dataStr === "c:rs:back") {
    await answer({});
    if (session.step === "rs_time") {
      return showRsDateStep(d, q.chat_id, q.message_id, user, data, await loadSettings(d.sheet));
    }
    if (session.step === "rs_duration") {
      const pub = await readPublicSnapshot(d.sheet, bookingId);
      return showRsTimeStep(d, q.chat_id, q.message_id, user, data, pub);
    }
    if (session.step === "rs_confirm") {
      const pub = await readPublicSnapshot(d.sheet, bookingId);
      return showRsDurationStep(d, q.chat_id, q.message_id, user, data, pub);
    }
    await clearClientSession(d.db, user.id);
    return showBookingDetailsCard(d, q.chat_id, q.message_id, user, bookingId, async () => {});
  }

  if (dataStr.startsWith("c:rs:d:")) {
    const daySerial = Number(dataStr.slice("c:rs:d:".length));
    const pub = await readPublicSnapshot(d.sheet, bookingId);
    const w = windowOf(pub.settings.schedule, daySerial);
    if (!Number.isInteger(daySerial) || w.end <= w.start) return answer({ toast: t.closedDay });
    if (daySerial < businessDay(pub.settings.schedule, nowMin(d))) return answer({ toast: t.pastDay });
    await answer({ toast: t.searching });
    data.daySerial = daySerial;
    data.startAbs = undefined;
    data.durationMin = undefined;
    return showRsTimeStep(d, q.chat_id, q.message_id, user, data, pub);
  }

  if (dataStr.startsWith("c:rs:t:")) {
    const startAbs = Number(dataStr.slice("c:rs:t:".length));
    if (!Number.isFinite(startAbs)) return answer({ toast: t.badTime });
    await answer({});
    data.startAbs = startAbs;
    data.durationMin = undefined;
    const pub = await readPublicSnapshot(d.sheet, bookingId);
    return showRsDurationStep(d, q.chat_id, q.message_id, user, data, pub);
  }

  if (dataStr.startsWith("c:rs:dur:")) {
    const minutes = Number(dataStr.slice("c:rs:dur:".length));
    const auth = await readAuthorizedClientBooking(d.sheet, d.db, bookingId, user.id, d.env);
    if (!auth) {
      await clearClientSession(d.db, user.id);
      return answer({ toast: t.unavailable });
    }
    const pub = await readPublicSnapshot(d.sheet, bookingId);
    const disabledSet = new Set(pub.disabledPcs ?? []);
    if (auth.booking.pcs.some((pc) => disabledSet.has(pc))) {
      await clearClientSession(d.db, user.id);
      return answer({ toast: t.pcUnavailable, alert: true });
    }
    const pcs = allocateContiguousPCs({
      zonePcs: auth.booking.pcs,
      count: auth.booking.pcs.length,
      start: data.startAbs!,
      end: data.startAbs! + minutes,
      bookings: pub.busySlots,
      preferredPcs: auth.booking.pcs,
    });
    if (!pcs) {
      await answer({ toast: t.justTakenToast });
      return showRsTimeStep(d, q.chat_id, q.message_id, user, data, pub, t.durationTaken);
    }
    await answer({});
    data.durationMin = minutes;
    data.pcs = pcs;
    return showRsConfirmStep(d, q.chat_id, q.message_id, user, data, auth.booking, pub.settings);
  }

  if (dataStr === "c:rs:ok") {
    if (!(await transitionClientSession(d.db, user.id, "rs_confirm", "rs_saving"))) {
      return answer({ toast: t.processing });
    }
    const auth = await readAuthorizedClientBooking(d.sheet, d.db, bookingId, user.id, d.env);
    if (!auth) {
      await clearClientSession(d.db, user.id);
      return answer({ toast: t.unavailable });
    }
    if (auth.booking.start - nowMin(d) < RESCHEDULE_CUTOFF_MIN) {
      await clearClientSession(d.db, user.id);
      return answer({ toast: t.rescheduleTooLate(RESCHEDULE_CUTOFF_MIN), alert: true });
    }
    await answer({ toast: t.writingToast });
    const newStart = data.startAbs!;
    const newEnd = newStart + data.durationMin!;
    try {
      await changeBooking(
        d.sheet,
        bookingId,
        auth.settings,
        (cur) => ({ ...cur, ...intervalToBookingTime(newStart, newEnd) }),
        { rejectDisabledPcs: true },
      );
    } catch (err) {
      if (err instanceof BookingOverlapError) {
        const pub = await readPublicSnapshot(d.sheet, bookingId);
        return showRsTimeStep(d, q.chat_id, q.message_id, user, data, pub, t.rescheduleConflict);
      }
      if (err instanceof PcDisabledError) {
        await clearClientSession(d.db, user.id);
        await editWizard(d, q.chat_id, q.message_id, t.pcUnavailable, {
          inline_keyboard: [[{ text: t.backToMy, callback_data: "c:my" }]],
        });
        return;
      }
      if (err instanceof BookingOutOfHoursError) {
        await saveClientSession(d.db, { user_id: user.id, message_id: q.message_id, step: "rs_confirm", data });
        await editWizard(d, q.chat_id, q.message_id, `⚠️ ${t.outOfHours}`, {
          inline_keyboard: [
            [
              { text: t.back, callback_data: "c:rs:back" },
              { text: t.cancel, callback_data: "c:rs:cancel" },
            ],
          ],
        });
        return;
      }
      if (err instanceof BookingMissingError) {
        await clearClientSession(d.db, user.id);
        await editWizard(d, q.chat_id, q.message_id, t.unavailable, {
          inline_keyboard: [[{ text: t.backToMy, callback_data: "c:my" }]],
        });
        return;
      }
      await saveClientSession(d.db, { user_id: user.id, message_id: q.message_id, step: "rs_confirm", data });
      await editWizard(d, q.chat_id, q.message_id, `⚠️ ${err instanceof LockBusyError ? t.lockBusy : t.writeFailed}`, {
        inline_keyboard: [
          [{ text: t.rescheduleConfirmBtn, callback_data: "c:rs:ok" }],
          [{ text: t.backToMy, callback_data: "c:rs:cancel" }],
        ],
      });
      return;
    }

    await clearClientSession(d.db, user.id);
    await audit(d.db, {
      user_id: user.id,
      user_name: user.displayName,
      action: "client_reschedule",
      card_id: bookingId,
      details: { oldStart: auth.booking.start, oldEnd: auth.booking.end, newStart, newEnd },
    });
    const details = clientConfirmDetails(
      {
        startAbs: newStart,
        durationMin: newEnd - newStart,
        zone: auth.booking.zone || t.zoneGeneral,
        pcs: auth.booking.pcs,
        name: auth.booking.name,
        contact: auth.booking.contact || "—",
      },
      auth.settings.pcList,
      user.lang,
    );
    await notifyAdmins(
      d,
      adminClientRescheduledText(
        { oldStart: auth.booking.start, oldEnd: auth.booking.end, newStart, newEnd, pcs: auth.booking.pcs, name: auth.booking.name },
        auth.settings.pcList,
      ),
      openInBotKeyboard(d, "🔎 Відкрити бронь", `bk_${bookingId}`),
    );
    await editWizard(d, q.chat_id, q.message_id, `${t.rescheduleDone}\n\n${details}`, doneKeyboard(t));
    return;
  }

  await answer({});
}
