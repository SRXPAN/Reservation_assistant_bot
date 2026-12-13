-- Збереження імені та телефону клієнта для повторних бронювань (1-клік).
CREATE TABLE IF NOT EXISTS client_profiles (
  tg_id INTEGER PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Тимчасово вимкнені (зламані / недоступні) ПК, які не можна бронювати.
CREATE TABLE IF NOT EXISTS disabled_pcs (
  pc INTEGER PRIMARY KEY,
  reason TEXT NOT NULL DEFAULT '',
  updated_by INTEGER,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
