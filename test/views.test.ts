import { describe, expect, it } from "vitest";
import { parseBookingRows, toPublicBusySlots } from "../src/bookings";
import { parseSchedule } from "../src/hours";
import { dateToSerial } from "../src/time";
import { businessDay, countLabel, dayView, freeNowView, publicAvailabilityView, statusMark, toEntries } from "../src/views";
import { CLUB_HOURS_ROWS, PC_LIST, sheetRow } from "./helpers";

const schedule = parseSchedule(CLUB_HOURS_ROWS);
const s = { pcList: PC_LIST, schedule };
const THU = dateToSerial(2026, 11, 19);
const FRI = THU + 1;
const SAT = THU + 2;
const at = (day: number, h: number, m = 0) => day * 1440 + h * 60 + m;

const rows = parseBookingRows([
  sheetRow({ date: FRI, b: 18, from: "16:00", to: "19:00", name: "Андрій", contact: "+48 501 234 567", status: "✓ OK" }),
  sheetRow({ date: FRI, b: 12, c: 17, from: "18:00", to: "22:00", name: "Дмитро", contact: "tg", status: "✓ OK · група 6 ПК" }),
  sheetRow({ date: FRI, b: 14, from: "21:00", to: "23:00", name: "Ліза", status: "⚠ НАКЛАДКА: ПК вже зайнятий" }),
  // Нічна частина п'ятниці (01:00 сб) — належить робочому дню п'ятниці.
  sheetRow({ date: SAT, b: 7, from: "01:00", to: "03:00", name: "Нічний", status: "✓ OK" }),
  // Несуміжні ПК однієї броні — два рядки з одним ID.
  sheetRow({ date: SAT, b: 1, from: "15:00", to: "17:00", name: "Ян", contact: "insta", status: "✓ OK", id: "R-yan" }),
  sheetRow({ date: SAT, b: 3, from: "15:00", to: "17:00", name: "Ян", contact: "insta", status: "✓ OK", id: "R-yan" }),
  sheetRow({ date: SAT, b: 9, from: "10:00", to: "12:00", name: "Ранній", status: "⏰ поза годинами роботи" }),
  // Минула бронь Андрія.
  sheetRow({ date: THU - 7, b: 2, from: "14:00", to: "15:00", name: "Андрій", contact: "+48 501 234 567", status: "✓ інший тиждень" }),
]);
const entries = toEntries(rows, PC_LIST);

describe("броні для показу", () => {
  it("рядки з одним ID злиті; ручні — окремо; за часом", () => {
    const yan = entries.find((e) => e.id === "R-yan")!;
    expect(yan).toMatchObject({ pcs: [1, 3], rows: [14, 15] });
    expect(entries.map((e) => e.name)).toEqual(["Андрій", "Андрій", "Дмитро", "Ліза", "Нічний", "Ранній", "Ян"]);
  });

  it("робочий день: 01:00 суботи — ще п'ятниця; 10:00 суботи (зачинено) — субота", () => {
    expect(businessDay(schedule, at(SAT, 1))).toBe(FRI);
    expect(businessDay(schedule, at(SAT, 10))).toBe(SAT);
    expect(businessDay(schedule, at(FRI, 18))).toBe(FRI);
  });

  it("позначки статусу", () => {
    expect(statusMark(["✓ OK"])).toBe("");
    expect(statusMark(["✓ OK", "⚠ НАКЛАДКА: ПК з групи зайнятий"])).toBe(" ⚠ накладка");
    expect(statusMark(["⏰ поза годинами роботи"])).toBe(" ⏰ поза годинами");
    expect(countLabel(1)).toBe("1 бронювання");
    expect(countLabel(3)).toBe("3 бронювання");
    expect(countLabel(5)).toBe("5 бронювань");
    expect(countLabel(11)).toBe("11 бронювань");
    expect(countLabel(22)).toBe("22 бронювання");
  });
});

describe("Сьогодні / Завтра", () => {
  it("п'ятниця: за часом, з нічною бронню і позначкою накладки", () => {
    expect(dayView(entries, s, FRI, "Сьогодні")).toBe(
      [
        "📅 <b>Сьогодні · пт 20.11</b> (12:00–06:00) — 4 бронювання",
        "",
        "16:00–19:00 · ПК 18 · Андрій · +48 501 234 567",
        "18:00–22:00 · ПК 12–17 (6 ПК) · Дмитро · tg",
        "21:00–23:00 · ПК 14 · Ліза ⚠ накладка",
        "01:00–03:00 · ПК 7 · Нічний",
      ].join("\n"),
    );
  });

  it("субота: несуміжні ПК одним рядком, ⏰", () => {
    expect(dayView(entries, s, SAT, "Завтра")).toBe(
      [
        "📅 <b>Завтра · сб 21.11</b> (12:00–06:00) — 2 бронювання",
        "",
        "10:00–12:00 · ПК 9 · Ранній ⏰ поза годинами",
        "15:00–17:00 · ПК 1, 3 (2 ПК) · Ян · insta",
      ].join("\n"),
    );
  });

  it("порожній день", () => {
    expect(dayView(entries, s, SAT + 1, "Завтра")).toContain("Бронювань немає.");
  });
});

describe("Публічна доступність без PII", () => {
  const zones = Object.fromEntries(PC_LIST.map((pc) => [pc, pc === 18 || pc === 19 ? "Stream" : "Regular"]));

  it("publicAvailabilityView показує лише кількість вільних ПК по зонах і не містить жодних імен/телефонів", () => {
    const busy = toPublicBusySlots(rows, PC_LIST, zones);
    const text = publicAvailabilityView(busy, { ...s, zones }, at(FRI, 18, 30));
    expect(text).toContain("🟢 <b>Вільні місця зараз</b> · пт 20.11 18:30");
    expect(text).toContain("<b>Regular:</b> вільно 21 з 27 ПК");
    expect(text).toContain("<b>Stream:</b> вільно 1 з 2 ПК");
    for (const pii of ["Андрій", "Дмитро", "Ліза", "Нічний", "501", "234", "tg", "insta"]) {
      expect(text).not.toContain(pii);
    }
  });

  it("коли клуб зачинений — лише час відкриття", () => {
    const busy = toPublicBusySlots(rows, PC_LIST, zones);
    expect(publicAvailabilityView(busy, { ...s, zones }, at(SAT, 8))).toBe("🔒 Клуб зараз зачинений. Відкриття: сб 21.11 о 12:00.");
  });

  it("вимкнені ПК не враховуються у вільних місцях publicAvailabilityView", () => {
    const busy = toPublicBusySlots(rows, PC_LIST, zones);
    const text = publicAvailabilityView(busy, { ...s, zones }, at(FRI, 18, 30), "uk", new Set([1, 2, 19]));
    expect(text).toContain("<b>Regular:</b> вільно 19 з 25 ПК");
    expect(text).toContain("<b>Stream:</b> вільно 0 з 1 ПК");
  });

  it("freeNowView для адміна показує конкретні вільні ПК, до котрої вони вільні, і вимкнені ПК", () => {
    const text = freeNowView(entries, { ...s, zones }, at(FRI, 17, 30), new Set([18, 25]));
    expect(text).toContain("🟢 <b>Вільні ПК зараз · 17:30</b>");
    expect(text).toContain("14 (до 18:00)");
    expect(text).toContain("1 (до закриття)");
    expect(text).toContain("⚠️ Вимкнено (недоступні): ПК 18, 25");
    expect(text).not.toContain("18 (");
    expect(freeNowView(entries, { ...s, zones }, at(SAT, 8))).toBe("🔒 <b>Клуб зараз зачинений.</b> Відкриття: сб 21.11 о 12:00.");
  });
});
