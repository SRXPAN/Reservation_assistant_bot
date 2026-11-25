-- Мова клієнта (uk / pl / en / ru): щоб нагадування з Cron і повідомлення від адміна йшли тією ж мовою.
-- chosen = 1 — людина обрала мову сама (кнопкою); 0 — визначено з налаштувань Telegram (оновлюється автоматично).
CREATE TABLE user_langs (
  user_id    INTEGER PRIMARY KEY,
  lang       TEXT    NOT NULL CHECK (lang IN ('uk', 'pl', 'en', 'ru')),
  chosen     INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT    NOT NULL DEFAULT (datetime('now'))
);
