// Тексти і кнопки для клієнта (4 мови) й адмін-панелі (українською). Без мережі — перевіряється тестами.

import { pcsInRange, splitIntoRuns, type DurationOption } from "./bookings";
import type { ClubContactInfo } from "./config";
import { windowOf, type DaySchedule } from "./hours";
import { tr, type Lang } from "./i18n";
import { MIN_PER_DAY, formatDate, formatHHMM, serialToDate, weekdayIndex } from "./time";

export const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export interface CardSettings {
  pcList: number[];
  zones: Record<number, string>;
  schedule: DaySchedule[];
}

/** «ПК 12–17 (6 ПК)», «ПК 12, 14, 16 (3 ПК)», «PC 12–14, 16 (4 PC)». */
export function pcsLabel(pcs: number[], pcList: number[], lang: Lang = "uk"): string {
  const t = tr(lang);
  const runs = splitIntoRuns(pcs, pcList);
  const valid = runs.length ? runs : pcs.map((p) => ({ first: p, last: p }));
  const text = valid.map((r) => (r.first === r.last ? `${r.first}` : `${r.first}–${r.last}`)).join(", ");
  const count = runs.reduce((n, r) => n + pcsInRange(pcList, r.first, r.last).length, 0) || pcs.length;
  return `${t.pc} ${text}${count > 1 ? ` ${t.pcsCount(count)}` : ""}`;
}

export function durationLabel(minutes: number, lang: Lang = "uk"): string {
  const t = tr(lang);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (!h) return `${m} ${t.minutes}`;
  return m ? `${h} ${t.hours} ${m} ${t.minutes}` : `${h} ${t.hours}`;
}

/** Скорочений день тижня: «пт», «pt», «Fri». */
export const weekdayShort = (serial: number, lang: Lang = "uk") => tr(lang).weekdays[weekdayIndex(serial)]!;

/** «Пт 20.11.2026». */
export const dateLabel = (serial: number, lang: Lang = "uk") => `${cap(weekdayShort(serial, lang))} ${formatDate(serial)}`;

/** «Пт 20.11». */
export const shortDayDate = (serial: number, lang: Lang = "uk") => {
  const { d, m } = serialToDate(serial);
  return `${cap(weekdayShort(serial, lang))} ${String(d).padStart(2, "0")}.${String(m).padStart(2, "0")}`;
};

/* ───────────── кнопки ───────────── */

export type Button = { text: string; callback_data: string } | { text: string; url: string };
export type Keyboard = { inline_keyboard: Button[][] };

/* ───────────── клієнтський інтерфейс (особисті повідомлення) ───────────── */

/** Рядок «⬅️ Назад / ❌ Скасувати» для кроків майстра з префіксом кнопок. */
const backCancel = (p: string, lang: Lang): Button[] => [
  { text: tr(lang).back, callback_data: `${p}:back` },
  { text: tr(lang).cancel, callback_data: `${p}:cancel` },
];

/** Головне меню в ЛС: бронь, мої броні, графік, мова. Адмінам — ще й «🛠 Адмін-панель». */
export const clientMainMenuKeyboard = (admin = false, lang: Lang = "uk"): Keyboard => {
  const t = tr(lang);
  return {
    inline_keyboard: [
      [{ text: t.bookPc, callback_data: "c:book" }],
      [
        { text: t.myBookings, callback_data: "c:my" },
        { text: t.info, callback_data: "c:info" },
      ],
      [{ text: t.language, callback_data: "c:lang" }],
      ...(admin ? [[{ text: t.adminPanel, callback_data: "ap:home" }]] : []),
    ],
  };
};

export const clientWelcomeText = (lang: Lang = "uk"): string => tr(lang).welcome;

function dayScheduleLine(d: DaySchedule, lang: Lang): string {
  if (d.mode === "Цілодобово") return tr(lang).allDay;
  if (d.mode !== "Години" || d.end <= d.start) return tr(lang).dayOff;
  return `${formatHHMM(d.start)} – ${d.end % MIN_PER_DAY === 0 && d.end === MIN_PER_DAY ? "00:00" : formatHHMM(d.end)}`;
}

export function clientInfoText(
  settings: CardSettings,
  lang: Lang = "uk",
  contact?: ClubContactInfo,
  disabledPcs?: ReadonlySet<number>,
): string {
  const t = tr(lang);
  const day = (i: number) => cap(t.weekdays[i]!);
  // Групуємо сусідні дні з однаковим графіком, напр. Пн–Ср: 12:00 – 00:00.
  const groups: { from: number; to: number; label: string }[] = [];
  settings.schedule.forEach((d, idx) => {
    const label = dayScheduleLine(d, lang);
    const prev = groups.at(-1);
    if (prev && prev.label === label) prev.to = idx;
    else groups.push({ from: idx, to: idx, label });
  });
  const schedLines = groups.map((g) => `• <b>${g.from === g.to ? day(g.from) : `${day(g.from)}–${day(g.to)}`}:</b> ${g.label}`);

  const activePcs = disabledPcs?.size ? settings.pcList.filter((pc) => !disabledPcs.has(pc)) : settings.pcList;
  const zoneCounts = new Map<string, number>();
  for (const pc of activePcs) {
    const z = (settings.zones[pc] ?? "").trim() || t.zoneGeneral;
    zoneCounts.set(z, (zoneCounts.get(z) ?? 0) + 1);
  }
  const zoneLines = [...zoneCounts.entries()].map(([z, n]) => `• ${esc(z)}: ${n} ${t.pc}`);

  const head: string[] = [t.infoTitle];
  if (contact?.address || contact?.phone) {
    head.push("");
    if (contact.address) head.push(`📍 <b>${t.hAddress}:</b> ${esc(contact.address)}`);
    if (contact.phone) head.push(`📞 <b>${t.hPhone}:</b> ${esc(contact.phone)}`);
  }
  return [...head, "", t.hoursTitle, ...schedLines, "", t.zonesTitle, ...zoneLines].join("\n");
}

/** Вибір мови (кнопки з прапорами). */
export const languageKeyboard = (langs: { lang: Lang; text: string }[], lang: Lang): Keyboard => ({
  inline_keyboard: [...langs.map((l) => [{ text: l.text, callback_data: `c:lang:${l.lang}` }]), [{ text: tr(lang).mainMenu, callback_data: "c:menu" }]],
});

export function clientDateKeyboard(
  todaySerial: number,
  calTodaySerial: number,
  schedule: DaySchedule[],
  p = "c",
  extra: Button[][] = [],
  lang: Lang = "uk",
): Keyboard {
  const t = tr(lang);
  const days = Array.from({ length: 7 }, (_, i) => todaySerial + i);
  const label = (day: number) => {
    const w = windowOf(schedule, day);
    const closed = w.end <= w.start;
    const base = shortDayDate(day, lang);
    let text: string;
    if (day < calTodaySerial) text = `${t.nowNight} (${base})`;
    else if (day === calTodaySerial) text = `${t.today} (${base})`;
    else if (day === calTodaySerial + 1) text = `${t.tomorrow} (${base})`;
    else text = base;
    return closed ? `🔒 ${text}` : text;
  };
  const buttons: Button[] = days.map((day) => ({ text: label(day), callback_data: `${p}:d:${day}` }));
  const rows: Button[][] = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
  rows.push(...extra);
  rows.push([
    { text: t.back, callback_data: `${p}:menu` },
    { text: t.cancel, callback_data: `${p}:cancel` },
  ]);
  return { inline_keyboard: rows };
}

export function clientZoneKeyboard(zones: string[], p = "c", lang: Lang = "uk"): Keyboard {
  const icon = (z: string) => {
    const low = z.toLowerCase();
    if (low.includes("stream")) return "🎙";
    if (low.includes("reg")) return "🖥";
    return "💻";
  };
  return {
    inline_keyboard: [zones.map((z, idx) => ({ text: `${icon(z)} ${z}`, callback_data: `${p}:z:${idx}` })), backCancel(p, lang)],
  };
}

export function clientCountKeyboard(zonePcsCount: number, maxPcs = 5, p = "c", more = true, lang: Lang = "uk"): Keyboard {
  const t = tr(lang);
  const limit = Math.min(maxPcs, zonePcsCount);
  const countBtns: Button[] = Array.from({ length: limit }, (_, i) => ({ text: t.countBtn(i + 1), callback_data: `${p}:n:${i + 1}` }));
  const rows: Button[][] = [];
  for (let i = 0; i < countBtns.length; i += 3) rows.push(countBtns.slice(i, i + 3));
  if (more && zonePcsCount > maxPcs) rows.push([{ text: t.moreThan(maxPcs), callback_data: `${p}:more` }]);
  rows.push([{ text: t.pickNumbers, callback_data: `${p}:pick` }]);
  rows.push(backCancel(p, lang));
  return { inline_keyboard: rows };
}

export function clientPickPcsKeyboard(availablePcs: number[], selected: number[], p = "c", extra: Button[][] = [], lang: Lang = "uk"): Keyboard {
  const selSet = new Set(selected);
  const rows: Button[][] = [];
  for (let i = 0; i < availablePcs.length; i += 5) {
    rows.push(availablePcs.slice(i, i + 5).map((pc) => ({ text: selSet.has(pc) ? `✅ ${pc}` : `${pc}`, callback_data: `${p}:pc:${pc}` })));
  }
  rows.push(...extra);
  if (selected.length > 0) rows.push([{ text: tr(lang).nextN(selected.length), callback_data: `${p}:pcok` }]);
  rows.push(backCancel(p, lang));
  return { inline_keyboard: rows };
}

export function clientTimeKeyboard(slots: number[], daySerial: number, p = "c", lang: Lang = "uk"): Keyboard {
  const nextMidnight = (daySerial + 1) * MIN_PER_DAY;
  const rows: Button[][] = [];
  for (let i = 0; i < slots.length; i += 4) {
    rows.push(slots.slice(i, i + 4).map((t) => ({ text: t >= nextMidnight ? `${formatHHMM(t)} 🌙` : formatHHMM(t), callback_data: `${p}:t:${t}` })));
  }
  rows.push(backCancel(p, lang));
  return { inline_keyboard: rows };
}

export function clientDurationKeyboard(options: DurationOption[], p = "c", lang: Lang = "uk"): Keyboard {
  const t = tr(lang);
  const buttons: Button[] = options.map((opt) => {
    let text: string;
    if (opt.toClose && opt.minutes % 60 === 0 && opt.minutes <= 300) text = t.toCloseShort(opt.minutes / 60);
    else if (opt.toClose) text = t.toClose(durationLabel(opt.minutes, lang));
    else text = durationLabel(opt.minutes, lang);
    return { text, callback_data: `${p}:dur:${opt.minutes}` };
  });
  const rows: Button[][] = [];
  for (let i = 0; i < buttons.length; i += 3) rows.push(buttons.slice(i, i + 3));
  rows.push(backCancel(p, lang));
  return { inline_keyboard: rows };
}

export function clientNameKeyboard(tgName: string, lang: Lang = "uk", savedName = ""): Keyboard {
  const t = tr(lang);
  const rows: Button[][] = [];
  const saved = savedName.trim().slice(0, 32);
  const tg = tgName.trim().slice(0, 32);
  if (saved) rows.push([{ text: t.recordAs(saved), callback_data: "c:nm:saved" }]);
  if (tg && tg !== saved) rows.push([{ text: t.recordAs(tg), callback_data: "c:nm:tg" }]);
  rows.push([{ text: t.otherName, callback_data: "c:nm:edit" }]);
  rows.push(backCancel("c", lang));
  return { inline_keyboard: rows };
}

export function clientContactKeyboard(hasUsername: boolean, lang: Lang = "uk", savedPhone = ""): Keyboard {
  const t = tr(lang);
  const rows: Button[][] = [];
  const phone = savedPhone.trim();
  if (phone) rows.push([{ text: t.useSavedPhone(phone), callback_data: "c:ct:saved" }]);
  if (hasUsername) {
    rows.push([{ text: t.continueNoPhone, callback_data: "c:ct:skip" }]);
    rows.push([{ text: t.addPhone, callback_data: "c:ct:phone" }]);
  }
  rows.push(backCancel("c", lang));
  return { inline_keyboard: rows };
}

export interface ClientConfirmView {
  startAbs: number;
  durationMin: number;
  zone: string;
  pcs: number[];
  name: string;
  contact: string;
}

export function clientConfirmDetails(v: ClientConfirmView, pcList: number[], lang: Lang = "uk"): string {
  const t = tr(lang);
  const dateSerial = Math.floor(v.startAbs / MIN_PER_DAY);
  const endAbs = v.startAbs + v.durationMin;
  const over = Math.floor((endAbs - 1) / MIN_PER_DAY) > dateSerial;
  const endStr = endAbs % MIN_PER_DAY === 0 ? "24:00" : formatHHMM(endAbs);
  const nextDay = over ? ` ${t.untilDay(weekdayShort(dateSerial + 1, lang))}` : "";
  return [
    `📅 <b>${t.hDate}:</b> ${dateLabel(dateSerial, lang)}`,
    `🕒 <b>${t.hTime}:</b> ${formatHHMM(v.startAbs)} – ${endStr}${nextDay} · ${durationLabel(v.durationMin, lang)}`,
    `💻 <b>${t.hPcs}:</b> ${pcsLabel(v.pcs, pcList, lang)} (${esc(v.zone)})`,
    `👤 <b>${t.hName}:</b> ${esc(v.name)}`,
    `📞 <b>${t.hContact}:</b> ${esc(v.contact)}`,
  ].join("\n");
}

export const clientConfirmKeyboard = (lang: Lang = "uk"): Keyboard => {
  const t = tr(lang);
  return {
    inline_keyboard: [
      [{ text: t.confirmBtn, callback_data: "c:ok" }],
      [
        { text: t.change, callback_data: "c:edit" },
        { text: t.cancel, callback_data: "c:cancel" },
      ],
    ],
  };
};

export const clientEditMenuKeyboard = (lang: Lang = "uk"): Keyboard => {
  const t = tr(lang);
  return {
    inline_keyboard: [
      [
        { text: t.editDate, callback_data: "c:ed:date" },
        { text: t.editZone, callback_data: "c:ed:zone" },
        { text: t.editTime, callback_data: "c:ed:time" },
      ],
      [
        { text: t.editName, callback_data: "c:ed:name" },
        { text: t.editContact, callback_data: "c:ed:ct" },
      ],
      [{ text: t.backToCheck, callback_data: "c:ed:back" }],
    ],
  };
};

/* ───────────── сповіщення в адмін-чат (українською) ───────────── */

export function adminNewClientBookingText(v: ClientConfirmView, pcList: number[]): string {
  const dateSerial = Math.floor(v.startAbs / MIN_PER_DAY);
  const endAbs = v.startAbs + v.durationMin;
  const when = `${formatHHMM(v.startAbs)}–${endAbs % MIN_PER_DAY === 0 ? "24:00" : formatHHMM(endAbs)}`;
  return `🆕 Нова бронь від клієнта: ${shortDayDate(dateSerial)} · ${when} · ${pcsLabel(v.pcs, pcList)} (${esc(v.zone)}) · ${esc(v.name)} (${esc(v.contact)})`;
}

export function adminClientCancelledText(p: { date: number; start: number; end: number; pcs: number[]; name: string }, pcList: number[]): string {
  const when = `${formatHHMM(p.start)}–${p.end % MIN_PER_DAY === 0 ? "24:00" : formatHHMM(p.end)}`;
  return `🗑 Клієнт скасував бронь: ${shortDayDate(p.date)} · ${when} · ${pcsLabel(p.pcs, pcList)} · ${esc(p.name || "без імені")}`;
}

export function adminClientRescheduledText(
  p: { oldStart: number; oldEnd: number; newStart: number; newEnd: number; pcs: number[]; name: string },
  pcList: number[],
): string {
  const fmtSpan = (s: number, e: number) =>
    `${shortDayDate(Math.floor(s / MIN_PER_DAY))} ${formatHHMM(s)}–${e % MIN_PER_DAY === 0 ? "24:00" : formatHHMM(e)}`;
  return `🕒 Клієнт переніс бронь: ${pcsLabel(p.pcs, pcList)} · ${esc(p.name || "без імені")} · ${fmtSpan(p.oldStart, p.oldEnd)} → ${fmtSpan(p.newStart, p.newEnd)}`;
}
