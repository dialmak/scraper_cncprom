// Дрібниці для двох скриптів, що піднімають Chromium: scrape-complete.js бере
// sleep і список типів ресурсів (обробник маршрутів у нього свій — він ще й
// ріже трекери), scrape-site.js — sleep і blockAssets.
//
// gotoWithRetry свідомо НЕ тут: у скрапері він рахує помилки прогону через
// logError і має режим silent (перший прохід етапу 2 — ще не остаточна
// невдача), а в розвідці категорій просто повертає false. Спільна сигнатура
// вийшла б складнішою за обидві копії разом.

const sleep = ms => new Promise(r => setTimeout(r, ms));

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

module.exports = { sleep, blockAssets, BLOCKED_RESOURCE_TYPES, report429, retryAfterMs };
