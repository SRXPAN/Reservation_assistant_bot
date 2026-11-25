// Тексти і кнопки для клієнта й адмін-панелі. Без мережі — перевіряється тестами.

import { pcsInRange, splitIntoRuns, type DurationOption } from "./bookings";
import { windowOf, type DaySchedule } from "./hours";
import { MIN_PER_DAY, WEEKDAY_SHORT, formatDate, formatHHMM, serialToDate, weekdayIndex } from "./time";

export const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export interface CardSettings {
  pcList: number[];
  zones: Record<number, string>;
  schedule: DaySchedule[];
}

/** «12–17», «12, 14, 16», «12–14, 16». */
export function pcsLabel(pcs: number[], pcList: number[]): string {
  const runs = splitIntoRuns(pcs, pcList);
  const valid = runs.length ? runs : pcs.map((p) => ({ first: p, last: p }));
  const text = valid.map((r) => (r.first === r.last ? `${r.first}` : `${r.first}–${r.last}`)).join(", ");
  const count = runs.reduce((n, r) => n + pcsInRange(pcList, r.first, r.last).length, 0) || pcs.length;
  return `ПК ${text}${count > 1 ? ` (${count} ПК)` : ""}`;
}

export function durationLabel(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (!h) return `${m} хв`;
  return m ? `${h} год ${m} хв` : `${h} год`;
}

/** «Пт 20.11.2026». */
export const dateLabel = (serial: number) => `${cap(WEEKDAY_SHORT[weekdayIndex(serial)]!)} ${formatDate(serial)}`;

/* ───────────── кнопки ───────────── */

export type Button = { text: string; callback_data: string } | { text: string; url: string };
export type Keyboard = { inline_keyboard: Button[][] };

/* ───────────── клієнтський інтерфейс (особисті повідомлення) ───────────── */

/** Рядок «⬅️ Назад / ❌ Скасувати» для кроків майстра з префіксом кнопок. */
const backCancel = (p: string): Button[] => [
  { text: "⬅️ Назад", callback_data: `${p}:back` },
  { text: "❌ Скасувати", callback_data: `${p}:cancel` },
];

/** Головне меню в ЛС. Адмінам — ще й кнопка «🛠 Адмін-панель». */
export const clientMainMenuKeyboard = (admin = false): Keyboard => ({
  inline_keyboard: [
    [{ text: "🎮 Забронювати ПК", callback_data: "c:book" }],
    [
      { text: "📋 Мої броні", callback_data: "c:my" },
      { text: "📍 Адреса та графік", callback_data: "c:info" },
    ],
    ...(admin ? [[{ text: "🛠 Адмін-панель", callback_data: "ap:home" }]] : []),
  ],
});

export function clientWelcomeText(): string {
  return [
    "👋 <b>Вітаємо в комп'ютерному клубі!</b>",
    "",
    "Тут ви можете за хвилину забронювати ПК на потрібний час, переглянути свої активні броні або дізнатися графік роботи.",
    "",
    "Оберіть дію нижче:",
  ].join("\n");
}

const WEEKDAY_FULL = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Нд"] as const;

function dayScheduleLine(d: DaySchedule): string {
  if (d.mode === "Цілодобово") return "Цілодобово";
  if (d.mode !== "Години" || d.end <= d.start) return "Вихідний";
  return `${formatHHMM(d.start)} – ${d.end % MIN_PER_DAY === 0 && d.end === MIN_PER_DAY ? "00:00" : formatHHMM(d.end)}`;
}

export function clientInfoText(settings: CardSettings): string {
  // Групуємо сусідні дні з однаковим графіком, напр. Пн–Ср: 12:00 – 00:00.
  const groups: { from: number; to: number; label: string }[] = [];
  settings.schedule.forEach((d, idx) => {
    const label = dayScheduleLine(d);
    const prev = groups.at(-1);
    if (prev && prev.label === label) prev.to = idx;
    else groups.push({ from: idx, to: idx, label });
  });
  const schedLines = groups.map((g) => {
    const days = g.from === g.to ? WEEKDAY_FULL[g.from] : `${WEEKDAY_FULL[g.from]}–${WEEKDAY_FULL[g.to]}`;
    return `• <b>${days}:</b> ${g.label}`;
  });

  const zoneCounts = new Map<string, number>();
  for (const pc of settings.pcList) {
    const z = (settings.zones[pc] ?? "").trim() || "Загальна";
    zoneCounts.set(z, (zoneCounts.get(z) ?? 0) + 1);
  }
  const zoneLines = [...zoneCounts.entries()].map(([z, n]) => `• ${esc(z)}: ${n} ПК`);

  return [
    "📍 <b>Графік роботи та зони клубу</b>",
    "",
    "🕒 <b>Години роботи:</b>",
    ...schedLines,
    "",
    "💻 <b>Ігрові зони:</b>",
    ...zoneLines,
  ].join("\n");
}

/** «Пт 20.11». */
export const shortDayDate = (serial: number) => {
  const { d, m } = serialToDate(serial);
  return `${cap(WEEKDAY_SHORT[weekdayIndex(serial)]!)} ${String(d).padStart(2, "0")}.${String(m).padStart(2, "0")}`;
};

export function clientDateKeyboard(todaySerial: number, calTodaySerial: number, schedule: DaySchedule[], p = "c", extra: Button[][] = []): Keyboard {
  const days = Array.from({ length: 7 }, (_, i) => todaySerial + i);
  const label = (day: number) => {
    const w = windowOf(schedule, day);
    const closed = w.end <= w.start;
    const base = shortDayDate(day);
    let text: string;
    if (day < calTodaySerial) text = `Зараз · ніч (${base})`;
    else if (day === calTodaySerial) text = `Сьогодні (${base})`;
    else if (day === calTodaySerial + 1) text = `Завтра (${base})`;
    else text = base;
    return closed ? `🔒 ${text}` : text;
  };
  const buttons: Button[] = days.map((day) => ({ text: label(day), callback_data: `${p}:d:${day}` }));
  const rows: Button[][] = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
  rows.push(...extra);
  rows.push([
    { text: "⬅️ Назад", callback_data: `${p}:menu` },
    { text: "❌ Скасувати", callback_data: `${p}:cancel` },
  ]);
  return { inline_keyboard: rows };
}

export function clientZoneKeyboard(zones: string[], p = "c"): Keyboard {
  const icon = (z: string) => {
    const low = z.toLowerCase();
    if (low.includes("stream")) return "🎙";
    if (low.includes("reg")) return "🖥";
    return "💻";
  };
  const rows: Button[][] = [
    zones.map((z, idx) => ({ text: `${icon(z)} ${z}`, callback_data: `${p}:z:${idx}` })),
    backCancel(p),
  ];
  return { inline_keyboard: rows };
}

export function clientCountKeyboard(zonePcsCount: number, maxPcs = 5, p = "c", more = true): Keyboard {
  const limit = Math.min(maxPcs, zonePcsCount);
  const countBtns: Button[] = Array.from({ length: limit }, (_, i) => ({
    text: `${i + 1} ПК`,
    callback_data: `${p}:n:${i + 1}`,
  }));
  const rows: Button[][] = [];
  for (let i = 0; i < countBtns.length; i += 3) rows.push(countBtns.slice(i, i + 3));
  if (more && zonePcsCount > maxPcs) {
    rows.push([{ text: "👥 Більше 5 (зв'язок з адміном)", callback_data: `${p}:more` }]);
  }
  rows.push([{ text: "🔢 Обрати конкретні номери ПК", callback_data: `${p}:pick` }]);
  rows.push(backCancel(p));
  return { inline_keyboard: rows };
}

export function clientPickPcsKeyboard(availablePcs: number[], selected: number[], p = "c", extra: Button[][] = []): Keyboard {
  const selSet = new Set(selected);
  const rows: Button[][] = [];
  for (let i = 0; i < availablePcs.length; i += 5) {
    rows.push(
      availablePcs.slice(i, i + 5).map((pc) => ({
        text: selSet.has(pc) ? `✅ ${pc}` : `${pc}`,
        callback_data: `${p}:pc:${pc}`,
      })),
    );
  }
  rows.push(...extra);
  if (selected.length > 0) {
    rows.push([{ text: `➡️ Далі (${selected.length} ПК)`, callback_data: `${p}:pcok` }]);
  }
  rows.push(backCancel(p));
  return { inline_keyboard: rows };
}

export function clientTimeKeyboard(slots: number[], daySerial: number, p = "c"): Keyboard {
  const nextMidnight = (daySerial + 1) * MIN_PER_DAY;
  const rows: Button[][] = [];
  for (let i = 0; i < slots.length; i += 4) {
    rows.push(
      slots.slice(i, i + 4).map((t) => ({
        text: t >= nextMidnight ? `${formatHHMM(t)} 🌙` : formatHHMM(t),
        callback_data: `${p}:t:${t}`,
      })),
    );
  }
  rows.push(backCancel(p));
  return { inline_keyboard: rows };
}

export function clientDurationKeyboard(options: DurationOption[], p = "c"): Keyboard {
  const buttons: Button[] = options.map((opt) => {
    let text: string;
    if (opt.toClose && opt.minutes % 60 === 0 && opt.minutes <= 300) {
      text = `${opt.minutes / 60} год · до закриття`;
    } else if (opt.toClose) {
      text = `До закриття (${durationLabel(opt.minutes)})`;
    } else {
      text = durationLabel(opt.minutes);
    }
    return { text, callback_data: `${p}:dur:${opt.minutes}` };
  });
  const rows: Button[][] = [];
  for (let i = 0; i < buttons.length; i += 3) rows.push(buttons.slice(i, i + 3));
  rows.push(backCancel(p));
  return { inline_keyboard: rows };
}

export function clientNameKeyboard(tgName: string): Keyboard {
  const rows: Button[][] = [];
  if (tgName.trim()) {
    rows.push([{ text: `👤 Записати як: ${tgName.trim().slice(0, 32)}`, callback_data: "c:nm:tg" }]);
  }
  rows.push([{ text: "✏️ Ввести інше ім'я", callback_data: "c:nm:edit" }]);
  rows.push([
    { text: "⬅️ Назад", callback_data: "c:back" },
    { text: "❌ Скасувати", callback_data: "c:cancel" },
  ]);
  return { inline_keyboard: rows };
}

export function clientContactKeyboard(hasUsername: boolean): Keyboard {
  const rows: Button[][] = [];
  if (hasUsername) {
    rows.push([{ text: "➡️ Продовжити без телефону", callback_data: "c:ct:skip" }]);
    rows.push([{ text: "📱 Додати номер телефону", callback_data: "c:ct:phone" }]);
  }
  rows.push([
    { text: "⬅️ Назад", callback_data: "c:back" },
    { text: "❌ Скасувати", callback_data: "c:cancel" },
  ]);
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

export function clientConfirmDetails(v: ClientConfirmView, pcList: number[]): string {
  const dateSerial = Math.floor(v.startAbs / MIN_PER_DAY);
  const endAbs = v.startAbs + v.durationMin;
  const endSerial = Math.floor((endAbs - 1) / MIN_PER_DAY);
  const over = endSerial > dateSerial;
  const endStr = endAbs % MIN_PER_DAY === 0 ? "24:00" : formatHHMM(endAbs);
  const nextDay = over ? ` (до ${WEEKDAY_SHORT[weekdayIndex(dateSerial + 1)]})` : "";
  return [
    `📅 <b>Дата:</b> ${dateLabel(dateSerial)}`,
    `🕒 <b>Час:</b> ${formatHHMM(v.startAbs)} – ${endStr}${nextDay} · ${durationLabel(v.durationMin)}`,
    `💻 <b>ПК:</b> ${pcsLabel(v.pcs, pcList)} (${esc(v.zone)})`,
    `👤 <b>Ім'я:</b> ${esc(v.name)}`,
    `📞 <b>Контакт:</b> ${esc(v.contact)}`,
  ].join("\n");
}

export const clientConfirmKeyboard = (): Keyboard => ({
  inline_keyboard: [
    [{ text: "✅ Підтвердити бронь", callback_data: "c:ok" }],
    [
      { text: "✏️ Змінити", callback_data: "c:edit" },
      { text: "❌ Скасувати", callback_data: "c:cancel" },
    ],
  ],
});

export const clientEditMenuKeyboard = (): Keyboard => ({
  inline_keyboard: [
    [
      { text: "📅 Дата", callback_data: "c:ed:date" },
      { text: "💻 Зона / ПК", callback_data: "c:ed:zone" },
      { text: "🕒 Час", callback_data: "c:ed:time" },
    ],
    [
      { text: "👤 Ім'я", callback_data: "c:ed:name" },
      { text: "📞 Контакт", callback_data: "c:ed:ct" },
    ],
    [{ text: "⬅️ Назад до перевірки", callback_data: "c:ed:back" }],
  ],
});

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
