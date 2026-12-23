// Спільне для двох скриптів, що піднімають Chromium (openBrowser, pause): scrape-complete.js
// бере ще sleep і список типів ресурсів (обробник маршрутів у нього свій — він ще й
// ріже трекери), scrape-site.js — sleep і blockAssets.
//
// gotoWithRetry свідомо НЕ тут: у скрапері він рахує помилки прогону через
// logError і має режим silent (перший прохід етапу 2 — ще не остаточна
// невдача), а в розвідці категорій просто повертає false. Спільна сигнатура
// вийшла б складнішою за обидві копії разом.

const fs = require('fs');
const { chromium } = require('playwright');

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Пауза після кожної сторінки — випадкова (HISTORY.md п. 74, рішення користувача 23.12.2026;
// до того рівно 700 мс).
const DELAY_MIN_MS = 700;
const DELAY_MAX_MS = 4000;
const pause = () => sleep(DELAY_MIN_MS + Math.random() * (DELAY_MAX_MS - DELAY_MIN_MS));

// Браузер скрапера (HISTORY.md п. 74): User-Agent звичайного Chrome тієї ж версії й системи,
// мова українська (locale дає й Accept-Language); Accept браузер ставить сам, Referer дає gotoWithRetry кожного скрипта.
// sessionFile — cookie, які видав сайт: категорії йдуть окремими процесами, а файл робить
// увесь прогін одним відвідувачем. Лежить поза output/site, тож не публікується.
async function openBrowser(sessionFile) {
  const browser = await chromium.launch({ headless: true });
  const probe = await browser.newPage();
  const userAgent = (await probe.evaluate(() => navigator.userAgent)).replace('HeadlessChrome', 'Chrome');
  await probe.close();
  const context = await browser.newContext({
    userAgent,
    locale: 'uk-UA',
    storageState: readSession(sessionFile)
  });
  return { browser, context, page: await context.newPage() };
}

function readSession(file) {
  if (!file || !fs.existsSync(file)) return undefined;
  try { return JSON.parse(fs.readFileSync(file, 'utf-8')); } catch (e) { return undefined; }
}

// Без cookie прогін теж іде, тому збій запису лише в консоль.
async function saveSession(context, file) {
  if (!file) return;
  try { await context.storageState({ path: file }); } catch (e) { console.warn(`  Cookie не збережено: ${e.message}`); }
}

// Картинки/шрифти/відео/стилі для розбору DOM не потрібні — без них сторінки
// вантажаться помітно швидше й сайт менше навантажується.
const BLOCKED_RESOURCE_TYPES = ['image', 'font', 'media', 'stylesheet'];

// .catch() обов'язковий: відхилений роут під час навігації інакше стає
// unhandled rejection і кладе процес в обхід try/finally у викликача.
function blockAssets(page, types = BLOCKED_RESOURCE_TYPES) {
  return page.route('**/*', route => {
    const done = types.includes(route.request().resourceType()) ? route.abort() : route.continue();
    return done.catch(() => {});
  });
}

// Відповідь 429 «забагато запитів» (22.12.2026, HISTORY.md п. 71): у консоль — усі
// заголовки, крім cookie, і початок тексту. Лише з них видно, чого хоче сайт: у
// звичайних відповідях жодних заголовків ліміту немає.
// Повертає Retry-After у мілісекундах; null — заголовка немає або він нерозбірливий.
async function report429(resp, url) {
  const headers = await resp.allHeaders().catch(() => resp.headers());
  const body = await resp.text().catch(e => `(не прочитано: ${e.message})`);
  console.warn(`  HTTP 429: ${url}`);
  Object.keys(headers).filter(k => !/^set-cookie$/i.test(k)).forEach(k => console.warn(`    ${k}: ${headers[k]}`));
  console.warn(`    текст відповіді: ${body.replace(/\s+/g, ' ').trim().slice(0, 500) || '(порожній)'}`);
  return retryAfterMs(headers['retry-after']);
}

// Retry-After буває числом секунд або датою (RFC 9110).
function retryAfterMs(value) {
  const v = String(value || '').trim();
  if (!v) return null;
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : Math.max(0, t - Date.now());
}

module.exports = { sleep, pause, openBrowser, saveSession, blockAssets, BLOCKED_RESOURCE_TYPES, report429, retryAfterMs };
