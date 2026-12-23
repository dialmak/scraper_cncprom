// scrape-complete.js — скрапер однієї категорії 1 рівня; URL — єдиний аргумент.
//
// Три етапи: обхід дерева категорій зі збором товарів на КОЖНОМУ вузлі (і
// проміжному теж — так знаходяться товари поза підкатегоріями); сторінка кожного
// унікального товару (назва, код, наявність, хлібні крихти); звірка з лічильником
// сайту «В наявності» і з крихтами. Результат — один output/site/<id>_catalog.json,
// записаний одним разом у кінці; хід прогону — події в scrape.jsonl.
// Черга по всіх категоріях — scrape-site.js.
const fs = require('fs');
const path = require('path');
const { nowStr, logEvent, readEvents } = require('./lib/log');
const { sleep, pause, openBrowser, saveSession, BLOCKED_RESOURCE_TYPES, report429 } = require('./lib/browser');

// ==================== НАЛАШТУВАННЯ ====================
const BASE = "https://cncprom.ua";
const HOMEPAGE_URL = "https://cncprom.ua/ua/";
const DEFAULT_START_URL = "https://cncprom.ua/ua/g1022952-istochniki-pitaniya-akkumulyatory";
const START_URL = process.argv[2] || DEFAULT_START_URL;
const MAX_DEPTH = 6;
const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 6000;
// Пауза перед повторним проходом по товарах, що не вдались на ЕТАПІ 2 —
// щоб короткий збій сайту встиг минути (див. кінець ЕТАПУ 2).
const RETRY_PASS_DELAY_MS = 60000;
// Сайт відповів 429 «забагато запитів» (HISTORY.md, п. 71): чекаємо, скільки каже
// Retry-After, але не довше RATE_WAIT_MAX_MS; без заголовка — RATE_WAIT_MS. Після
// паузи знову 429 (або паузи за весь прогін перевищили б RATE_WAIT_TOTAL_MS) —
// кінець усього прогону з кодом RATE_LIMIT_EXIT: scrape-site.js зупиняє чергу.
const RATE_WAIT_MS = 10 * 60 * 1000;
const RATE_WAIT_MAX_MS = 15 * 60 * 1000;
const RATE_WAIT_TOTAL_MS = 60 * 60 * 1000;
const RATE_LIMIT_EXIT = 75;
// Скільки чекати на появу сітки товарів (її малює React уже після
// domcontentloaded). Див. waitForProductGrid — без цього очікування
// категорія тихо отримувала 0 товарів.
const GRID_WAIT_MS = 10000;
const MAX_PAGES_SAFETY = 200;

// Усі згенеровані файли лежать в output/site/, не в корені проєкту. Шлях від
// __dirname, а не process.cwd(), тож неважливо, звідки викликано `node`.
const OUTPUT_DIR = path.join(__dirname, 'output', 'site');
if (!fs.existsSync(OUTPUT_DIR)) fs.mkdirSync(OUTPUT_DIR, { recursive: true });

// Ім'я файлу починається з ID категорії (не з назви типу файлу) — так усі
// файли однієї категорії стоять поруч один з одним при сортуванні за іменем
// у провіднику/файловому менеджері, замість групування за типом файлу.
const START_CATEGORY_ID = (START_URL.match(/\/g(\d+)-/) || [, "unknown"])[1];
// Один файл на категорію: дерево + товари + звірка, записується ОДИН раз у
// кінці прогону. Раніше було двоє — дерево в кінці етапу 1 і CSV у кінці
// етапу 2, — і через цей розрив build-maps.js мусив вгадувати, чи не зібрано
// мапу з дерева одного прогону й товарів іншого (еталонна категорія, поріг у
// годинах, заглушки "застаріло"). З одним файлом такої ситуації не буває.
const OUTPUT_CATALOG = path.join(OUTPUT_DIR, `${START_CATEGORY_ID}_catalog.json`);
const OUTPUT_FAILED = path.join(OUTPUT_DIR, `${START_CATEGORY_ID}_failed_urls.json`);
// Помилки цього прогону — ті самі, що записи error у scrape.jsonl, але окремо по
// категорії й повним текстом з адресою: з них build-maps.js складає панель
// «Помилки» на map.html.
const OUTPUT_ERRORS = path.join(OUTPUT_DIR, `${START_CATEGORY_ID}_errors.json`);

// Трекери й аналітика ріжуться на додачу до типів ресурсів з lib/browser.js. Дві останні
// адреси (каруселі «також замовляють» і «Подібні товари», їх просить сама сторінка товару)
// robots.txt магазину забороняє роботам, тож скрапер їх не чіпає (HISTORY.md, п. 72).
const BLOCKED_PATTERNS = [
  'google-analytics.com', 'googletagmanager.com', 'doubleclick.net',
  'facebook.net', 'facebook.com/tr', 'connect.facebook.net',
  'ringostat.com', 'hotjar.com', 'criteo.com',
  '/ptrack', '/gatrack', 'advtracking',
  '/accessory_slider_block_html', '/related_slider_block_html'
];

// ==================== ЛОГ (scrape.jsonl — доповнюється, ніколи не перезаписується) ====================
// Один файл на весь проєкт (не per-категорія, як JSON-каталоги), бо це історія
// запусків скрапера в часі, а не результат конкретного прогону. Лежить в output/
// разом з рештою згенерованого, а не в корені проєкту.
//
// JSONL, а не текст (з 26.09.2026, до того — scrape.log): сторінка будує з нього
// таблицю прогону, і тоді розбирати формулювання не треба — зміна слова в рядку
// нічого не ламає.
const LOG_FILE = path.join(OUTPUT_DIR, "scrape.jsonl");
// Ідентифікатор прогону: scrape-site.js запускає кожну категорію окремим
// процесом, тож без спільного id 23 категорії однієї ночі виглядали б як 23
// різні прогони. Передається через середовище; поодинокий запуск робить свій.
const RUN_ID = process.env.SCRAPE_RUN_ID || new Date().toISOString();
// Обхід частинами (scrape-site.js --partial, HISTORY.md п. 73): ціна, наявність, назва й
// код щоночі з карток категорій, а сторінки товарів відкриваються лише за планом (plan.ids:
// ті, що найдовше не перевірялись) і для нових чи змінених, до plan.fresh за прогін. Решта
// полів береться з попереднього каталогу. Без плану (null) скрапер відкриває всі сторінки.
const PLAN = process.env.SCRAPE_PLAN ? JSON.parse(fs.readFileSync(process.env.SCRAPE_PLAN, 'utf8')) : null;
const runEvents = () => readEvents(LOG_FILE).filter(e => e.run === RUN_ID);
const logEvt = (ev, fields) => logEvent(LOG_FILE, ev, Object.assign({ run: RUN_ID }, fields));
const runErrors = [];
// text — повний рядок для <id>_errors.json (панель «Помилки» на map.html, там адреса
// корисна). extra — те, що йде в scrape.jsonl замість тексту: msg без адреси й items
// [{name, url}] — з них таблиця прогону робить посилання з назвою товару.
function logError(text, extra) {
  runErrors.push({ time: nowStr(), text });
  logEvt('error', Object.assign({ id: START_CATEGORY_ID, msg: text }, extra));
}

// Попередження — у лог, але НЕ в помилки прогону: стан незвичний, але пояснюваний.
function logWarn(text, extra) {
  logEvt('warn', Object.assign({ id: START_CATEGORY_ID, msg: text }, extra));
}

// ==================== ДОПОМІЖНІ ФУНКЦІЇ ====================

class RateLimitError extends Error {}

// Пауза на 429 або RateLimitError, що спливає до фатального catch. Паузи рахуються за
// подіями лога цього прогону (waitSec): кожна категорія — окремий процес.
async function waitOutRateLimit(resp, url, alreadyWaited) {
  const asked = await report429(resp, url);
  const askedText = asked === null ? 'Retry-After немає' : `Retry-After ${Math.ceil(asked / 1000)} с`;
  // Частинами: сторінки товарів почекають до наступної ночі, стукати далі нема чого.
  if (PLAN && /\/p\d+-/.test(url)) throw new RateLimitError(`сайт обмежив запити (HTTP 429) на сторінках товарів; ${askedText}`);
  if (alreadyWaited) throw new RateLimitError(`сайт обмежив запити (HTTP 429), пауза не допомогла; ${askedText}`);
  if (asked > RATE_WAIT_MAX_MS) throw new RateLimitError(`сайт обмежив запити (HTTP 429) надовго; ${askedText}`);
  const wait = asked === null ? RATE_WAIT_MS : Math.max(asked, RETRY_DELAY_MS);
  const spent = runEvents().filter(e => e.waitSec).reduce((n, e) => n + e.waitSec * 1000, 0);
  if (spent + wait > RATE_WAIT_TOTAL_MS) {
    throw new RateLimitError(`сайт обмежує запити (HTTP 429) знову й знову: паузи вже забрали ${Math.round(spent / 60000)} хв; ${askedText}`);
  }
  logWarn(`Сайт обмежив запити (HTTP 429), пауза ${Math.max(1, Math.round(wait / 60000))} хв`, {
    waitSec: Math.ceil(wait / 1000), retryAfterSec: asked === null ? null : Math.ceil(asked / 1000)
  });
  await sleep(wait);
}

// opts.silent — не рахувати остаточну невдачу помилкою прогону (етап 2 спершу
// збирає такі товари для повторного проходу й логує лише тих, що не вдались
// і вдруге — див. кінець ЕТАПУ 2).
// opts.referer — сторінка, на якій знайдено це посилання.
async function gotoWithRetry(page, url, opts = {}) {
  let waited = false;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000, referer: opts.referer || HOMEPAGE_URL });
      // Раніше статус відповіді не перевірявся зовсім: сторінка помилки сайту
      // (429/5xx під час короткого збою) вважалась успіхом. Так у знімку за
      // 18.09.2026 три сусідні товари отримали порожні назву, код і статус —
      // а в diff це виглядало як "зникли з наявності" й наступного дня "знову
      // в наявності". Звичайні сторінки сайту віддають 200, неіснуючий товар —
      // 404 (перевірено), тож >= 400 — завжди збій, який варто повторити.
      // resp буває null для навігації в межах того самого документа — це не збій.
      // 429 — не збій сторінки: повторювати одразу марно, а нові спроби, схоже,
      // лише подовжують обмеження. Пауза спроб не витрачає: далі та сама сторінка.
      if (resp && resp.status() === 429) {
        await waitOutRateLimit(resp, url, waited);
        waited = true;
        attempt--;
        continue;
      }
      if (resp && resp.status() >= 400) throw new Error(`HTTP ${resp.status()}`);
      return true;
    } catch (e) {
      if (e instanceof RateLimitError) throw e;
      console.warn(`  Помилка навігації (спроба ${attempt}/${MAX_RETRIES}): ${url} — ${e.message}`);
      if (attempt < MAX_RETRIES) await sleep(RETRY_DELAY_MS);
    }
  }
  console.error(`  ПРОПУЩЕНО після ${MAX_RETRIES} спроб: ${url}`);
  if (!opts.silent) {
    const isProduct = /\/p\d+-/.test(url);
    logError(`Не вдалось завантажити після ${MAX_RETRIES} спроб: ${url}`, {
      msg: isProduct ? `Не вдалось завантажити товар після ${MAX_RETRIES} спроб`
        : `Не вдалось завантажити сторінку категорії після ${MAX_RETRIES} спроб`,
      items: [{ name: isProduct ? gridNameOf(url) : null, url }]
    });
  }
  return false;
}

function extractCategoryIdFromUrl(url) {
  const m = url.match(/\/g(\d+)-/);
  return m ? m[1] : "";
}

// Єдине місце в скрапері, де збій розмітки міг покласти ВЕСЬ прогін категорії:
// <li> без жодного з двох посилань давав TypeError усередині evaluate, і той
// спливав крізь усю рекурсію crawlTree до фатального catch. Тепер такий вузол
// просто пропускається, а збій самого $$eval логується — інакше категорія з
// поламаним списком тихо виглядала б як листок без підкатегорій.
async function getSubcategoryLinks(page, url) {
  return page.$$eval(
    "ul.cs-product-groups-list > li.cs-product-groups-list__item",
    (items, base) => items.map(li => {
      const a = li.querySelector("a.cs-product-groups-list__title") || li.querySelector("a.cs-product-groups-list__image-link");
      if (!a || !a.getAttribute("href")) return null;
      const img = li.querySelector("img");
      const src = img ? (img.getAttribute("data-src") || img.getAttribute("src") || "") : "";
      return { url: new URL(a.getAttribute("href"), base).href, name: a.textContent.trim(), image: src ? new URL(src, base).href : "" };
    }).filter(Boolean),
    BASE
  ).catch(e => {
    logError(`Не вдалось прочитати список підкатегорій: ${url} (${e.message})`);
    return [];
  });
}

async function getPagerMaxPage(page) {
  return page.$$eval(
    "div.b-pager > a.b-pager__link",
    as => {
      let max = 1;
      as.forEach(a => {
        const href = a.getAttribute("href") || "";
        const m = href.match(/\/page_(\d+)/);
        if (m) {
          const n = parseInt(m[1], 10);
          if (n > max) max = n;
        }
      });
      return max;
    }
  ).catch(() => 1);
}

// Назва товару з картки сітки — id → назва. Потрібна лише для лога: якщо
// сторінка товару потім не відкрилась, назви з неї вже не буде, а в таблиці
// прогону помилка без назви не каже, про який товар ідеться.
// На збір товарів не впливає: ті самі посилання, той самий фільтр.
const gridNames = new Map();
// id → дані картки: назва, код, наявність, ціна, стара ціна, головне фото (для обходу частинами).
const gridCards = new Map();
function readCards(page) {
  return page.$$eval('ul.cs-product-gallery > li.cs-product-gallery__item[data-product-id]', items => {
    const txt = el => el ? el.textContent.replace(/\s+/g, ' ').trim() : '';
    const num = el => { const m = txt(el).replace(/\s/g, '').match(/\d+(?:[.,]\d+)?/); return m ? parseFloat(m[0].replace(',', '.')) : null; };
    return items.map(li => {
      const priceEl = li.querySelector('.cs-goods-price__value:not(.cs-goods-price__value_type_old)');
      const img = li.querySelector('img.cs-product-gallery__image');
      const src = img ? img.getAttribute('data-src') || img.getAttribute('src') || '' : '';
      return [li.getAttribute('data-product-id'), {
        productName: txt(li.querySelector('.cs-goods-title')),
        sku: txt(li.querySelector('.cs-goods-sku')),
        availabilityStatus: txt(li.querySelector('[data-qaid="presence_data"]')),
        price: num(priceEl),
        oldPrice: num(li.querySelector('.cs-goods-price__value_type_old')),
        currency: /₴|грн/.test(txt(priceEl)) ? 'UAH' : '',
        photoId: (src.match(/\/(\d+)_/) || [])[1] || ''
      }];
    });
  }).catch(() => []);
}

// Тільки справжня сітка товарів категорії — виключає карусельні блоки
// ("Подібні товари компанії" / "Ви переглядали" / "Ми рекомендуємо").
// Повертає кількість знайдених НА СТОРІНЦІ позицій, а не приріст мапи: саме
// вона відрізняє "сторінка порожня" від "усі ці товари вже були в мапі".
async function collectProductsFromCurrentPage(page, mapOut) {
  const items = await page.$$eval(
    'ul.cs-product-gallery > li.cs-product-gallery__item a[href]',
    (as, base) => as
      .map(a => ({ href: a.getAttribute("href"), text: (a.getAttribute("title") || a.textContent || "").trim() }))
      .filter(x => /\/ua\/p\d+-[^/]*\.html$/i.test(x.href))
      .map(x => ({ url: new URL(x.href, base).href, text: x.text })),
    BASE
  ).catch(() => []);
  (await readCards(page)).forEach(([id, card]) => gridCards.set(id, card));
  items.forEach(({ url, text }) => {
    const m = url.match(/\/p(\d+)-/);
    if (!m) return;
    mapOut.set(m[1], url);
    // У картці кілька посилань (фото, назва) — беремо найдовший текст.
    if (text && text.length > (gridNames.get(m[1]) || '').length) gridNames.set(m[1], text.replace(/\s+/g, ' '));
  });
  return items.length;
}
const gridNameOf = url => { const m = String(url).match(/\/p(\d+)-/); return m ? gridNames.get(m[1]) || null : null; };

// Сітку товарів малює React уже ПІСЛЯ domcontentloaded, тому чекаємо саме її
// появу, а не фіксовану паузу. Це ключове місце: page.$$eval на нуль збігів
// НЕ кидає виняток, а повертає порожній масив — тож сторінка, яка не встигла
// відрендеритись за паузу (700 мс), давала категорії 0 товарів без жодної
// помилки, без ретраю і без рядка в scrape.log, а прогін звітував "успішно".
// Саме так у ніч на 19.09.2026 усі 14 товарів "Гальмівних резисторів"
// (154899610) втратили свою категорію й успадкували батьківську, а 20.09
// повернулись назад — у diff-звітах це виглядало як 28 справжніх переміщень.
async function waitForProductGrid(page) {
  return page.waitForSelector('ul.cs-product-gallery > li.cs-product-gallery__item', { timeout: GRID_WAIT_MS })
    .then(() => true).catch(() => false);
}

// Запобіжник на випадок СИСТЕМНОГО збою (сайт змінив розмітку сітки): без
// нього ~400 вузлів × (GRID_WAIT_MS + RETRY_DELAY_MS) додали б до нічного
// прогону кілька годин і вибили б timeout-minutes: 300 у deploy-pages.yml.
// Після такої кількості порожніх сторінок ретраї вимикаються — помилки все
// одно вже в лозі, і прогін має впасти швидко, а не через 6 годин.
const EMPTY_GRID_GIVE_UP = 10;
let emptyGridFailures = 0;

// "Зібрали 0 товарів" майже завжди означає, що сітка не відрендерилась, а не що
// категорія порожня — тому сторінку перепробовуємо, а не записуємо порожнечу як
// факт. Виняток, знайдений 23.09.2026: категорія з ПІДКАТЕГОРІЯМИ може справді
// не мати власних товарів (усі лежать глибше) — "Зубчасті шківи і натягувачі"
// (g104993823), єдина така з 407 вузлів, перевірено на живій сторінці. Тому:
//   - кінцева категорія (без підкатегорій) з 0 товарів — ПОМИЛКА, як і було;
//     саме цей випадок 19.09.2026 перекинув 14 "Гальмівних резисторів" у
//     батьківську категорію (HISTORY.md, п. 12);
//   - категорія з підкатегоріями — лише УВАГА в лозі, без помилки прогону.
// Повторну спробу робимо в обох випадках: наперед їх не відрізнити.
// opened — сторінку щойно відкрив crawlTree: першій спробі вона вже не потрібна вдруге.
async function loadListingPage(page, url, mapOut, hasSubcategories, referer, opened = false) {
  const attempts = emptyGridFailures >= EMPTY_GRID_GIVE_UP ? 1 : 2;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (!(opened && attempt === 1) && !(await gotoWithRetry(page, url, { referer }))) return false; // причину вже залоговано в gotoWithRetry
    await waitForProductGrid(page);
    if ((await collectProductsFromCurrentPage(page, mapOut)) > 0) return true;
    if (attempt < attempts) {
      console.warn(`  Сітка товарів порожня (спроба ${attempt}/${attempts}): ${url} — пробуємо ще раз`);
      await sleep(RETRY_DELAY_MS);
    }
  }
  if (hasSubcategories) {
    // Нормальний стан, а не проблема: у лог (і в таблицю «Лог скрапінгу») не
    // пишемо — лише рядок у консолі CI. До 27.09.2026 тут був logWarn, і користувач
    // справедливо спитав, чому звичайна категорія стоїть серед попереджень.
    console.log(`  Власних товарів немає (усі в підкатегоріях): ${url}`);
    return false;
  }
  emptyGridFailures++;
  logError(`Сітка товарів порожня після ${attempts} спроб: ${url}`);
  return false;
}

async function getDirectProducts(page, catUrl, hasSubcategories, referer) {
  const productMap = new Map();
  const baseNoSlash = catUrl.replace(/\/$/, "");

  const ok1 = await loadListingPage(page, catUrl, productMap, hasSubcategories, referer, true); // паузу вже зробив crawlTree
  if (!ok1) return productMap;

  let maxPage = await getPagerMaxPage(page);

  let p = 2;
  while (p <= maxPage) {
    const pageUrl = `${baseNoSlash}/page_${p}`;
    const ok = await loadListingPage(page, pageUrl, productMap, hasSubcategories, p === 2 ? catUrl : `${baseNoSlash}/page_${p - 1}`);
    await pause();
    if (ok) {
      const pageMax = await getPagerMaxPage(page);
      if (pageMax > maxPage) maxPage = pageMax;
    }
    p++;
    if (p > MAX_PAGES_SAFETY) break;
  }

  return productMap;
}

async function getSiteAvailableCounter(page) {
  return page.evaluate(() => {
    const items = [...document.querySelectorAll('li, label, span')];
    for (const el of items) {
      const text = el.textContent || "";
      const m = text.match(/В наявності\s*(\d+)/);
      if (m) return parseInt(m[1], 10);
    }
    // Сайт повністю ховає фільтр "В наявності N" (не показує "В наявності 0"),
    // коли в категорії немає жодного товару в наявності — підтверджено на
    // "Плати керування NC-Studio (PCI)" (g156789482). Тобто відсутність тексту
    // на успішно завантаженій сторінці означає 0, а не "не вдалося визначити".
    return 0;
  }).catch(() => null); // null — лише коли саму сторінку не вдалось прочитати
}

// ==================== ЕТАП 1: ОБХІД ДЕРЕВА + КАНОНІЧНЕ ПРИЗНАЧЕННЯ КАТЕГОРІЇ ====================
// productAssignments: Map<productId, {url, categoryId, categoryUrl, categoryName, level, path,
// isLeafCategory}>, path — рядок «Категорія / Підкатегорія / …».
// Перезаписується без умов — оскільки обхід іде вглиб, останній запис = найглибша
// (найточніша) категорія. Якщо товар ніде глибше не "приземлився" — лишається
// запис з проміжної категорії, що само по собі і є ознакою товару-сироти.
async function crawlTree(page, url, name, depth, path, productAssignments, treeOut, image = "", referer = HOMEPAGE_URL) {
  const ok = await gotoWithRetry(page, url, { referer });
  await pause();
  if (!ok) {
    console.error(`  Не вдалось зайти в категорію: ${url} — пропущено`);
    return;
  }
  if (!name) {
    name = await page.$eval('h1', el => el.textContent.trim()).catch(() => `Категорія ${extractCategoryIdFromUrl(url)}`);
    console.log(`Стартова категорія: ${name}`);
    logEvt('category', { id: extractCategoryIdFromUrl(url), name });
  }
  const fullPath = [...path, name];

  const subs = await getSubcategoryLinks(page, url);
  // Опис категорії (є приблизно в чверті категорій) — як його віддав сайт, без
  // обробки; читається з першої сторінки, до гортання сітки. '' — опису немає.
  // У блоці поруч з описом лежать кнопки «поділитися» (cs-social-links) і службові
  // посилання редагування — не опис; сам опис зазвичай в одному вкладеному div.
  const descriptionRaw = await page.$eval('.b-user-content', el => {
    const c = el.cloneNode(true);
    c.querySelectorAll('.cs-social-links, a[data-edit-role]').forEach(x => x.remove());
    const only = c.children.length === 1 && c.firstElementChild.tagName === 'DIV' &&
      c.textContent.trim() === c.firstElementChild.textContent.trim() ? c.firstElementChild : c;
    return only.textContent.trim() || only.querySelector('img, table') ? only.innerHTML : '';
  }).catch(() => '');
  const siteCounter = await getSiteAvailableCounter(page);
  const directProducts = await getDirectProducts(page, url, subs.length > 0, referer);
  const categoryId = extractCategoryIdFromUrl(url);
  const isLeaf = subs.length === 0 || depth >= MAX_DEPTH;

  console.log(`${"  ".repeat(depth)}[рівень ${depth}] ${name} — прямих товарів: ${directProducts.size}${siteCounter !== null ? `, лічильник сайту "в наявності": ${siteCounter}` : ""}`);

  directProducts.forEach((productUrl, id) => {
    productAssignments.set(id, {
      url: productUrl,
      categoryId,
      categoryUrl: url,
      categoryName: name,
      level: depth,
      path: fullPath.join(" / "),
      isLeafCategory: isLeaf
    });
  });

  if (treeOut) {
    treeOut.categoryId = categoryId;
    treeOut.categoryName = name;
    treeOut.url = url;
    treeOut.level = depth;
    treeOut.isLeaf = isLeaf;
    treeOut.siteAvailableCounter = siteCounter;
    treeOut.directProductCount = directProducts.size;
    treeOut.image = image;
    treeOut.descriptionRaw = descriptionRaw;
    treeOut.children = [];
  }

  if (!isLeaf) {
    for (const s of subs) {
      const childNode = treeOut ? {} : null;
      if (treeOut) treeOut.children.push(childNode);
      await crawlTree(page, s.url, s.name, depth + 1, fullPath, productAssignments, childNode, s.image, url);
    }
  }
}

// ==================== ЕТАП 2: ПОВНІ ДАНІ ПО КОЖНОМУ УНІКАЛЬНОМУ ТОВАРУ ====================
// Хлібні крихти беруться з JSON-LD (`BreadcrumbList`), а не з DOM: цей блок
// сервер віддає вже у вихідному HTML (перевірено curl'ом), тобто чекати React
// не треба, і кожна ланка має посилання виду /ua/g<id>-<slug> — тобто ID
// категорії, а не лише назву. Саме це робить звірку точною: назви сайт міняє
// (22.09 "Фланцеві гайки" стали "Гайки (фланцеві, шестигранні, квадратні)"),
// ID — ні. DOM-крихти лишаються запасним варіантом.
function readProductPage(page) {
  return page.evaluate(() => {
    const nameEl = document.querySelector('[data-qaid="product_name"]');
    const skuEl = document.querySelector('[data-qaid="product_code"]');
    const availEl = document.querySelector('[data-qaid="presence_data"]');
    // Опис — таким, як його віддав сайт: innerHTML блоку, без жодної обробки. Розбір
    // (текст, вкладки, комплект, супутні товари) — у збиранні, lib/desc-parse.js.
    const descEl = document.querySelector('[data-qaid="product_description"]');
    // Перекреслена стара ціна поруч з поточною — лише в товарів зі знижкою.
    const oldPriceEl = document.querySelector('[data-qaid="old_product_price"]');
    const oldPriceNum = oldPriceEl ? parseFloat(oldPriceEl.textContent.replace(/[^\d.,]/g, '').replace(',', '.')) : NaN;

    let crumbs = [];
    for (const el of document.querySelectorAll('script[type="application/ld+json"]')) {
      if (!/BreadcrumbList/.test(el.textContent || '')) continue;
      try {
        const data = JSON.parse(el.textContent);
        crumbs = (data.itemListElement || [])
          .map(it => {
            const item = it.item || {};
            const m = String(item['@id'] || '').match(/\/g(\d+)-/);
            return m ? { id: m[1], name: String(item.name || '').trim() } : null;
          })
          .filter(Boolean);
      } catch (e) { /* побитий JSON-LD — лишаємось із DOM-варіантом нижче */ }
      if (crumbs.length) break;
    }
    if (!crumbs.length) {
      crumbs = [...document.querySelectorAll('a[data-qaid="breadcrumbs_item"]')]
        .map(a => {
          const m = (a.getAttribute('href') || '').match(/\/g(\d+)-/);
          return m ? { id: m[1], name: a.textContent.trim() } : null;
        })
        .filter(Boolean);
    }

    let ldImage = '', price = null, currency = '';
    for (const el of document.querySelectorAll('script[type="application/ld+json"]')) {
      try {
        const data = JSON.parse(el.textContent);
        const items = Array.isArray(data) ? data : (data['@graph'] || [data]);
        const product = items.find(it => it && it['@type'] === 'Product');
        if (product) {
          ldImage = String([].concat(product.image || '')[0] || '');
          // Ціна — лише для показу у вікні «Опис» (Prom перераховує її з долара щодня).
          const offer = [].concat(product.offers || {})[0] || {};
          const v = parseFloat(offer.price != null ? offer.price : offer.lowPrice);
          if (isFinite(v)) { price = v; currency = String(offer.priceCurrency || ''); }
          break;
        }
      } catch (e) { /* побитий JSON-LD — опису немає */ }
    }

    // Фото товару — галерея над назвою (.cs-pictures: великі клітинки й мініатюри).
    // Адреса без розміру (images.prom.ua/<id>_<slug>.jpg): потрібний розмір сайт
    // підставляє сам (_w100_h100 мініатюра, _w640_h640 велике). Головне фото (JSON-LD)
    // першим, повтори за id картинки відкидаються.
    const photoBase = u => String(u || '').replace(/^(https?:\/\/images\.prom\.ua\/\d+)_w\d+_h\d+_/i, '$1_');
    const photoId = u => (String(u).match(/images\.prom\.ua\/(\d+)_/i) || [])[1];
    const photos = [];
    const seen = new Set();
    [ldImage, ...[...document.querySelectorAll('[data-qaid="product-info"] .cs-pictures img')]
      .map(i => i.getAttribute('data-src') || i.getAttribute('src'))].forEach(u => {
      const id = photoId(u);
      if (!id || seen.has(id)) return;
      seen.add(id);
      photos.push(photoBase(u));
    });

    // Специфікації — окрема вкладка сторінки товару: прикріплені файли (посібники,
    // креслення, PDF), пари [назва, адреса]. Описи часто відсилають до них
    // («Докладніше дивіться в специфікації»).
    const specs = [...document.querySelectorAll('[data-qaid="specs_item"]')]
      .map(a => [a.textContent.replace(/\s+/g, ' ').trim(), a.href])
      .filter(([n, u]) => n && /^https?:\/\//i.test(u));

    // Характеристики — пари [назва, значення] з таблиці на сторінці товару.
    const attrs = [...document.querySelectorAll('[data-qaid="attribute_item"]')].map(row => {
      const n = row.querySelector('[data-qaid="attribute_name"]');
      const v = row.querySelector('[data-qaid="attribute_value"]');
      return n && v ? [n.textContent.trim(), v.textContent.replace(/\s+/g, ' ').trim()] : null;
    }).filter(Boolean);

    return {
      productName: nameEl ? nameEl.textContent.trim() : "",
      sku: skuEl ? skuEl.textContent.trim() : "",
      availabilityStatus: availEl ? availEl.textContent.trim() : "",
      crumbs,
      descriptionRaw: descEl ? descEl.innerHTML : '',
      attrs,
      specs,
      photos,
      price,
      oldPrice: isFinite(oldPriceNum) ? oldPriceNum : null,
      currency
    };
  }).catch(() => ({ productName: "", sku: "", availabilityStatus: "", crumbs: [], descriptionRaw: '', attrs: [], specs: [], photos: [], price: null, oldPrice: null, currency: '' }));
}

// Назва, код і статус товару приходять у HTML одразу з сервером (виміряно:
// усі вже в DOM на domcontentloaded), тож гонки рендеру тут немає — на відміну
// від сітки товарів на етапі 1. Сторінка без назви означає, що прочитано НЕ
// сторінку товару (заглушку/помилку сайту, яку не впіймала перевірка статусу),
// і такий рядок не можна писати в каталог: порожній статус сторінка змін сприйме
// як "зник з наявності". Тому — ще одна спроба, а якщо знову без назви — null (товар
// піде в повторний прохід наприкінці ЕТАПУ 2).
// silent: true — перший прохід, невдача ще не рахується помилкою прогону.
async function extractProductData(page, url, assignment, silent = false) {
  const idMatch = url.match(/\/p(\d+)-/);
  const productId = idMatch ? idMatch[1] : "";
  let data = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const ok = await gotoWithRetry(page, url, { silent, referer: assignment.categoryUrl });
    await pause();
    if (!ok) return null;
    data = await readProductPage(page);
    if (data.productName) break;
    if (attempt < 2) {
      console.warn(`  Сторінка товару без назви (спроба ${attempt}/2): ${url} — пробуємо ще раз`);
      await sleep(RETRY_DELAY_MS);
    }
  }
  if (!data.productName) {
    const msg = `Сторінка товару без даних (немає назви) після 2 спроб: ${url}`;
    if (silent) console.warn(`  ${msg}`);
    else logError(msg, { msg: 'Сторінка товару відкрилась без даних після 2 спроб', items: [{ name: gridNameOf(url), url }] });
    return null;
  }

  return {
    productId,
    productName: data.productName,
    sku: data.sku,
    categoryId: assignment.categoryId,
    categoryName: assignment.categoryName,
    availabilityStatus: data.availabilityStatus,
    finalUrl: url,
    crumbIds: data.crumbs.map(c => c.id),
    crumbNames: data.crumbs.map(c => c.name),
    // Опис, як на сайті (HTML блоку опису). '' — опису на сторінці немає; поля немає
    // зовсім — каталог зібрано до переходу на сирий опис (02.10.2026).
    descriptionRaw: data.descriptionRaw,
    attrs: data.attrs,
    specs: data.specs,
    // Фото (адреси без розміру), ціна, стара перекреслена ціна (null — знижки немає).
    photos: data.photos,
    price: data.price,
    oldPrice: data.oldPrice,
    currency: data.currency,
    // Карусель «З цим товаром також замовляють» скрапер більше не читає (robots.txt):
    // завжди null, а останні зібрані списки лежать в accessories.json (lib/desc.js).
    accessories: null
  };
}

// ==================== ОБХІД ЧАСТИНАМИ ====================
// Попередні дані товарів з усіх каталогів в output/site (товар міг перейти в інший розділ):
// id → рядок. pageAt — коли востаннє відкрито сторінку товару ('' — ще не відкривали).
function readPrevious() {
  const prev = new Map();
  fs.readdirSync(OUTPUT_DIR).filter(f => /^\d+_catalog\.json$/.test(f)).forEach(f => {
    const c = JSON.parse(fs.readFileSync(path.join(OUTPUT_DIR, f), 'utf8'));
    (c.products || []).forEach(p => {
      const pageAt = p.pageAt === undefined ? c.scrapedAt : p.pageAt;
      const was = prev.get(String(p.productId));
      if (!was || was.pageAt < pageAt) prev.set(String(p.productId), Object.assign({}, p, { pageAt }));
    });
  });
  return prev;
}
// Картка й сторінка пишуть те саме з різними пробілами: порівнюємо без них.
const sameText = (a, b) => (typeof a === 'string' || typeof b === 'string')
  ? String(a || '').replace(/\s+/g, ' ').trim() === String(b || '').replace(/\s+/g, ' ').trim()
  : (a == null ? null : a) === (b == null ? null : b);
const CARD_FIELDS = ['productName', 'sku', 'availabilityStatus', 'price', 'oldPrice', 'currency'];
const photoIdOf = p => (String((p.photos || [])[0] || '').match(/images\.prom\.ua\/(\d+)_/i) || [])[1] || '';

// Рядок товару, чию сторінку сьогодні не відкрито: попередні опис, фото, характеристики й
// крихти, а назва, код, ціна й наявність — з сьогоднішньої картки. Картка без назви чи
// статусу нічого не змінює (її враховує перевірка перед етапом 2).
function rowFromCard(id, assignment, prev, card, pageAt) {
  const row = Object.assign({ productId: id, productName: '', sku: '', availabilityStatus: '', crumbIds: [], crumbNames: [], accessories: null }, prev);
  Object.assign(row, { categoryId: assignment.categoryId, categoryName: assignment.categoryName, finalUrl: assignment.url, pageAt });
  if (card && card.productName && card.availabilityStatus) {
    CARD_FIELDS.forEach(k => { if (!sameText(row[k], card[k])) row[k] = card[k]; });
  }
  return row;
}

async function collectPartial(page, productAssignments, failedUrls) {
  const prev = readPrevious();
  const planned = new Set(PLAN.ids);
  const bad = [...productAssignments.keys()].filter(id => { const c = gridCards.get(id); return !c || !c.productName || !c.availabilityStatus; });
  // Картки перестали читатись — розмітка сайту змінилась: краще зупинитись, ніж записати
  // вчорашні ціни й наявність за сьогоднішні.
  if (bad.length > Math.max(3, productAssignments.size * 0.02)) throw new Error(`картки товарів не читаються: ${bad.length} з ${productAssignments.size}`);
  if (bad.length) logWarn(`Картка в категорії без назви чи наявності: ${bad.length} товарів, лишились попередні дані.`, { items: bad.map(id => ({ name: gridNames.get(id) || null, url: productAssignments.get(id).url })) });

  const before = runEvents();
  let freshLeft = PLAN.fresh - before.reduce((n, e) => n + (e.fresh || 0), 0);
  let stopped = before.some(e => e.pagesStop);
  let pages = 0, fresh = 0, isNew = 0, carried = 0;
  const differ = [];
  const rows = [];
  for (const [id, assignment] of productAssignments) {
    const was = prev.get(id), card = gridCards.get(id);
    // Новий або помітно змінений: інша назва, код, головне фото чи категорія. Ціна не ознака:
    // Prom щодня перераховує її за курсом.
    const changed = !was || (card && card.productName && (!sameText(card.productName, was.productName) || !sameText(card.sku, was.sku) ||
      (card.photoId && photoIdOf(was) && card.photoId !== photoIdOf(was)))) || String(was.categoryId) !== String(assignment.categoryId);
    if (!was) isNew++;
    const wanted = !stopped && (planned.has(id) || (changed && freshLeft > 0));
    let row = null;
    if (wanted) {
      if (!planned.has(id)) { freshLeft--; fresh++; }
      pages++;
      try {
        row = await extractProductData(page, assignment.url, assignment, true);
        if (!row) failedUrls.push(assignment.url);
      } catch (e) {
        if (!(e instanceof RateLimitError)) throw e;
        stopped = true;
        logWarn('Сайт обмежив запити (HTTP 429): решта сторінок товарів цієї ночі відкладено на наступну', { pagesStop: true });
      }
      if (row) {
        row.pageAt = new Date().toISOString();
        const d = card ? CARD_FIELDS.filter(k => !sameText(card[k], row[k])) : ['картки немає'];
        if (d.length) differ.push(`${id}: ${d.map(k => `${k} картка=${card && card[k]} сторінка=${row[k]}`).join('; ')}`);
      }
      if (pages % 20 === 0) console.log(`  сторінок товарів відкрито: ${pages}`);
    }
    // Не відкрили змінений товар — '' ставить його першим у план наступної ночі.
    if (!row) { carried++; row = rowFromCard(id, assignment, was, card, was && !changed ? was.pageAt : ''); }
    rows.push(row);
  }
  if (failedUrls.length) logError(`Не вдалось відкрити сторінки ${failedUrls.length} товарів, лишились попередні дані`, { items: failedUrls.map(url => ({ name: gridNameOf(url), url })) });
  console.log(`  Частинами: товарів ${rows.length}, відкрито сторінок ${pages} (нових і змінених поза планом ${fresh}), нових товарів ${isNew}, з попередніх даних ${carried}`);
  console.log(`  Картка проти сторінки: розбіжностей ${differ.length}`);
  differ.slice(0, 20).forEach(x => console.log(`    ${x}`));
  logEvt('pages', { id: START_CATEGORY_ID, pages, fresh, carried, isNew });
  return rows;
}

// ==================== ЗВІРКА З ХЛІБНИМИ КРИХТАМИ ====================
// Обхід дерева каже, до якої категорії товар належить за розкладкою сайту;
// крихти на сторінці товару кажуть, до якої категорії сайт відносить його сам.
// Порівнюємо ID (назви змінюються, ID — ні) і класифікуємо:
//   match      — крихти закінчуються тією самою категорією;
//   ancestor   — сайт назвав предка нашої категорії (товар лежить глибше;
//                звичайна річ на Prom, де крихти ведуть до "головної" категорії);
//   descendant — сайт назвав нащадка (наше призначення надто мілке — так
//                виглядає товар-сирота);
//   other      — зовсім інша гілка; це справжній сигнал. Саме так виглядав би
//                збій 19.09.2026, коли 14 товарів отримали категорію батька;
//   unknown    — крихт на сторінці не знайшлось.
function classifyCrumbs(crumbIds, assignedId, chainOf) {
  if (!crumbIds || crumbIds.length === 0) return "unknown";
  const crumbLeaf = crumbIds[crumbIds.length - 1];
  if (crumbLeaf === assignedId) return "match";
  const ourChain = chainOf(assignedId) || [];
  if (ourChain.includes(crumbLeaf)) return "ancestor";
  if (crumbIds.includes(assignedId)) return "descendant";
  return "other";
}

// categoryId -> ланцюг ID від кореня до цього вузла включно.
function buildChainMap(node, parents = [], out = new Map()) {
  if (!node || !node.categoryId) return out;
  const chain = [...parents, node.categoryId];
  out.set(node.categoryId, chain);
  (node.children || []).forEach(c => buildChainMap(c, chain, out));
  return out;
}

// ==================== ЗВІРКА З ЛІЧИЛЬНИКОМ САЙТУ «В НАЯВНОСТІ» ====================
// Для кожного вузла дерева зібране порівнюється з лічильником сайту "В наявності N".
// Порівнюються не лише власні прямі товари вузла, а все піддерево (лічильник сайту
// на проміжній категорії враховує і підкатегорії), тому для звірки збираються
// categoryId усіх нащадків.
function collectSubtreeCategoryIds(node, acc = new Set()) {
  if (!node || !node.categoryId) return acc;
  acc.add(node.categoryId);
  (node.children || []).forEach(c => collectSubtreeCategoryIds(c, acc));
  return acc;
}

// ВАЖЛИВО: не додавати сюди "наявн" — статус відсутності товару звучить як
// "Немає в наявності" і теж містить цей підрядок, тому широка регулярка
// хибно зараховувала і недоступні товари (перевірено: 108 з 178 "Немає в
// наявності" все одно проходили як "available", поки цей коментар не додали).
function isAvailableRow(row) {
  return /готово/i.test(row.availabilityStatus || "");
}

// ВАЖЛИВО: жодного допуску на розбіжність (раніше тут був поріг
// Math.abs(diff) <= 2, обґрунтований тим, що лічильник сайту "В наявності N"
// живий і міг змінитись на 1-2 одиниці за час обходу дерева, поки хтось
// купував/знімав товари з продажу вдень). Скрипт запускається вночі — руху
// замовлень і живих правок каталогу в цей час практично нема, тому будь-яка
// відмінність від 0 — це реальна розбіжність (загублений/задвоєний товар чи
// помилка скрапінгу), а не природний дрейф. Не повертати цей допуск назад.
function buildCategoryStats(node, allRows, depth = 0, out = []) {
  if (!node || !node.categoryId) return out;
  const subtreeIds = collectSubtreeCategoryIds(node);
  const rowsInSubtree = allRows.filter(r => subtreeIds.has(r.categoryId));
  const ourTotal = rowsInSubtree.length;
  const ourAvailable = rowsInSubtree.filter(isAvailableRow).length;
  const siteCounter = node.siteAvailableCounter;
  const hasCounter = siteCounter !== null && siteCounter !== undefined;
  const diff = hasCounter ? ourAvailable - siteCounter : null;

  out.push({ depth, name: node.categoryName, categoryId: node.categoryId, ourTotal, ourAvailable, siteCounter, diff });
  (node.children || []).forEach(c => buildCategoryStats(c, allRows, depth + 1, out));
  return out;
}


// ==================== ГОЛОВНА ЛОГІКА ====================
(async () => {
  const startTime = Date.now();
  // ip — адреса машини GitHub (HISTORY.md п. 73); з домашнього комп'ютера не пишеться.
  logEvt('start', Object.assign({ id: START_CATEGORY_ID, url: START_URL }, process.env.SCRAPE_IP ? { ip: process.env.SCRAPE_IP } : {}));

  const sessionFile = process.env.SCRAPE_SESSION; // спільні cookie прогону, дає scrape-site.js
  const { browser, context, page } = await openBrowser(sessionFile);

  await page.route('**/*', route => {
    const url = route.request().url();
    const type = route.request().resourceType();
    // .catch() тут обов'язковий: якщо сторінка навігує, поки роут ще не
    // завершено, Playwright відхиляє цей проміс. Без обробника це unhandled
    // rejection, який у сучасних Node кладе процес В ОБХІД try/finally нижче —
    // тобто browser.close() не виконується і Chromium лишається сиротою.
    const done = (BLOCKED_RESOURCE_TYPES.includes(type) || BLOCKED_PATTERNS.some(p => url.includes(p)))
      ? route.abort()
      : route.continue();
    return done.catch(() => {});
  });

  let allRows = [];
  let availableCount = 0;

  try {
    console.log(`=== ЕТАП 1: обхід дерева категорій, починаючи з ${START_URL} ===`);
    const productAssignments = new Map();
    const tree = {};
    await crawlTree(page, START_URL, null, 1, [], productAssignments, tree);

    console.log(`Унікальних товарів знайдено на етапі 1: ${productAssignments.size}`);

    const orphanCount = [...productAssignments.values()].filter(a => !a.isLeafCategory).length;
    console.log(`З них товарів-сиріт (прив'язані до проміжної категорії): ${orphanCount}`);
    logEvt('stage1', { id: START_CATEGORY_ID, products: productAssignments.size, orphans: orphanCount });

    console.log(`\n=== ЕТАП 2: збір повних даних по кожному унікальному товару ===`);
    const failedUrls = [];
    const retryLater = [];
    let idx = 0;
    const total = productAssignments.size;
    if (PLAN) allRows = await collectPartial(page, productAssignments, failedUrls);
    else for (const [id, assignment] of productAssignments) {
      idx++;
      const row = await extractProductData(page, assignment.url, assignment, true);
      if (row) allRows.push(row); else retryLater.push(assignment);
      if (idx % 20 === 0 || idx === total) console.log(`  товарів оброблено: ${idx}/${total}`);
    }

    // Повторний прохід. Збої сайту бувають пачками (18.09.2026 постраждали три
    // СУСІДНІ товари), а ретраї всередині gotoWithRetry розтягнуті лише на
    // ~12 с — пачку вони не переживають. Тому товари, що не вдались, пробуємо
    // ще раз наприкінці, після окремої паузи. Помилкою прогону (logError)
    // стає лише те, що не вдалось і вдруге.
    if (retryLater.length > 0) {
      console.log(`\n  Не вдалось з першого разу: ${retryLater.length} — повторний прохід через ${RETRY_PASS_DELAY_MS / 1000} с`);
      logEvt('retry', { id: START_CATEGORY_ID, msg: `${retryLater.length} товарів не вдалось з першого разу, повторний прохід.`, pending: retryLater.length });
      await sleep(RETRY_PASS_DELAY_MS);
      let recovered = 0;
      for (const assignment of retryLater) {
        const row = await extractProductData(page, assignment.url, assignment, false);
        if (row) { allRows.push(row); recovered++; } else failedUrls.push(assignment.url);
      }
      console.log(`  Повторний прохід: відновлено ${recovered} з ${retryLater.length}`);
      logEvt('retry', { id: START_CATEGORY_ID, msg: `повторний прохід відновив ${recovered} з ${retryLater.length}.`, recovered });
    }

    console.log(`\nВсього товарів зібрано: ${allRows.length}`);
    availableCount = allRows.filter(isAvailableRow).length;
    console.log(`З них "Готово до відправки": ${availableCount}`);
    console.log(`(Порівняйте це число з лічильником "В наявності N" на сайті для рівня 1 — див. лог ЕТАПУ 1 вище)`);

    if (failedUrls.length > 0) {
      console.warn(`Не вдалось обробити ${failedUrls.length} товарів:`, failedUrls);
      fs.writeFileSync(OUTPUT_FAILED, JSON.stringify(failedUrls, null, 2));
    } else if (fs.existsSync(OUTPUT_FAILED)) {
      // Список від попереднього прогону інакше лишився б поруч зі свіжим
      // каталогом і виглядав би як поточні збої.
      fs.unlinkSync(OUTPUT_FAILED);
    }
    logEvt('stage2', { id: START_CATEGORY_ID, got: allRows.length, ready: availableCount, failed: failedUrls.length });

    // ==================== ЕТАП 3: ЗВІРКА І ЗАПИС КАТАЛОГУ ====================
    const chains = buildChainMap(tree);
    const chainOf = id => chains.get(id);
    const crumbSummary = { match: 0, ancestor: 0, descendant: 0, other: 0, unknown: 0 };
    allRows.forEach(r => {
      r.categoryPath = chainOf(r.categoryId) || [];
      r.crumbVerdict = classifyCrumbs(r.crumbIds, r.categoryId, chainOf);
      crumbSummary[r.crumbVerdict]++;
    });
    const crumbOther = allRows.filter(r => r.crumbVerdict === 'other');
    if (crumbOther.length > 0) {
      console.warn(`  Крихти сайту вказують на іншу гілку для ${crumbOther.length} товарів`);
      logWarn(`Крихти вказують на іншу гілку для ${crumbOther.length} товарів.`, {
        items: crumbOther.map(r => ({ name: r.productName || null, url: r.finalUrl }))
      });
    }

    const stats = buildCategoryStats(tree, allRows);
    const root = stats[0] || null;
    const mismatchNodes = stats
      .filter(s => s.diff !== null && s.diff !== 0)
      .map(s => ({ categoryId: s.categoryId, name: s.name, collected: s.ourAvailable, siteCounter: s.siteCounter, diff: s.diff }));

    fs.writeFileSync(OUTPUT_CATALOG, JSON.stringify({
      categoryId: START_CATEGORY_ID,
      categoryName: tree.categoryName || null,
      url: START_URL,
      scrapedAt: new Date().toISOString(),
      tree,
      products: allRows,
      reconciliation: {
        collected: root ? root.ourTotal : allRows.length,
        available: root ? root.ourAvailable : availableCount,
        siteCounter: root ? root.siteCounter : null,
        diff: root ? root.diff : null,
        mismatchNodes
      },
      crumbSummary
    }), "utf-8");
    console.log(`Каталог збережено: ${OUTPUT_CATALOG}`);

    const elapsedMin = ((Date.now() - startTime) / 60000).toFixed(1);
    console.log(`\nГотово за ${elapsedMin} хв! Файл: ${OUTPUT_CATALOG}`);
    // Усе, що треба таблиці прогону, стоїть в одному записі: рядок береться
    // з нього цілком, без збирання по попередніх подіях.
    logEvt('finish', {
      id: START_CATEGORY_ID,
      name: tree.categoryName || null,
      min: +elapsedMin,
      total: allRows.length,
      ready: availableCount,
      failed: failedUrls.length,
      orphans: orphanCount,
      rec: {
        yes: root ? root.ourAvailable : null,
        site: root ? root.siteCounter : null,
        diff: root ? root.diff : null,
        nodes: mismatchNodes.length
      },
      crumbs: crumbSummary,
      errors: runErrors.length
    });
  } catch (fatalErr) {
    const elapsedMin = ((Date.now() - startTime) / 60000).toFixed(1);
    logError(`Фатальна помилка: ${fatalErr && fatalErr.message ? fatalErr.message : fatalErr}`);
    logEvt('finish', { id: START_CATEGORY_ID, aborted: true, min: +elapsedMin, errors: runErrors.length });
    console.error('Скрапінг перервано помилкою:', fatalErr);
    process.exitCode = fatalErr instanceof RateLimitError ? RATE_LIMIT_EXIT : 1;
  } finally {
    // Пишеться в обох випадках (успіх і ПЕРЕРВАНО) — фатальна помилка теж має
    // бути видною на map.html. Порожній список видаляє файл від минулого
    // прогону, як і <id>_failed_urls.json поруч.
    try {
      if (runErrors.length > 0) fs.writeFileSync(OUTPUT_ERRORS, JSON.stringify(runErrors, null, 2), "utf-8");
      else if (fs.existsSync(OUTPUT_ERRORS)) fs.unlinkSync(OUTPUT_ERRORS);
    } catch (e) {
      console.error('Не вдалось записати список помилок прогону:', e.message);
    }
    await saveSession(context, sessionFile);
    await browser.close();
  }
})();
