-- Адміністратори, яких власник додає кнопками в боті (крім OWNER_ID і ADMIN_IDS із wrangler.toml).
CREATE TABLE admins (
  tg_id    INTEGER PRIMARY KEY,
  name     TEXT,
  added_by INTEGER,
  added_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Одноразові запрошення в адміни: t.me/<бот>?start=adm_<token>, діють 24 год.
-- open → (людина натиснула «Стати адміністратором») pending → (власник вирішив) accepted / declined.
CREATE TABLE admin_invites (
  token      TEXT    PRIMARY KEY,
  created_by INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,                     -- мс від епохи
  status     TEXT    NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'pending', 'accepted', 'declined')),
  used_by    INTEGER,
  used_name  TEXT,
  created_at TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- Покрокові дії адміна в ЛС («➕ Нова бронь», «🚫 Заблокувати», зміна ПК у броні): одна на адміна.
CREATE TABLE admin_drafts (
  user_id    INTEGER PRIMARY KEY,
  message_id INTEGER,
  data       TEXT    NOT NULL,
  updated_at TEXT    NOT NULL DEFAULT (datetime('now'))
);
