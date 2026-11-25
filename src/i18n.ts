// Мови клієнтської частини: українська, польська, англійська, російська.
// Мова клієнта: обрана кнопкою (🌐 або кнопка мови в публічній гілці) → інакше з налаштувань Telegram → українська.
// Зберігається в D1 (user_langs), щоб нагадування з Cron і повідомлення від адміна йшли тією ж мовою.
// Адмінська частина бота — українською.

import { safeError } from "./log";

export type Lang = "uk" | "pl" | "en" | "ru";
export const LANGS: Lang[] = ["uk", "pl", "en", "ru"];
export const LANG_BUTTON: Record<Lang, string> = { uk: "🇺🇦 Українська", pl: "🇵🇱 Polski", en: "🇬🇧 English", ru: "🇷🇺 Русский" };

export const isLang = (v: unknown): v is Lang => typeof v === "string" && (LANGS as string[]).includes(v);

/** Мова з налаштувань Telegram (language_code). Немає коду — українська; невідома мова — англійська. */
export function detectLang(code?: string | null): Lang {
  const c = (code ?? "").toLowerCase().split("-")[0];
  if (!c || c === "uk") return "uk";
  if (c === "pl") return "pl";
  if (c === "ru" || c === "be" || c === "kk") return "ru";
  return "en";
}

/** Мова для оновлення від користувача: обрана ним → інакше з Telegram (і запам'ятати для Cron). */
export async function resolveLang(db: D1Database, userId: number, languageCode?: string | null): Promise<Lang> {
  try {
    const row = await db.prepare("SELECT lang, chosen FROM user_langs WHERE user_id = ?1").bind(userId).first<{ lang: string; chosen: number }>();
    if (row?.chosen && isLang(row.lang)) return row.lang;
    const detected = languageCode ? detectLang(languageCode) : isLang(row?.lang) ? row.lang : detectLang(null);
    if (!row || row.lang !== detected) {
      await db
        .prepare(
          `INSERT INTO user_langs (user_id, lang, chosen) VALUES (?1, ?2, 0)
           ON CONFLICT (user_id) DO UPDATE SET lang = excluded.lang, updated_at = datetime('now') WHERE user_langs.chosen = 0`,
        )
        .bind(userId, detected)
        .run();
    }
    return detected;
  } catch (err) {
    console.error("Мова користувача", safeError(err));
    return detectLang(languageCode);
  }
}

/** Користувач сам обрав мову. */
export async function chooseLang(db: D1Database, userId: number, lang: Lang): Promise<void> {
  await db
    .prepare(
      `INSERT INTO user_langs (user_id, lang, chosen) VALUES (?1, ?2, 1)
       ON CONFLICT (user_id) DO UPDATE SET lang = excluded.lang, chosen = 1, updated_at = datetime('now')`,
    )
    .bind(userId, lang)
    .run();
}

/** Збережена мова (для Cron і повідомлень від адміна). Немає — українська. */
export async function storedLang(db: D1Database, userId: number): Promise<Lang> {
  try {
    const row = await db.prepare("SELECT lang FROM user_langs WHERE user_id = ?1").bind(userId).first<{ lang: string }>();
    return isLang(row?.lang) ? row.lang : "uk";
  } catch {
    return "uk";
  }
}

/* ───────────── тексти ───────────── */

const uk = {
  weekdays: ["пн", "вт", "ср", "чт", "пт", "сб", "нд"],
  pc: "ПК",
  pcsCount: (n: number) => `(${n} ПК)`,
  hours: "год",
  minutes: "хв",
  untilDay: (day: string) => `(до ${day})`,

  // Головне меню
  welcome:
    "👋 <b>Вітаємо в комп'ютерному клубі!</b>\n\nТут ви можете за хвилину забронювати ПК на потрібний час, переглянути свої активні броні або дізнатися графік роботи.\n\nОберіть дію нижче:",
  bookPc: "🎮 Забронювати ПК",
  myBookings: "📋 Мої броні",
  info: "📍 Адреса та графік",
  language: "🌐 Мова · Language",
  chooseLanguage: "🌐 <b>Оберіть мову</b>",
  languageSaved: "Мову змінено",
  adminPanel: "🛠 Адмін-панель",
  back: "⬅️ Назад",
  cancel: "❌ Скасувати",
  mainMenu: "⬅️ Головне меню",
  home: "🏠 Головне меню",
  useMenu: "Користуйтесь кнопками меню нижче 👇",
  onlyPrivate: "Доступно лише в особистих повідомленнях.",
  adminsOnly: "⛔ Команда доступна лише адміністраторам.",
  tempError: "❗ Тимчасова помилка. Спробуйте ще раз.",
  staleForm: "Ця форма застаріла. Почніть спочатку.",
  bookingCancelledToast: "Бронювання скасовано",
  unavailable: "Бронь недоступна.",

  // Графік
  infoTitle: "📍 <b>Графік роботи та зони клубу</b>",
  hoursTitle: "🕒 <b>Години роботи:</b>",
  zonesTitle: "💻 <b>Ігрові зони:</b>",
  allDay: "Цілодобово",
  dayOff: "Вихідний",
  zoneGeneral: "Загальна",
  closedNow: "🔒 Клуб зараз зачинений.",
  opensAt: (day: string, time: string) => ` Відкриття: ${day} о ${time}.`,
  freeNowTitle: "🟢 <b>Вільні місця зараз</b>",
  freeOf: (free: number, total: number) => `вільно ${free} з ${total} ПК`,
  freeTotal: (free: number, total: number) => `Вільно ${free} з ${total} ПК`,

  // Майстер
  hDate: "Дата",
  hZone: "Зона",
  hPicked: "Обрані ПК",
  hTime: "Час",
  hStart: "Початок",
  hPcs: "ПК",
  hName: "Ім'я",
  hContact: "Контакт",
  today: "Сьогодні",
  tomorrow: "Завтра",
  nowNight: "Зараз · ніч",
  step1: "📅 <b>Крок 1/6 · Оберіть дату</b>\n\nОберіть день бронювання з найближчих 7 днів:",
  step2: "💻 <b>Крок 2/6 · Оберіть ігрову зону</b>",
  countTitle: "👥 <b>Кількість ПК</b>\nОберіть, скільки комп'ютерів потрібно (підберемо поруч), або вкажіть конкретні номери:",
  countBtn: (n: number) => `${n} ПК`,
  moreThan: (max: number) => `👥 Більше ${max} (зв'язок з адміном)`,
  pickNumbers: "🔢 Обрати конкретні номери ПК",
  pickTitle: (max: number) => `🔢 <b>Оберіть конкретні номери ПК</b> (від 1 до ${max}):`,
  nextN: (n: number) => `➡️ Далі (${n} ПК)`,
  noHours: "На обрану дату немає вільних годин для цих параметрів.",
  step3: "🕒 <b>Крок 3/6 · Оберіть час початку</b>\n\nПоказано лише години, коли потрібна кількість ПК вільна:",
  noSlotsFromTime: "⚠️ На цей час уже немає доступних слотів. Оберіть інший час початку.",
  step4: "⏱ <b>Крок 4/6 · Оберіть тривалість</b>",
  toCloseShort: (h: number) => `${h} год · до закриття`,
  toClose: (d: string) => `До закриття (${d})`,
  step5: "👤 <b>Крок 5/6 · Ваше ім'я</b>\n\nЯк вас записати на бронь?",
  recordAs: (name: string) => `👤 Записати як: ${name}`,
  otherName: "✏️ Ввести інше ім'я",
  sendName: "✏️ <b>Надішліть ваше ім'я</b> повідомленням у чат:",
  nameEmpty: "⚠️ Ім'я не може бути порожнім. Напишіть ваше ім'я:",
  enterNameManually: "Введіть ім'я вручну",
  step6Phone:
    "📞 <b>Крок 6/6 · Контакт для зв'язку</b>\n\nПоділіться номером телефону кнопкою нижче або введіть його повідомленням (напр. <code>+48 501 234 567</code>):",
  step6Username: (u: string) => `📞 <b>Крок 6/6 · Контакт для зв'язку</b>\n\nВаш Telegram: <code>@${u}</code>\nБажаєте також додати номер телефону?`,
  continueNoPhone: "➡️ Продовжити без телефону",
  addPhone: "📱 Додати номер телефону",
  phonePrompt: "👇 Натисніть кнопку нижче, щоб поділитися номером, або надішліть його текстом:",
  sharePhone: "📱 Поділитися номером телефону",
  badPhone: "⚠️ Некоректний номер телефону. Введіть від 9 до 15 цифр (напр. <code>+48 501 234 567</code>) або поділіться контактом кнопкою нижче:",
  phoneRequired: "Потрібен номер телефону",
  confirmTitle: "📝 <b>Перевірте деталі бронювання</b>",
  confirmHint: "Натисніть «Підтвердити бронь», щоб забронювати ПК.",
  confirmBtn: "✅ Підтвердити бронь",
  change: "✏️ Змінити",
  whatToChange: "✏️ <b>Що бажаєте змінити?</b>",
  editDate: "📅 Дата",
  editZone: "💻 Зона / ПК",
  editTime: "🕒 Час",
  editName: "👤 Ім'я",
  editContact: "📞 Контакт",
  backToCheck: "⬅️ Назад до перевірки",
  closedDay: "У цей день клуб зачинений",
  zoneNotFound: "Зону не знайдено",
  badCount: "Некоректна кількість ПК",
  searching: "Шукаю вільний час…",
  moreTitle: (max: number) =>
    `👥 <b>Бронювання понад ${max} ПК</b>\n\nДля великих компаній (більше ${max} ПК) зв'яжіться, будь ласка, з адміністратором клубу напряму, щоб ми зручно розсадили вашу групу.`,
  upToMax: (max: number) => `⬅️ Обрати до ${max} ПК`,
  badPc: "Некоректний ПК",
  maxPcs: (max: number) => `Максимум ${max} ПК в одній броні`,
  pickAtLeastOne: "Оберіть хоча б один ПК",
  badTime: "Некоректний час",
  justTakenToast: "Ці ПК щойно зайняли",
  durationTaken: "⚠️ На обрану тривалість ці ПК щойно зайняли. Оберіть інший час:",

  // Підтвердження і запис
  processing: "Бронювання вже обробляється…",
  writingToast: "Записую бронь…",
  writing: "⏳ <b>Перевіряю доступність та записую бронь…</b>",
  written: "✅ <b>Бронь записано!</b>",
  checkingSheet: "⏳ Перевіряю запис у таблиці…",
  confirmed: "✅ <b>Бронь підтверджено!</b>",
  seeYou: "Чекаємо на вас у клубі! Нагадаємо за 30 хв до початку.",
  notConfirmed: "⚠️ <b>Таблиця не підтвердила вашу бронь.</b>",
  adminNotified: "Адміністратора вже повідомлено — з вами зв'яжуться.",
  retryHint: "Натисніть «Підтвердити бронь», щоб спробувати ще раз.",
  lockBusy: "Таблицю зараз записує хтось інший — спробуйте ще раз за кілька секунд.",
  writeFailed: "Не вдалося записати бронь через тимчасову помилку.",
  outOfHours: "Обраний час виходить за межі робочих годин клубу.",
  sheetFull: "Зараз записати бронь неможливо — зверніться, будь ласка, до адміністратора клубу.",
  limitAtConfirm: (max: number) => `⚠️ У вас уже є <b>${max}</b> активні броні. Скасуйте одну в «Мої броні», щоб створити нову.`,
  limitReached: (max: number) =>
    `⚠️ <b>Досягнуто ліміт бронювань</b>\n\nВи можете мати не більше <b>${max}</b> активних майбутніх броней одночасно.\n\nПерегляньте або скасуйте одну з них у розділі «Мої броні».`,
  takenPickNearest: "⚠️ <b>На жаль, ці ПК щойно зайняли.</b>\nОберіть найближчий вільний час початку:",
  takenNoMore: "⚠️ <b>На жаль, ці ПК щойно зайняли, і на цей день вільного часу більше немає.</b>",

  // Мої броні
  myEmpty: "📋 <b>Мої броні</b>\n\nУ вас поки немає активних майбутніх бронювань.",
  myTitle: (n: number, max: number) => `📋 <b>Мої активні броні</b> (${n}/${max}):`,
  detailsBtn: (when: string) => `👁 Деталі (${when})`,
  detailsTitle: "📌 <b>Деталі бронювання</b>",
  cancelBooking: "❌ Скасувати бронь",
  backToMy: "⬅️ Мої броні",
  updating: "Оновлюю…",
  confirmCancelTitle: "❓ <b>Підтвердіть скасування броні</b>\n\nВи дійсно хочете скасувати цю бронь?",
  yesCancel: "✅ Так, скасувати",
  cancelling: "Скасовую…",
  cancelledDone: "🗑 <b>Бронь скасовано.</b>",

  // Нагадування
  remSoon: (pcs: string, at: string, mins: number) => `⏰ Нагадуємо: ваша бронь ${pcs} починається о ${at} (через ${mins} хв). Все в силі?`,
  remStarted: (pcs: string, from: string, to: string) => `⏰ Нагадуємо: ваша бронь ${pcs} уже почалась (${from}–${to}). Все в силі?`,
  remDefault: "⏰ Нагадування про вашу бронь. Все в силі?",
  onTime: "👍 Буду вчасно",
  remCancelAsk: "❓ Ви впевнені, що хочете скасувати бронь?",
  confirming: "Підтверджую…",
  remGone: "Броні в таблиці вже немає.",
  remFailed: "Не вдалося оновити. Спробуйте трохи пізніше.",
  remConfirmed: (at: string) => `👍 Підтверджено о ${at}! Чекаємо на вас.`,

  // Від адміністратора
  changedByAdmin: "ℹ️ <b>Адміністратор змінив вашу бронь.</b> Нові дані:",
  cancelledByAdmin: "❌ <b>Вашу бронь скасовано адміністратором.</b>",
  contactClub: "Якщо це помилка — зв'яжіться з клубом.",
};

export type Dict = typeof uk;

const pl: Dict = {
  weekdays: ["pn", "wt", "śr", "czw", "pt", "sob", "ndz"],
  pc: "PC",
  pcsCount: (n) => `(${n} PC)`,
  hours: "godz.",
  minutes: "min",
  untilDay: (day) => `(do ${day})`,

  welcome:
    "👋 <b>Witamy w klubie komputerowym!</b>\n\nTutaj w minutę zarezerwujesz PC na wybraną godzinę, sprawdzisz swoje rezerwacje albo godziny otwarcia.\n\nWybierz, co chcesz zrobić:",
  bookPc: "🎮 Zarezerwuj PC",
  myBookings: "📋 Moje rezerwacje",
  info: "📍 Adres i godziny otwarcia",
  language: "🌐 Język · Language",
  chooseLanguage: "🌐 <b>Wybierz język</b>",
  languageSaved: "Język zmieniony",
  adminPanel: "🛠 Panel administratora",
  back: "⬅️ Wstecz",
  cancel: "❌ Anuluj",
  mainMenu: "⬅️ Menu główne",
  home: "🏠 Menu główne",
  useMenu: "Skorzystaj z przycisków menu poniżej 👇",
  onlyPrivate: "Dostępne tylko w prywatnej wiadomości.",
  adminsOnly: "⛔ Ta komenda jest dostępna tylko dla administratorów.",
  tempError: "❗ Chwilowy błąd. Spróbuj ponownie.",
  staleForm: "Ten formularz jest nieaktualny. Zacznij od nowa.",
  bookingCancelledToast: "Rezerwacja anulowana",
  unavailable: "Rezerwacja niedostępna.",

  infoTitle: "📍 <b>Godziny otwarcia i strefy klubu</b>",
  hoursTitle: "🕒 <b>Godziny otwarcia:</b>",
  zonesTitle: "💻 <b>Strefy gamingowe:</b>",
  allDay: "Całą dobę",
  dayOff: "Nieczynne",
  zoneGeneral: "Ogólna",
  closedNow: "🔒 Klub jest teraz zamknięty.",
  opensAt: (day, time) => ` Otwarcie: ${day} o ${time}.`,
  freeNowTitle: "🟢 <b>Wolne miejsca teraz</b>",
  freeOf: (free, total) => `wolne ${free} z ${total} PC`,
  freeTotal: (free, total) => `Wolne ${free} z ${total} PC`,

  hDate: "Data",
  hZone: "Strefa",
  hPicked: "Wybrane PC",
  hTime: "Godzina",
  hStart: "Początek",
  hPcs: "PC",
  hName: "Imię",
  hContact: "Kontakt",
  today: "Dziś",
  tomorrow: "Jutro",
  nowNight: "Teraz · noc",
  step1: "📅 <b>Krok 1/6 · Wybierz datę</b>\n\nWybierz dzień rezerwacji z najbliższych 7 dni:",
  step2: "💻 <b>Krok 2/6 · Wybierz strefę</b>",
  countTitle: "👥 <b>Liczba PC</b>\nWybierz, ile komputerów potrzebujesz (dobierzemy obok siebie), albo wskaż konkretne numery:",
  countBtn: (n) => `${n} PC`,
  moreThan: (max) => `👥 Więcej niż ${max} (kontakt z administratorem)`,
  pickNumbers: "🔢 Wybierz konkretne numery PC",
  pickTitle: (max) => `🔢 <b>Wybierz konkretne numery PC</b> (od 1 do ${max}):`,
  nextN: (n) => `➡️ Dalej (${n} PC)`,
  noHours: "W wybranym dniu nie ma wolnych godzin dla tych ustawień.",
  step3: "🕒 <b>Krok 3/6 · Wybierz godzinę rozpoczęcia</b>\n\nPokazujemy tylko godziny, w których potrzebna liczba PC jest wolna:",
  noSlotsFromTime: "⚠️ Na tę godzinę nie ma już wolnych miejsc. Wybierz inną godzinę rozpoczęcia.",
  step4: "⏱ <b>Krok 4/6 · Wybierz czas trwania</b>",
  toCloseShort: (h) => `${h} godz. · do zamknięcia`,
  toClose: (d) => `Do zamknięcia (${d})`,
  step5: "👤 <b>Krok 5/6 · Twoje imię</b>\n\nNa jakie imię zapisać rezerwację?",
  recordAs: (name) => `👤 Zapisz jako: ${name}`,
  otherName: "✏️ Wpisz inne imię",
  sendName: "✏️ <b>Wyślij swoje imię</b> wiadomością na czacie:",
  nameEmpty: "⚠️ Imię nie może być puste. Napisz swoje imię:",
  enterNameManually: "Wpisz imię ręcznie",
  step6Phone:
    "📞 <b>Krok 6/6 · Kontakt</b>\n\nUdostępnij numer telefonu przyciskiem poniżej albo wpisz go w wiadomości (np. <code>+48 501 234 567</code>):",
  step6Username: (u) => `📞 <b>Krok 6/6 · Kontakt</b>\n\nTwój Telegram: <code>@${u}</code>\nChcesz dodać też numer telefonu?`,
  continueNoPhone: "➡️ Dalej bez telefonu",
  addPhone: "📱 Dodaj numer telefonu",
  phonePrompt: "👇 Naciśnij przycisk poniżej, aby udostępnić numer, albo wyślij go wiadomością:",
  sharePhone: "📱 Udostępnij numer telefonu",
  badPhone: "⚠️ Nieprawidłowy numer telefonu. Wpisz od 9 do 15 cyfr (np. <code>+48 501 234 567</code>) albo udostępnij kontakt przyciskiem poniżej:",
  phoneRequired: "Potrzebny numer telefonu",
  confirmTitle: "📝 <b>Sprawdź szczegóły rezerwacji</b>",
  confirmHint: "Naciśnij „Potwierdź rezerwację”, aby zarezerwować PC.",
  confirmBtn: "✅ Potwierdź rezerwację",
  change: "✏️ Zmień",
  whatToChange: "✏️ <b>Co chcesz zmienić?</b>",
  editDate: "📅 Data",
  editZone: "💻 Strefa / PC",
  editTime: "🕒 Godzina",
  editName: "👤 Imię",
  editContact: "📞 Kontakt",
  backToCheck: "⬅️ Wróć do podsumowania",
  closedDay: "W tym dniu klub jest nieczynny",
  zoneNotFound: "Nie znaleziono strefy",
  badCount: "Nieprawidłowa liczba PC",
  searching: "Szukam wolnych godzin…",
  moreTitle: (max) =>
    `👥 <b>Rezerwacja ponad ${max} PC</b>\n\nDla większych grup (ponad ${max} PC) skontaktuj się bezpośrednio z administratorem klubu — wygodnie usadzimy całą ekipę.`,
  upToMax: (max) => `⬅️ Wybierz do ${max} PC`,
  badPc: "Nieprawidłowy PC",
  maxPcs: (max) => `Maksymalnie ${max} PC w jednej rezerwacji`,
  pickAtLeastOne: "Wybierz co najmniej jeden PC",
  badTime: "Nieprawidłowa godzina",
  justTakenToast: "Te PC właśnie zajęto",
  durationTaken: "⚠️ Na wybrany czas te PC właśnie zajęto. Wybierz inną godzinę:",

  processing: "Rezerwacja jest już przetwarzana…",
  writingToast: "Zapisuję rezerwację…",
  writing: "⏳ <b>Sprawdzam dostępność i zapisuję rezerwację…</b>",
  written: "✅ <b>Rezerwacja zapisana!</b>",
  checkingSheet: "⏳ Sprawdzam zapis…",
  confirmed: "✅ <b>Rezerwacja potwierdzona!</b>",
  seeYou: "Czekamy na Ciebie w klubie! Przypomnimy 30 min przed rozpoczęciem.",
  notConfirmed: "⚠️ <b>Nie udało się potwierdzić Twojej rezerwacji.</b>",
  adminNotified: "Administrator już wie — skontaktujemy się z Tobą.",
  retryHint: "Naciśnij „Potwierdź rezerwację”, aby spróbować ponownie.",
  lockBusy: "Ktoś inny właśnie zapisuje rezerwację — spróbuj ponownie za kilka sekund.",
  writeFailed: "Nie udało się zapisać rezerwacji z powodu chwilowego błędu.",
  outOfHours: "Wybrany czas wykracza poza godziny otwarcia klubu.",
  sheetFull: "Teraz nie można zapisać rezerwacji — skontaktuj się, proszę, z administratorem klubu.",
  limitAtConfirm: (max) => `⚠️ Masz już <b>${max}</b> aktywne rezerwacje. Anuluj jedną w „Moje rezerwacje”, aby utworzyć nową.`,
  limitReached: (max) =>
    `⚠️ <b>Osiągnięto limit rezerwacji</b>\n\nMożesz mieć jednocześnie najwyżej <b>${max}</b> aktywne przyszłe rezerwacje.\n\nSprawdź lub anuluj jedną z nich w „Moje rezerwacje”.`,
  takenPickNearest: "⚠️ <b>Niestety, te PC właśnie zajęto.</b>\nWybierz najbliższą wolną godzinę:",
  takenNoMore: "⚠️ <b>Niestety, te PC właśnie zajęto i w tym dniu nie ma już wolnych godzin.</b>",

  myEmpty: "📋 <b>Moje rezerwacje</b>\n\nNie masz jeszcze aktywnych przyszłych rezerwacji.",
  myTitle: (n, max) => `📋 <b>Moje aktywne rezerwacje</b> (${n}/${max}):`,
  detailsBtn: (when) => `👁 Szczegóły (${when})`,
  detailsTitle: "📌 <b>Szczegóły rezerwacji</b>",
  cancelBooking: "❌ Anuluj rezerwację",
  backToMy: "⬅️ Moje rezerwacje",
  updating: "Odświeżam…",
  confirmCancelTitle: "❓ <b>Potwierdź anulowanie</b>\n\nNa pewno chcesz anulować tę rezerwację?",
  yesCancel: "✅ Tak, anuluj",
  cancelling: "Anuluję…",
  cancelledDone: "🗑 <b>Rezerwacja anulowana.</b>",

  remSoon: (pcs, at, mins) => `⏰ Przypominamy: Twoja rezerwacja ${pcs} zaczyna się o ${at} (za ${mins} min). Wszystko aktualne?`,
  remStarted: (pcs, from, to) => `⏰ Przypominamy: Twoja rezerwacja ${pcs} już trwa (${from}–${to}). Wszystko aktualne?`,
  remDefault: "⏰ Przypomnienie o Twojej rezerwacji. Wszystko aktualne?",
  onTime: "👍 Będę na czas",
  remCancelAsk: "❓ Na pewno chcesz anulować rezerwację?",
  confirming: "Potwierdzam…",
  remGone: "Tej rezerwacji już nie ma.",
  remFailed: "Nie udało się zaktualizować. Spróbuj trochę później.",
  remConfirmed: (at) => `👍 Potwierdzono o ${at}! Czekamy na Ciebie.`,

  changedByAdmin: "ℹ️ <b>Administrator zmienił Twoją rezerwację.</b> Nowe dane:",
  cancelledByAdmin: "❌ <b>Twoja rezerwacja została anulowana przez administratora.</b>",
  contactClub: "Jeśli to pomyłka — skontaktuj się z klubem.",
};

const en: Dict = {
  weekdays: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
  pc: "PC",
  pcsCount: (n) => `(${n} PCs)`,
  hours: "h",
  minutes: "min",
  untilDay: (day) => `(until ${day})`,

  welcome: "👋 <b>Welcome to the gaming club!</b>\n\nBook a PC in a minute, check your bookings or see our opening hours.\n\nChoose an option below:",
  bookPc: "🎮 Book a PC",
  myBookings: "📋 My bookings",
  info: "📍 Address & opening hours",
  language: "🌐 Language",
  chooseLanguage: "🌐 <b>Choose your language</b>",
  languageSaved: "Language changed",
  adminPanel: "🛠 Admin panel",
  back: "⬅️ Back",
  cancel: "❌ Cancel",
  mainMenu: "⬅️ Main menu",
  home: "🏠 Main menu",
  useMenu: "Please use the menu buttons below 👇",
  onlyPrivate: "Available in a private chat only.",
  adminsOnly: "⛔ This command is for administrators only.",
  tempError: "❗ Temporary error. Please try again.",
  staleForm: "This form is out of date. Please start again.",
  bookingCancelledToast: "Booking cancelled",
  unavailable: "Booking unavailable.",

  infoTitle: "📍 <b>Opening hours and club zones</b>",
  hoursTitle: "🕒 <b>Opening hours:</b>",
  zonesTitle: "💻 <b>Gaming zones:</b>",
  allDay: "24 hours",
  dayOff: "Closed",
  zoneGeneral: "General",
  closedNow: "🔒 The club is closed right now.",
  opensAt: (day, time) => ` Opens: ${day} at ${time}.`,
  freeNowTitle: "🟢 <b>Free right now</b>",
  freeOf: (free, total) => `${free} of ${total} PCs free`,
  freeTotal: (free, total) => `${free} of ${total} PCs free`,

  hDate: "Date",
  hZone: "Zone",
  hPicked: "Selected PCs",
  hTime: "Time",
  hStart: "Start",
  hPcs: "PCs",
  hName: "Name",
  hContact: "Contact",
  today: "Today",
  tomorrow: "Tomorrow",
  nowNight: "Now · night",
  step1: "📅 <b>Step 1/6 · Choose a date</b>\n\nPick a day within the next 7 days:",
  step2: "💻 <b>Step 2/6 · Choose a gaming zone</b>",
  countTitle: "👥 <b>Number of PCs</b>\nHow many computers do you need? We'll seat you next to each other. Or pick specific numbers:",
  countBtn: (n) => (n === 1 ? "1 PC" : `${n} PCs`),
  moreThan: (max) => `👥 More than ${max} (contact the staff)`,
  pickNumbers: "🔢 Pick specific PC numbers",
  pickTitle: (max) => `🔢 <b>Pick specific PC numbers</b> (1 to ${max}):`,
  nextN: (n) => `➡️ Next (${n} PC${n === 1 ? "" : "s"})`,
  noHours: "No free hours on this date for these settings.",
  step3: "🕒 <b>Step 3/6 · Choose a start time</b>\n\nOnly times when enough PCs are free are shown:",
  noSlotsFromTime: "⚠️ Nothing is free at this time anymore. Please choose another start time.",
  step4: "⏱ <b>Step 4/6 · Choose the duration</b>",
  toCloseShort: (h) => `${h} h · until closing`,
  toClose: (d) => `Until closing (${d})`,
  step5: "👤 <b>Step 5/6 · Your name</b>\n\nWhat name should we put on the booking?",
  recordAs: (name) => `👤 Book as: ${name}`,
  otherName: "✏️ Enter another name",
  sendName: "✏️ <b>Send your name</b> as a message in this chat:",
  nameEmpty: "⚠️ The name can't be empty. Please type your name:",
  enterNameManually: "Please type your name",
  step6Phone: "📞 <b>Step 6/6 · Contact</b>\n\nShare your phone number with the button below or type it in a message (e.g. <code>+48 501 234 567</code>):",
  step6Username: (u) => `📞 <b>Step 6/6 · Contact</b>\n\nYour Telegram: <code>@${u}</code>\nWould you like to add a phone number as well?`,
  continueNoPhone: "➡️ Continue without phone",
  addPhone: "📱 Add phone number",
  phonePrompt: "👇 Tap the button below to share your number, or send it as a message:",
  sharePhone: "📱 Share phone number",
  badPhone: "⚠️ Invalid phone number. Enter 9 to 15 digits (e.g. <code>+48 501 234 567</code>) or share your contact with the button below:",
  phoneRequired: "A phone number is required",
  confirmTitle: "📝 <b>Check your booking details</b>",
  confirmHint: "Tap “Confirm booking” to book the PC.",
  confirmBtn: "✅ Confirm booking",
  change: "✏️ Change",
  whatToChange: "✏️ <b>What would you like to change?</b>",
  editDate: "📅 Date",
  editZone: "💻 Zone / PCs",
  editTime: "🕒 Time",
  editName: "👤 Name",
  editContact: "📞 Contact",
  backToCheck: "⬅️ Back to summary",
  closedDay: "The club is closed on this day",
  zoneNotFound: "Zone not found",
  badCount: "Invalid number of PCs",
  searching: "Looking for free times…",
  moreTitle: (max) =>
    `👥 <b>Booking more than ${max} PCs</b>\n\nFor bigger groups (more than ${max} PCs) please contact the club staff directly so we can seat your whole team comfortably.`,
  upToMax: (max) => `⬅️ Choose up to ${max} PCs`,
  badPc: "Invalid PC",
  maxPcs: (max) => `Up to ${max} PCs per booking`,
  pickAtLeastOne: "Pick at least one PC",
  badTime: "Invalid time",
  justTakenToast: "These PCs were just taken",
  durationTaken: "⚠️ These PCs were just taken for this duration. Please choose another time:",

  processing: "Your booking is already being processed…",
  writingToast: "Saving your booking…",
  writing: "⏳ <b>Checking availability and saving your booking…</b>",
  written: "✅ <b>Booking saved!</b>",
  checkingSheet: "⏳ Double-checking your booking…",
  confirmed: "✅ <b>Booking confirmed!</b>",
  seeYou: "See you at the club! We'll remind you 30 min before the start.",
  notConfirmed: "⚠️ <b>We couldn't confirm your booking.</b>",
  adminNotified: "The staff have been notified and will contact you.",
  retryHint: "Tap “Confirm booking” to try again.",
  lockBusy: "Someone else is saving a booking right now — please try again in a few seconds.",
  writeFailed: "We couldn't save the booking because of a temporary error.",
  outOfHours: "The selected time is outside the club's opening hours.",
  sheetFull: "We can't save bookings right now — please contact the club staff.",
  limitAtConfirm: (max) => `⚠️ You already have <b>${max}</b> active bookings. Cancel one in “My bookings” to make a new one.`,
  limitReached: (max) =>
    `⚠️ <b>Booking limit reached</b>\n\nYou can have at most <b>${max}</b> active upcoming bookings at a time.\n\nView or cancel one of them in “My bookings”.`,
  takenPickNearest: "⚠️ <b>Sorry, these PCs were just taken.</b>\nPick the nearest free start time:",
  takenNoMore: "⚠️ <b>Sorry, these PCs were just taken and there is no more free time on this day.</b>",

  myEmpty: "📋 <b>My bookings</b>\n\nYou don't have any active upcoming bookings yet.",
  myTitle: (n, max) => `📋 <b>My active bookings</b> (${n}/${max}):`,
  detailsBtn: (when) => `👁 Details (${when})`,
  detailsTitle: "📌 <b>Booking details</b>",
  cancelBooking: "❌ Cancel booking",
  backToMy: "⬅️ My bookings",
  updating: "Refreshing…",
  confirmCancelTitle: "❓ <b>Confirm cancellation</b>\n\nAre you sure you want to cancel this booking?",
  yesCancel: "✅ Yes, cancel",
  cancelling: "Cancelling…",
  cancelledDone: "🗑 <b>Booking cancelled.</b>",

  remSoon: (pcs, at, mins) => `⏰ Reminder: your booking ${pcs} starts at ${at} (in ${mins} min). Still coming?`,
  remStarted: (pcs, from, to) => `⏰ Reminder: your booking ${pcs} has already started (${from}–${to}). Still coming?`,
  remDefault: "⏰ Reminder about your booking. Still coming?",
  onTime: "👍 I'll be on time",
  remCancelAsk: "❓ Are you sure you want to cancel the booking?",
  confirming: "Confirming…",
  remGone: "This booking no longer exists.",
  remFailed: "Couldn't update. Please try again a bit later.",
  remConfirmed: (at) => `👍 Confirmed at ${at}! See you soon.`,

  changedByAdmin: "ℹ️ <b>The club staff changed your booking.</b> New details:",
  cancelledByAdmin: "❌ <b>Your booking was cancelled by the club staff.</b>",
  contactClub: "If this is a mistake, please contact the club.",
};

const ru: Dict = {
  weekdays: ["пн", "вт", "ср", "чт", "пт", "сб", "вс"],
  pc: "ПК",
  pcsCount: (n) => `(${n} ПК)`,
  hours: "ч",
  minutes: "мин",
  untilDay: (day) => `(до ${day})`,

  welcome:
    "👋 <b>Добро пожаловать в компьютерный клуб!</b>\n\nЗдесь можно за минуту забронировать ПК на нужное время, посмотреть свои брони или узнать график работы.\n\nВыберите действие ниже:",
  bookPc: "🎮 Забронировать ПК",
  myBookings: "📋 Мои брони",
  info: "📍 Адрес и график",
  language: "🌐 Язык · Language",
  chooseLanguage: "🌐 <b>Выберите язык</b>",
  languageSaved: "Язык изменён",
  adminPanel: "🛠 Админ-панель",
  back: "⬅️ Назад",
  cancel: "❌ Отмена",
  mainMenu: "⬅️ Главное меню",
  home: "🏠 Главное меню",
  useMenu: "Пользуйтесь кнопками меню ниже 👇",
  onlyPrivate: "Доступно только в личных сообщениях.",
  adminsOnly: "⛔ Команда доступна только администраторам.",
  tempError: "❗ Временная ошибка. Попробуйте ещё раз.",
  staleForm: "Эта форма устарела. Начните заново.",
  bookingCancelledToast: "Бронирование отменено",
  unavailable: "Бронь недоступна.",

  infoTitle: "📍 <b>График работы и зоны клуба</b>",
  hoursTitle: "🕒 <b>Часы работы:</b>",
  zonesTitle: "💻 <b>Игровые зоны:</b>",
  allDay: "Круглосуточно",
  dayOff: "Выходной",
  zoneGeneral: "Общая",
  closedNow: "🔒 Клуб сейчас закрыт.",
  opensAt: (day, time) => ` Открытие: ${day} в ${time}.`,
  freeNowTitle: "🟢 <b>Свободные места сейчас</b>",
  freeOf: (free, total) => `свободно ${free} из ${total} ПК`,
  freeTotal: (free, total) => `Свободно ${free} из ${total} ПК`,

  hDate: "Дата",
  hZone: "Зона",
  hPicked: "Выбранные ПК",
  hTime: "Время",
  hStart: "Начало",
  hPcs: "ПК",
  hName: "Имя",
  hContact: "Контакт",
  today: "Сегодня",
  tomorrow: "Завтра",
  nowNight: "Сейчас · ночь",
  step1: "📅 <b>Шаг 1/6 · Выберите дату</b>\n\nВыберите день брони из ближайших 7 дней:",
  step2: "💻 <b>Шаг 2/6 · Выберите игровую зону</b>",
  countTitle: "👥 <b>Количество ПК</b>\nВыберите, сколько компьютеров нужно (подберём рядом), или укажите конкретные номера:",
  countBtn: (n) => `${n} ПК`,
  moreThan: (max) => `👥 Больше ${max} (связь с администратором)`,
  pickNumbers: "🔢 Выбрать конкретные номера ПК",
  pickTitle: (max) => `🔢 <b>Выберите конкретные номера ПК</b> (от 1 до ${max}):`,
  nextN: (n) => `➡️ Далее (${n} ПК)`,
  noHours: "На выбранную дату нет свободного времени для этих параметров.",
  step3: "🕒 <b>Шаг 3/6 · Выберите время начала</b>\n\nПоказано только время, когда нужное количество ПК свободно:",
  noSlotsFromTime: "⚠️ На это время уже нет свободных мест. Выберите другое время начала.",
  step4: "⏱ <b>Шаг 4/6 · Выберите длительность</b>",
  toCloseShort: (h) => `${h} ч · до закрытия`,
  toClose: (d) => `До закрытия (${d})`,
  step5: "👤 <b>Шаг 5/6 · Ваше имя</b>\n\nНа какое имя записать бронь?",
  recordAs: (name) => `👤 Записать как: ${name}`,
  otherName: "✏️ Ввести другое имя",
  sendName: "✏️ <b>Отправьте ваше имя</b> сообщением в чат:",
  nameEmpty: "⚠️ Имя не может быть пустым. Напишите ваше имя:",
  enterNameManually: "Введите имя вручную",
  step6Phone:
    "📞 <b>Шаг 6/6 · Контакт для связи</b>\n\nПоделитесь номером телефона кнопкой ниже или введите его сообщением (напр. <code>+48 501 234 567</code>):",
  step6Username: (u) => `📞 <b>Шаг 6/6 · Контакт для связи</b>\n\nВаш Telegram: <code>@${u}</code>\nХотите также добавить номер телефона?`,
  continueNoPhone: "➡️ Продолжить без телефона",
  addPhone: "📱 Добавить номер телефона",
  phonePrompt: "👇 Нажмите кнопку ниже, чтобы поделиться номером, или отправьте его текстом:",
  sharePhone: "📱 Поделиться номером телефона",
  badPhone: "⚠️ Некорректный номер телефона. Введите от 9 до 15 цифр (напр. <code>+48 501 234 567</code>) или поделитесь контактом кнопкой ниже:",
  phoneRequired: "Нужен номер телефона",
  confirmTitle: "📝 <b>Проверьте детали брони</b>",
  confirmHint: "Нажмите «Подтвердить бронь», чтобы забронировать ПК.",
  confirmBtn: "✅ Подтвердить бронь",
  change: "✏️ Изменить",
  whatToChange: "✏️ <b>Что хотите изменить?</b>",
  editDate: "📅 Дата",
  editZone: "💻 Зона / ПК",
  editTime: "🕒 Время",
  editName: "👤 Имя",
  editContact: "📞 Контакт",
  backToCheck: "⬅️ Назад к проверке",
  closedDay: "В этот день клуб закрыт",
  zoneNotFound: "Зона не найдена",
  badCount: "Некорректное количество ПК",
  searching: "Ищу свободное время…",
  moreTitle: (max) =>
    `👥 <b>Бронь больше ${max} ПК</b>\n\nДля больших компаний (больше ${max} ПК), пожалуйста, свяжитесь с администратором клуба напрямую — мы удобно рассадим вашу группу.`,
  upToMax: (max) => `⬅️ Выбрать до ${max} ПК`,
  badPc: "Некорректный ПК",
  maxPcs: (max) => `Максимум ${max} ПК в одной брони`,
  pickAtLeastOne: "Выберите хотя бы один ПК",
  badTime: "Некорректное время",
  justTakenToast: "Эти ПК только что заняли",
  durationTaken: "⚠️ На выбранную длительность эти ПК только что заняли. Выберите другое время:",

  processing: "Бронь уже обрабатывается…",
  writingToast: "Записываю бронь…",
  writing: "⏳ <b>Проверяю доступность и записываю бронь…</b>",
  written: "✅ <b>Бронь записана!</b>",
  checkingSheet: "⏳ Проверяю запись…",
  confirmed: "✅ <b>Бронь подтверждена!</b>",
  seeYou: "Ждём вас в клубе! Напомним за 30 мин до начала.",
  notConfirmed: "⚠️ <b>Не удалось подтвердить вашу бронь.</b>",
  adminNotified: "Администратор уже в курсе — с вами свяжутся.",
  retryHint: "Нажмите «Подтвердить бронь», чтобы попробовать ещё раз.",
  lockBusy: "Сейчас кто-то другой записывает бронь — попробуйте ещё раз через несколько секунд.",
  writeFailed: "Не удалось записать бронь из-за временной ошибки.",
  outOfHours: "Выбранное время выходит за часы работы клуба.",
  sheetFull: "Сейчас записать бронь нельзя — пожалуйста, обратитесь к администратору клуба.",
  limitAtConfirm: (max) => `⚠️ У вас уже есть <b>${max}</b> активные брони. Отмените одну в «Мои брони», чтобы создать новую.`,
  limitReached: (max) =>
    `⚠️ <b>Достигнут лимит броней</b>\n\nОдновременно можно иметь не больше <b>${max}</b> активных будущих броней.\n\nПосмотрите или отмените одну из них в разделе «Мои брони».`,
  takenPickNearest: "⚠️ <b>К сожалению, эти ПК только что заняли.</b>\nВыберите ближайшее свободное время:",
  takenNoMore: "⚠️ <b>К сожалению, эти ПК только что заняли, и свободного времени на этот день больше нет.</b>",

  myEmpty: "📋 <b>Мои брони</b>\n\nУ вас пока нет активных будущих броней.",
  myTitle: (n, max) => `📋 <b>Мои активные брони</b> (${n}/${max}):`,
  detailsBtn: (when) => `👁 Детали (${when})`,
  detailsTitle: "📌 <b>Детали брони</b>",
  cancelBooking: "❌ Отменить бронь",
  backToMy: "⬅️ Мои брони",
  updating: "Обновляю…",
  confirmCancelTitle: "❓ <b>Подтвердите отмену брони</b>\n\nВы действительно хотите отменить эту бронь?",
  yesCancel: "✅ Да, отменить",
  cancelling: "Отменяю…",
  cancelledDone: "🗑 <b>Бронь отменена.</b>",

  remSoon: (pcs, at, mins) => `⏰ Напоминаем: ваша бронь ${pcs} начинается в ${at} (через ${mins} мин). Всё в силе?`,
  remStarted: (pcs, from, to) => `⏰ Напоминаем: ваша бронь ${pcs} уже началась (${from}–${to}). Всё в силе?`,
  remDefault: "⏰ Напоминание о вашей брони. Всё в силе?",
  onTime: "👍 Буду вовремя",
  remCancelAsk: "❓ Вы уверены, что хотите отменить бронь?",
  confirming: "Подтверждаю…",
  remGone: "Этой брони уже нет.",
  remFailed: "Не удалось обновить. Попробуйте чуть позже.",
  remConfirmed: (at) => `👍 Подтверждено в ${at}! Ждём вас.`,

  changedByAdmin: "ℹ️ <b>Администратор изменил вашу бронь.</b> Новые данные:",
  cancelledByAdmin: "❌ <b>Ваша бронь отменена администратором.</b>",
  contactClub: "Если это ошибка — свяжитесь с клубом.",
};

const DICTS: Record<Lang, Dict> = { uk, pl, en, ru };

export const tr = (lang: Lang = "uk"): Dict => DICTS[lang];

/* ───────────── публічна гілка: одне повідомлення для всіх мов ───────────── */

/** Закріплене повідомлення в публічній гілці. */
export const PUBLIC_ENTRY_TEXT = [
  "🎮 <b>Бронювання ПК · Rezerwacja PC · PC booking · Бронирование ПК</b>",
  "",
  "🇺🇦 Натисніть кнопку своєю мовою — бронь робиться в особистих повідомленнях з ботом.",
  "🇵🇱 Kliknij przycisk w swoim języku — rezerwacja odbywa się w prywatnej wiadomości z botem.",
  "🇬🇧 Tap the button in your language — booking happens in a private chat with the bot.",
  "🇷🇺 Нажмите кнопку на своём языке — бронь делается в личных сообщениях с ботом.",
  "",
  "🔒 Ваші дані бачите тільки ви та адміністрація клубу · Twoje dane widzisz tylko Ty i administracja · Only you and the club staff see your details · Ваши данные видите только вы и администрация.",
].join("\n");

/** Кнопки мов для закріпленого повідомлення: кожна відкриває бота одразу потрібною мовою. */
export const PUBLIC_ENTRY_BUTTONS: { lang: Lang; text: string }[] = [
  { lang: "uk", text: "🇺🇦 Забронювати ПК" },
  { lang: "pl", text: "🇵🇱 Zarezerwuj PC" },
  { lang: "en", text: "🇬🇧 Book a PC" },
  { lang: "ru", text: "🇷🇺 Забронировать ПК" },
];

/** Відповідь у групі на команду чи згадку бота. */
export const PUBLIC_REDIRECT_TEXT = [
  "🔒 Бронювання ПК — лише в особистих повідомленнях бота.",
  "🇵🇱 Rezerwacja PC — tylko w prywatnej wiadomości z botem.",
  "🇬🇧 PC booking — in a private chat with the bot only.",
  "🇷🇺 Бронирование ПК — только в личных сообщениях бота.",
].join("\n");
export const PUBLIC_REDIRECT_BUTTON = "💬 Відкрити бота · Otwórz bota · Open bot";
