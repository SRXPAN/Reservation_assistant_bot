import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { durationLabel, pcsLabel } from "../src/card";
import { PC_LIST, fakeD1 } from "./helpers";

describe("тексти", () => {
  it("ПК: діапазон, несуміжні, змішані", () => {
    expect(pcsLabel([12, 13, 14, 15, 16, 17], PC_LIST)).toBe("ПК 12–17 (6 ПК)");
    expect(pcsLabel([12, 14, 16], PC_LIST)).toBe("ПК 12, 14, 16 (3 ПК)");
    expect(pcsLabel([1, 2, 3, 7], PC_LIST)).toBe("ПК 1–3, 7 (4 ПК)");
    expect(pcsLabel([18], PC_LIST)).toBe("ПК 18");
  });
  it("тривалість", () => {
    expect(durationLabel(420)).toBe("7 год");
    expect(durationLabel(150)).toBe("2 год 30 хв");
    expect(durationLabel(30)).toBe("30 хв");
  });
});

describe("міграції", () => {
  it("застосовуються по порядку на чисту базу", () => {
    expect(readdirSync("migrations").sort()).toEqual([
      "0001_init.sql",
      "0002_cards.sql",
      "0003_prompts_generic.sql",
      "0004_reminders.sql",
      "0005_client_bookings.sql",
      "0006_admins.sql",
      "0007_user_langs.sql",
      "0008_profiles_and_disabled_pcs.sql",
    ]);
    expect(() => fakeD1()).not.toThrow();
  });

  it("0003 зберігає наявні запити і дозволяє запит без картки", () => {
    const db = new DatabaseSync(":memory:");
    const apply = (f: string) => db.exec(`BEGIN;\n${readFileSync(`migrations/${f}`, "utf8")}\nCOMMIT;`);
    db.exec("PRAGMA foreign_keys = ON");
    apply("0001_init.sql");
    apply("0002_cards.sql");
    db.exec(`
      INSERT INTO cards (id, chat_id, state, data, created_by, created_by_name) VALUES ('R-1', -1, 'draft', '{}', 1, 'Сеня');
      INSERT INTO prompts (chat_id, message_id, card_id, field, user_id) VALUES (-1, 5, 'R-1', 'pcs', 1);
    `);
    apply("0003_prompts_generic.sql");
    expect(db.prepare("SELECT card_id, field FROM prompts").all()).toEqual([{ card_id: "R-1", field: "pcs" }]);
    db.exec("INSERT INTO prompts (chat_id, message_id, card_id, field, user_id) VALUES (-1, 6, NULL, 'search', 1)");
    expect(db.prepare("SELECT count(*) AS n FROM prompts").get()).toEqual({ n: 2 });
  });
});
