// Броні для показу (адмін-панель, зведення дня) і публічна доступність для клієнтів. Без мережі — перевіряються тестами.

import {
  availableZones,
  complete,
  pcsInRange,
  zonePCs,
  type AdminBookingDetails,
  type PublicSlotSummary,
  type SheetBooking,
} from "./bookings";
import { esc, pcsLabel, weekdayShort } from "./card";
import { tr, type Lang } from "./i18n";
import { openWindowAt, windowOf, type DaySchedule } from "./hours";
import { MIN_PER_DAY, WEEKDAY_SHORT, formatHHMM, serialToDate, weekdayIndex } from "./time";

export type { AdminBookingDetails, PublicSlotSummary };

export interface ViewSettings {
  pcList: number[];
  schedule: DaySchedule[];
}

/** Бронь для показу: рядки з однаковим ID бота злиті в одну (несуміжні ПК). */
export type Entry = AdminBookingDetails;

export function toEntries(bookings: SheetBooking[], pcList: number[]): Entry[] {
  const byId = new Map<string, Entry>();
  const out: Entry[] = [];
  for (const raw of bookings) {
    const b = complete(raw);
    if (!b) continue;
    const pcs = pcsInRange(pcList, b.lo, b.hi);
    const existing = b.botId ? byId.get(b.botId) : undefined;
    if (existing) {
      existing.rows.push(b.row);
      existing.pcs = [...new Set([...existing.pcs, ...pcs])].sort((x, y) => x - y);
      existing.statuses.push(b.status);
      continue;
    }
    const e: Entry = {
      id: b.botId,
      rows: [b.row],
      date: b.date,
      start: b.start,
      end: b.end,
      pcs: pcs.length ? pcs : [b.lo],
      name: b.name,
      contact: b.contact,
      note: b.note,
      statuses: [b.status],
    };
    if (b.botId) byId.set(b.botId, e);
    out.push(e);
  }
  return out.sort((a, b) => a.start - b.start || a.pcs[0]! - b.pcs[0]!);
}

/** Робочий день, до якого належить момент: нічна година 01:00 у пт — це ще четвер. */
export function businessDay(schedule: DaySchedule[], abs: number): number {
  return openWindowAt(schedule, abs)?.day ?? Math.floor(abs / MIN_PER_DAY);
}

const dayTitle = (serial: number) => {
  const { d, m } = serialToDate(serial);
  return `${WEEKDAY_SHORT[weekdayIndex(serial)]} ${String(d).padStart(2, "0")}.${String(m).padStart(2, "0")}`;
};

function hoursText(schedule: DaySchedule[], day: number): string {
  const w = windowOf(schedule, day);
  return w.end === w.start ? "вихідний" : `${formatHHMM(w.start)}–${formatHHMM(w.end)}`;
}

/** Позначка статусу з колонки K. */
export function statusMark(statuses: string[]): string {
  if (statuses.some((s) => s.startsWith("⚠ НАКЛАДКА"))) return " ⚠ накладка";
  if (statuses.some((s) => s.startsWith("⏰"))) return " ⏰ поза годинами";
  if (statuses.some((s) => s.startsWith("⚠"))) return " ⚠ перевірте рядок";
  return "";
}

function line(e: Entry, pcList: number[]): string {
  const when = `${formatHHMM(e.start)}–${formatHHMM(e.end)}`;
  const who = `${esc(e.name || "без імені")}${e.contact ? " · " + esc(e.contact) : ""}`;
  return `${when} · ${pcsLabel(e.pcs, pcList)} · ${who}${statusMark(e.statuses)}`;
}

const MAX_LINES = 60;

function clip(lines: string[]): string[] {
  return lines.length > MAX_LINES ? [...lines.slice(0, MAX_LINES), `… і ще ${lines.length - MAX_LINES}`] : lines;
}

/** «📅 Сьогодні / Завтра»: броні робочого дня за часом. */
export function dayView(entries: Entry[], s: ViewSettings, day: number, title: string): string {
  const list = entries.filter((e) => businessDay(s.schedule, e.start) === day);
  const head = `📅 <b>${title} · ${dayTitle(day)}</b> (${hoursText(s.schedule, day)}) — ${countLabel(list.length)}`;
  if (!list.length) return `${head}\n\nБронювань немає.`;
  return [head, "", ...clip(list.map((e) => line(e, s.pcList)))].join("\n");
}

export function countLabel(n: number): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  const word = mod10 === 1 && mod100 !== 11 ? "бронювання" : mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14) ? "бронювання" : "бронювань";
  return `${n} ${word}`;
}

/** «🟢 Вільні ПК зараз» для адміна: показує які саме ПК вільні зараз і до котрої години (або до закриття). */
export function freeNowView(
  entries: Entry[],
  s: ViewSettings & { zones?: Record<number, string> },
  now: number,
  disabledPcs: ReadonlySet<number> = new Set(),
): string {
  const win = openWindowAt(s.schedule, now);
  if (!win) {
    let next: number | null = null;
    for (let day = Math.floor(now / MIN_PER_DAY); day <= Math.floor(now / MIN_PER_DAY) + 7 && next === null; day++) {
      const w = windowOf(s.schedule, day);
      if (w.end > w.start && w.start > now) next = w.start;
    }
    return `🔒 <b>Клуб зараз зачинений.</b>${next !== null ? ` Відкриття: ${dayTitle(Math.floor(next / MIN_PER_DAY))} о ${formatHHMM(next)}.` : ""}`;
  }

  const busyUntil = new Map<number, number>();
  const nextBusy = new Map<number, number>();
  for (const e of entries) {
    if (e.start <= now && e.end > now) {
      for (const pc of e.pcs) busyUntil.set(pc, Math.max(busyUntil.get(pc) ?? 0, e.end));
    } else if (e.start > now && e.start < win.end) {
      for (const pc of e.pcs) nextBusy.set(pc, Math.min(nextBusy.get(pc) ?? Infinity, e.start));
    }
  }

  const active = s.pcList.filter((pc) => !disabledPcs.has(pc));
  const freeAll = active.filter((pc) => !busyUntil.has(pc));
  const head = `🟢 <b>Вільні ПК зараз · ${formatHHMM(now)}</b> (${freeAll.length} з ${active.length})`;
  const lines = [head];

  const describeFree = (pc: number) => {
    const until = nextBusy.get(pc);
    return until !== undefined ? `${pc} (до ${formatHHMM(until)})` : `${pc} (до закриття)`;
  };

  const zones = s.zones ? availableZones(active, s.zones) : [];
  if (zones.length && s.zones) {
    for (const z of zones) {
      const zPcs = zonePCs(active, s.zones, z);
      const free = zPcs.filter((pc) => !busyUntil.has(pc));
      lines.push("");
      lines.push(`<b>${esc(z)}</b> (${free.length}/${zPcs.length}):`);
      lines.push(free.length ? `• Вільні: ${free.map(describeFree).join(", ")}` : "• Всі зайняті");
    }
  } else {
    lines.push("");
    lines.push(freeAll.length ? `• Вільні: ${freeAll.map(describeFree).join(", ")}` : "• Усі активні ПК зараз зайняті");
  }

  const disabledList = s.pcList.filter((pc) => disabledPcs.has(pc));
  if (disabledList.length) lines.push("", `⚠️ Вимкнено (недоступні): ПК ${disabledList.join(", ")}`);
  return lines.join("\n");
}

/** Публічний статус доступності зараз (виключно `PublicSlotSummary` — без імен, телефонів чи приміток). */
export function publicAvailabilityView(
  busySlots: readonly PublicSlotSummary[],
  s: ViewSettings & { zones: Record<number, string> },
  now: number,
  lang: Lang = "uk",
  disabledPcs: ReadonlySet<number> = new Set(),
): string {
  const t = tr(lang);
  const title = (serial: number) => {
    const { d, m } = serialToDate(serial);
    return `${weekdayShort(serial, lang)} ${String(d).padStart(2, "0")}.${String(m).padStart(2, "0")}`;
  };
  const window = openWindowAt(s.schedule, now);
  if (!window) {
    let next: number | null = null;
    for (let day = Math.floor(now / MIN_PER_DAY); day <= Math.floor(now / MIN_PER_DAY) + 7 && next === null; day++) {
      const w = windowOf(s.schedule, day);
      if (w.end > w.start && w.start > now) next = w.start;
    }
    return `${t.closedNow}${next !== null ? t.opensAt(title(Math.floor(next / MIN_PER_DAY)), formatHHMM(next)) : ""}`;
  }

  const busyNow = new Set<number>();
  for (const slot of busySlots) {
    if (slot.status !== "busy") continue;
    if (slot.start <= now && slot.end > now) {
      for (const pc of slot.pcs) busyNow.add(pc);
    }
  }

  const activePcs = disabledPcs.size ? s.pcList.filter((pc) => !disabledPcs.has(pc)) : s.pcList;
  const zones = availableZones(activePcs, s.zones);
  const lines = [`${t.freeNowTitle} · ${title(Math.floor(now / MIN_PER_DAY))} ${formatHHMM(now)}`];
  if (!zones.length) {
    const free = activePcs.filter((pc) => !busyNow.has(pc)).length;
    lines.push(`• ${t.freeTotal(free, activePcs.length)}`);
    return lines.join("\n");
  }
  for (const z of zones) {
    const zPcs = zonePCs(activePcs, s.zones, z);
    const free = zPcs.filter((pc) => !busyNow.has(pc)).length;
    lines.push(`• <b>${esc(z)}:</b> ${t.freeOf(free, zPcs.length)}`);
  }
  return lines.join("\n");
}
