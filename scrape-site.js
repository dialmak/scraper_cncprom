// scrape-site.js — весь скрапінг сайту одним скриптом: спершу розвідка
// категорій 1 рівня з головної сторінки, потім послідовний прогін
// scrape-complete.js по кожній з них.
//
// Замінив пару discover-categories.js + scrape-all-categories.js (23.09.2026):
// вони завжди запускались підряд і обидва існували лише заради
// categories-site.csv між ними; список категорій тепер
// output/site/categories.json (див. lib/categories.js).
//
// Використання:
//   node scrape-site.js                  розвідка + скрапінг усіх категорій
//   node scrape-site.js --discover-only  лише оновити categories.json
//   node scrape-site.js --skip-discover  скрапити за наявним categories.json
//   node scrape-site.js --partial        обхід частинами (пробний): усі категорії, а сторінок
//                                        товарів до PAGE_BUDGET; потрібні попередні каталоги
//
// --skip-discover — це сценарій "поправити список і догнати частину": можна
// відредагувати categories.json руками (лишити потрібні рядки, змінити
// number) і прогнати саме їх, не чіпаючи розвідку.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { sleep, pause, openBrowser, saveSession, blockAssets, report429 } = require('./lib/browser');
const { readCategoriesOrExit, writeCategories, filePath } = require('./lib/categories');

const BASE = 'https://cncprom.ua';
const HOMEPAGE_URL = 'https://cncprom.ua/ua/';
const ROOT_DIR = __dirname;
const SITE_DIR = path.join(ROOT_DIR, 'output', 'site');
const HOME_FILE = 'home.html';

const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 6000;
// Код виходу scrape-complete.js «сайт обмежив запити (429), пауза не допомогла».
const RATE_LIMIT_EXIT = 75;

// --partial (HISTORY.md п. 73): Prom показує капчу приблизно після 1010 сторінок товарів з
// однієї адреси, тож за прогін відкриваємо менше. PAGE_FRESH — частка для нових і змінених.
const PAGE_BUDGET = Number(process.env.PAGE_BUDGET) || 900;
const PAGE_FRESH = Math.round(PAGE_BUDGET / 6);
// Cookie прогону: свої для кожного запуску, спільні для всіх категорій (HISTORY.md п. 74).
const SESSION_FILE = path.join(ROOT_DIR, 'output', 'session.json');
const PLAN_FILE = path.join(ROOT_DIR, 'output', 'pages-plan.json');

// Стеля на одну категорію. Найдовша реальна ("Передачі", 96553590) — 33.5 хв,
// тож 90 хв це ~2.7x запасу і водночас гарантія, що зависла категорія не
// з'їсть увесь timeout-minutes: 300 у deploy-pages.yml, лишивши чергу
// недокрученою. Перевищення приходить сюди як res.error від spawnSync.
const CATEGORY_TIMEOUT_MS = 90 * 60 * 1000;

// ==================== ОЦІНКА ЧАСУ (швидкий, приблизний метод) ====================
// Свідомий вибір користувача: швидкий метод (один заїзд на кореневу сторінку
// категорії — без обходу всього дерева) замість точного (повний ЕТАП 1
// scrape-complete.js на кожну категорію, ~30 хв на весь каталог). Ціна цього
// вибору — точність: коефіцієнт нижче калібрований на 9 реально
// відскрапованих категоріях 1 рівня (сесія 2026-09-12) і коливається в них
// від 1.17x до 2.54x (тобто оцінка може помилятись у ~2 рази на окремій
// категорії) — це відомий і прийнятий компроміс, не забутий недогляд.
//   total_products / site_available_counter:
//     1022485->2.54, 1022553->1.35, 1022837->1.80, 1022952->2.32, 1261329->1.55,
//     17662477->1.54, 18556308->1.17, 92857157->1.38, 96572435->2.40
//     середнє ~ 1.78
// ЕТАП 2 (сторінка кожного товару) — стабільно ~2.6-3.1с/товар на тих самих
// 9 категоріях, середнє 2.85с (розкид лише ~15% — саме ця складова оцінки
// надійна, а не приблизна).
// ЕТАП 1 (обхід дерева) — груба апроксимація через кількість підкатегорій
// 1-го рівня (те, що видно з тієї самої кореневої сторінки безкоштовно):
// ~10.5с/підкатегорію, теж дуже приблизно (розкид 4.5-23с на тих 9 категоріях).
const AVAILABLE_TO_TOTAL_RATIO = 1.78;
const SEC_PER_PRODUCT = 2.85;
const SEC_PER_SUBCATEGORY = 10.5;

// ==================== РОЗВІДКА ====================
// Власний gotoWithRetry, простіший за той, що в scrape-complete.js: там
// невдала навігація — це помилка прогону (logError, лічильник у ФІНІШі), тут
// просто "оцінити не вдалось".
async function gotoWithRetry(page, url, referer) {
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000, referer });
      if (resp && resp.status() === 429) {
        await report429(resp, url);
        throw new Error('HTTP 429');
      }
      return true;
    } catch (e) {
      console.warn(`  Помилка навігації (спроба ${attempt}/${MAX_RETRIES}): ${url} — ${e.message}`);
      if (attempt < MAX_RETRIES) await sleep(RETRY_DELAY_MS);
    }
  }
  console.error(`  ПРОПУЩЕНО після ${MAX_RETRIES} спроб: ${url}`);
  return false;
}

function extractCategoryIdFromUrl(url) {
  const m = String(url || '').match(/\/g(\d+)-/);
  return m ? m[1] : '';
}

// Той самий селектор, що й getSubcategoryLinks у scrape-complete.js — тут
// застосований на головній сторінці, де він так само видає плитки категорій
// (у цьому випадку — 1 рівня). Список категорій 1 рівня не захардкоджений
// ніде в проєкті: сайт може додати/прибрати категорію будь-коли.
async function getLevel1Categories(page) {
  const ok = await gotoWithRetry(page, HOMEPAGE_URL);
  await pause();
  if (!ok) return [];
  // Блок «Групи товарів та послуг» з головної — ще й таким, як його віддав сайт
  // (home.html): знімок дня зберігає його в гілці data поруч з описами товарів і
  // категорій. Решта головної (Вітрина, Новини, «Ви переглядали», «Ми рекомендуємо»)
  // не потрібна (користувач 01.10.2026).
  const raw = await page.$eval('ul.cs-product-groups-list', el => el.innerHTML).catch(() => null);
  if (raw) {
    fs.mkdirSync(SITE_DIR, { recursive: true });
    fs.writeFileSync(path.join(SITE_DIR, HOME_FILE), raw, 'utf-8');
  }
  return page.$$eval(
    'ul.cs-product-groups-list > li.cs-product-groups-list__item',
    (items, base) => items.map(li => {
      const a = li.querySelector('a.cs-product-groups-list__title') || li.querySelector('a.cs-product-groups-list__image-link');
      if (!a) return null;
      const img = li.querySelector('img');
      const src = img ? (img.getAttribute('data-src') || img.getAttribute('src') || '') : '';
      return { url: new URL(a.getAttribute('href'), base).href, name: a.textContent.trim(), image: src ? new URL(src, base).href : '' };
    }).filter(Boolean),
    BASE
  ).catch(() => []);
}

// Один заїзд на кореневу сторінку категорії дає одразу дві безкоштовні цифри:
// кількість підкатегорій (той самий контейнер, що й на головній) і лічильник
// сайту "В наявності N" (та сама регулярка, що й getSiteAvailableCounter в
// scrape-complete.js, з тим самим припущенням: відсутність тексту на успішно
// завантаженій сторінці означає 0, а не "невідомо").
async function probeCategory(page, url) {
  const ok = await gotoWithRetry(page, url, HOMEPAGE_URL);
  await pause();
  if (!ok) return { subCount: null, siteCounter: null };

  const subCount = await page.$$eval(
    'ul.cs-product-groups-list > li.cs-product-groups-list__item', els => els.length
  ).catch(() => 0);

  const siteCounter = await page.evaluate(() => {
    const items = [...document.querySelectorAll('li, label, span')];
    for (const el of items) {
      const m = (el.textContent || '').match(/В наявності\s*(\d+)/);
      if (m) return parseInt(m[1], 10);
    }
    return 0;
  }).catch(() => null);

  return { subCount, siteCounter };
}

function estimateMinutes(subCount, siteCounter) {
  if (siteCounter === null || subCount === null) return null;
  const totalSec = subCount * SEC_PER_SUBCATEGORY + siteCounter * AVAILABLE_TO_TOTAL_RATIO * SEC_PER_PRODUCT;
  return totalSec / 60;
}

async function discover() {
  const { browser, context, page } = await openBrowser();
  await blockAssets(page);
  try {
    console.log('Зчитую категорії 1 рівня з головної сторінки...');
    const found = await getLevel1Categories(page);
    console.log(`Знайдено ${found.length} категорій.\n`);

    const rows = [];
    for (let i = 0; i < found.length; i++) {
      const cat = found[i];
      const id = extractCategoryIdFromUrl(cat.url);
      const { subCount, siteCounter } = await probeCategory(page, cat.url);
      const scrapingTime = estimateMinutes(subCount, siteCounter);
      console.log(`[${i + 1}/${found.length}] ${cat.name} (${id}) — підкатегорій: ${subCount}, ` +
        `в наявності: ${siteCounter}, оцінка: ${scrapingTime !== null ? scrapingTime.toFixed(1) + ' хв' : 'н/д'}`);
      rows.push({
        categoryId: id,
        categoryName: cat.name,
        categoryUrl: cat.url,
        scrapingTime: scrapingTime === null ? null : +scrapingTime.toFixed(1),
        // Картинка плитки й місце на головній (1 — перша): порядок черги нижче інший.
        image: cat.image,
        position: i + 1,
      });
    }

    // Сортування за scrapingTime, від найменшого до найбільшого — далі черга
    // просто йде по number 1..N, без жодної власної логіки сортування.
    // Рядки без оцінки — в кінці, в порядку виявлення на сайті.
    rows.sort((a, b) => {
      if (a.scrapingTime === null && b.scrapingTime === null) return 0;
      if (a.scrapingTime === null) return 1;
      if (b.scrapingTime === null) return -1;
      return a.scrapingTime - b.scrapingTime;
    });
    const ordered = rows.map((r, i) => ({
      number: i + 1,
      categoryId: r.categoryId,
      categoryName: r.categoryName,
      categoryUrl: r.categoryUrl,
      scrapingTime: r.scrapingTime,
      image: r.image,
      position: r.position,
    }));

    if (ordered.length === 0) {
      // Порожній список означає, що розмітка головної змінилась. Перезаписати
      // ним наявний файл — найгірше, що можна зробити: далі впаде вся черга,
      // а потім і знімок.
      console.error('Не знайдено жодної категорії — лишаю попередній categories.json без змін.');
      process.exitCode = 1;
      return null;
    }
    const written = writeCategories(SITE_DIR, ordered);
    console.log(`\nЗбережено: ${written} (${ordered.length} категорій, за оцінкою часу)`);
    return ordered;
  } finally {
    // Без try/finally будь-який кидок між launch() і close() (недоступний для
    // запису файл, зміна розмітки головної) лишає Chromium живим після виходу.
    await saveSession(context, SESSION_FILE);
    await browser.close();
  }
}

// ==================== ЧЕРГА ====================
function scrapeAll(queue) {
  console.log(`\nЧерга скрапінгу (${queue.length} категорій, за number з ${path.basename(filePath(SITE_DIR))}):`);
  queue.forEach(r => console.log(`  ${r.number}. ${r.categoryName} (${r.categoryId}) — ${r.scrapingTime == null ? '?' : r.scrapingTime} хв`));

  // spawnSync (не паралельно) — навмисно один прогін scrape-complete.js за
  // раз: паралельні скрапінги того самого сайту небажані (навантаження, і
  // спільний scrape.jsonl має лишатись послідовною історією). Помилка однієї
  // категорії не зупиняє чергу — scrape-complete.js сам логує причину.
  // Один id на всю чергу: кожна категорія — окремий процес, і без цього 23
  // категорії однієї ночі виглядали б у лозі як 23 різні прогони. Передається
  // через середовище; поодинокий запуск scrape-complete.js робить собі свій.
  const runId = process.env.SCRAPE_RUN_ID || new Date().toISOString();
  let ok = 0;
  let failed = 0;
  const failures = [];
  for (let i = 0; i < queue.length; i++) {
    const r = queue[i];
    console.log(`\n=== [${i + 1}/${queue.length}] ${r.categoryName} (${r.categoryId}) ===`);

    // Порожній categoryUrl раніше проходив мовчки й НАЙГІРШИМ чином: argv[2]
    // ставав порожнім рядком, scrape-complete.js брав свій DEFAULT_START_URL і
    // перескрапував зовсім іншу категорію, перезаписуючи її власні файли.
    if (!r.categoryUrl || !/^https?:\/\//i.test(r.categoryUrl)) {
      failed++;
      failures.push(`${r.categoryId} (${r.categoryName}): порожній або некоректний categoryUrl`);
      console.error(`Категорія ${r.categoryId}: некоректний URL "${r.categoryUrl}" — пропускаємо, щоб не скрапити чужу категорію.`);
      continue;
    }

    const res = spawnSync('node', ['scrape-complete.js', r.categoryUrl], {
      cwd: ROOT_DIR, stdio: 'inherit', timeout: CATEGORY_TIMEOUT_MS,
      env: Object.assign({}, process.env, { SCRAPE_RUN_ID: runId, SCRAPE_SESSION: SESSION_FILE }),
    });

    // res.error — це "процес не вдалось запустити взагалі" (немає node в PATH)
    // або "вбито по timeout": status при цьому null, тобто без цієї перевірки
    // такий випадок не відрізнити від звичайної невдачі.
    if (res.error) {
      failed++;
      failures.push(`${r.categoryId} (${r.categoryName}): ${res.error.message}`);
      console.error(`Категорія ${r.categoryId}: процес не завершився штатно — ${res.error.message}`);
    } else if (res.status === RATE_LIMIT_EXIT) {
      // Сайт відмовляє всім запитам: решта черги дала б лише години відмов і каталоги
      // без товарів (22.12.2026, HISTORY.md п. 71). Невдалий прогін скрипт Google
      // повторить через годину.
      console.error(`\nЗУПИНЕНО: сайт обмежив запити (HTTP 429) на категорії ${r.categoryId} (${i + 1} з ${queue.length}).`);
      process.exit(1);
    } else if (res.status === 0) {
      ok++;
    } else {
      failed++;
      failures.push(`${r.categoryId} (${r.categoryName}): код виходу ${res.status}${res.signal ? `, сигнал ${res.signal}` : ''}`);
      console.warn(`Категорія ${r.categoryId} завершилась з кодом ${res.status} — продовжуємо чергу далі.`);
    }
  }

  console.log(`\nГотово: ${ok} успішно, ${failed} з помилками, разом ${queue.length}.`);
  if (failures.length > 0) {
    console.error('\nКатегорії з помилками:');
    failures.forEach(f => console.error(`  - ${f}`));
  }

  // Ненульовий код — ЛИШЕ для катастрофічного прогону (не вдалась жодна або
  // впала більшість). Окрема невдала категорія свідомо лишає код 0: інакше
  // крок скрапінгу в deploy-pages.yml падає, і разом з ним зникає весь нічний
  // результат — знімок і деплой — через одну категорію з 23.
  // А от коли впала більшість, продовжувати не можна: generate-snapshot.js
  // запише вкорочений знімок, і сторінка змін оформить це як "видалено ~4000
  // товарів", отруївши базу й на наступний день.
  if (ok === 0 || failed > ok) {
    console.error(`\nКАТАСТРОФІЧНИЙ ПРОГІН: успішних ${ok} з ${queue.length}.`);
    console.error('Зупиняємо конвеєр, щоб зіпсовані дані не потрапили в гілку data.');
    process.exit(1);
  }
}

// ==================== ОБХІД ЧАСТИНАМИ ====================
// План: товари, чию сторінку найдовше не відкривали ('' — ще ніколи). Попередні каталоги
// обов'язкові для кожного розділу: без них описи, фото й характеристики зникли б.
function writePlan(queue) {
  const all = [], missing = [];
  queue.forEach(r => {
    const f = path.join(SITE_DIR, `${r.categoryId}_catalog.json`);
    if (!fs.existsSync(f)) { missing.push(r.categoryName); return; }
    const c = JSON.parse(fs.readFileSync(f, 'utf8'));
    c.products.forEach(p => all.push({ id: String(p.productId), at: p.pageAt === undefined ? c.scrapedAt : p.pageAt }));
  });
  if (missing.length) console.warn(`Немає попереднього каталогу: ${missing.join(', ')}`);
  if (!all.length || missing.length > 2) {
    console.error('Обхід частинами потребує попередніх каталогів: спершу node fetch-published.js');
    process.exit(1);
  }
  all.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const ids = all.slice(0, PAGE_BUDGET - PAGE_FRESH).map(x => x.id);
  fs.writeFileSync(PLAN_FILE, JSON.stringify({ ids, fresh: PAGE_FRESH }));
  console.log(`План: ${ids.length} сторінок товарів із ${all.length} (найдавніша перевірка ${all[0].at || 'ще не було'}) і до ${PAGE_FRESH} нових чи змінених`);
  process.env.SCRAPE_PLAN = PLAN_FILE;
}

// Адреса, з якої йдуть запити: лише для машин GitHub, домашню не пишемо (лог публічний).
async function logIp(when) {
  if (process.env.GITHUB_ACTIONS !== 'true') return;
  try {
    const ip = (await (await fetch('https://api.ipify.org', { signal: AbortSignal.timeout(15000) })).text()).trim();
    if (!/^[\d.]+$/.test(ip)) throw new Error('незрозуміла відповідь');
    console.log(`IP машини (${when}): ${ip}`);
    process.env.SCRAPE_IP = ip;
  } catch (e) {
    console.warn(`IP машини (${when}) не визначено: ${e.message}`);
  }
}

// ==================== ЗАПУСК ====================
(async () => {
  const args = process.argv.slice(2);
  const discoverOnly = args.includes('--discover-only');
  const skipDiscover = args.includes('--skip-discover');
  const partial = args.includes('--partial');
  const unknown = args.filter(a => !['--discover-only', '--skip-discover', '--partial'].includes(a));
  if (unknown.length) {
    console.error(`Невідомі аргументи: ${unknown.join(' ')}`);
    console.error('Використання: node scrape-site.js [--discover-only | --skip-discover] [--partial]');
    process.exit(1);
  }

  fs.rmSync(SESSION_FILE, { force: true });
  await logIp('початок');
  let categories = null;
  if (!skipDiscover) {
    categories = await discover();
    if (!categories) return; // розвідка не вдалась — код виходу вже виставлено
  }
  if (discoverOnly) return;

  const list = categories || readCategoriesOrExit(SITE_DIR);
  const queue = [...list].sort((a, b) => (parseInt(a.number, 10) || 0) - (parseInt(b.number, 10) || 0));
  if (partial) writePlan(queue);
  scrapeAll(queue);
  await logIp('кінець');
})().catch(e => { console.error(e.stack || e.message || e); process.exit(1); });
