// build-change.js: change.html: числа меню lastmap.html на початку й тепер (HISTORY.md п. 77).
//
//   node build-change.js                    сторінка з output/site і change-baseline.json
//   node build-change.js --baseline <тека>  записати change-baseline.json з іншої збірки сайту
//
// «Початок» це 23.10.2026 (вибір користувача). Копії сайту за той день немає: каталоги
// відновлено з гілки data, перевірку медіа з двох сусідніх, числа збіглися з логом того
// прогону. Запускається після build-maps.js.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ICONS } = require('./lib/icons');
const { escapeHtmlOuter: esc } = require('./lib/html');
const { assetVer, faviconLinks } = require('./lib/assets');
const { fmtDate } = require('./lib/time');
const { signed } = require('./lib/num');
const { helpButtonHtml } = require('./lib/help');
const { narrowGuardHtml, narrowGameScript } = require('./lib/notice');

const DIR = path.join(__dirname, 'output', 'site');
const BASELINE = path.join(__dirname, 'change-baseline.json');
const readJson = f => JSON.parse(fs.readFileSync(f, 'utf-8'));
const hash = s => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 10);

// good: куди добре рухатись (less: що менше, то краще; без нього просто факт).
const GROUPS = [
  { title: 'Доступність медіа', items: [
    { key: 'image', icon: ICONS.image, name: 'Недоступні зображення', kind: 'bad', good: 'less' },
    { key: 'heavy', icon: ICONS.heavy, name: 'Важкі зображення', kind: 'bad', good: 'less' },
    { key: 'file', icon: ICONS.file, name: 'Недоступні файли', kind: 'bad', good: 'less' },
    { key: 'video', icon: ICONS.video, name: 'Недоступні відео', kind: 'bad', good: 'less' },
    { key: 'link', icon: ICONS.brokenLink, name: 'Биті посилання', kind: 'bad', good: 'less' },
    { key: 'oldDomain', icon: ICONS.oldDomain, name: 'Посилання на старий домен', kind: 'host', good: 'less' },
    { key: 'videos', icon: ICONS.videos, name: 'Відео', kind: 'info' },
    { key: 'hosts', icon: ICONS.imageHosts, name: 'Зображення на сторонніх хостингах', kind: 'host', good: 'less' },
    { key: 'fileHosts', icon: ICONS.hosts, name: 'Файли на сторонніх хостингах', kind: 'host', good: 'less' },
    { key: 'siteHosts', icon: ICONS.sites, name: 'Посилання на інші сайти', kind: 'host' },
  ] },
  { title: 'Звірка з сайтом', items: [
    { key: 'mismatch', icon: ICONS.mismatch, name: 'Розбіжності звірки', kind: 'chk', good: 'less', sign: true },
    { key: 'crumbOther', icon: ICONS.crumbs, name: 'Не збігається з крихтами', kind: 'chk', good: 'less' },
    { key: 'crumbUnknown', icon: ICONS.crumbs, name: 'Крихти без категорії', kind: 'chk', good: 'less' },
    { key: 'orphans', icon: ICONS.orphans, name: 'Товари поза категоріями', kind: 'chk', good: 'less' },
  ] },
];

// Стан збірки: { date, items: { ключ: { n, ids? } } }. ids це короткі відбитки адрес чи id
// товарів: з них видно, скільки записів зникло й скільки з'явилось, навіть коли число те саме.
function collectState(dir) {
  const items = {};
  const put = (key, ids) => { const u = [...new Set(ids)]; items[key] = { n: u.length, ids: u.map(hash).sort() }; };
  const files = fs.readdirSync(dir).filter(f => /^\d+_catalog\.json$/.test(f));
  let mismatch = 0, newest = '';
  const crumb = { other: [], unknown: [] }, orphans = [];
  files.forEach(f => {
    const c = readJson(path.join(dir, f));
    if (c.reconciliation && Number.isFinite(c.reconciliation.diff)) mismatch += c.reconciliation.diff;
    if (String(c.scrapedAt || '') > newest) newest = c.scrapedAt;
    const parents = new Set();
    (function walk(n) { if ((n.children || []).length) parents.add(String(n.categoryId)); (n.children || []).forEach(walk); })(c.tree);
    c.products.forEach(p => {
      if (crumb[p.crumbVerdict]) crumb[p.crumbVerdict].push(p.productId);
      if (parents.has(String(p.categoryId))) orphans.push(p.productId);
    });
  });
  if (!files.length) throw new Error(`у ${dir} немає каталогів`);
  items.mismatch = { n: mismatch };
  put('crumbOther', crumb.other);
  put('crumbUnknown', crumb.unknown);
  put('orphans', orphans);

  let rep = null;
  try { rep = readJson(path.join(dir, 'media-report.json')); } catch (e) { /* перевірки медіа ще не було */ }
  if (rep) {
    const flat = groups => (groups || []).flatMap(g => g[1].map(f => f[0]));
    ['image', 'file', 'video', 'link'].forEach(k => put(k, rep.broken[k].map(f => f[0])));
    put('heavy', rep.heavy.map(f => f[0]));
    put('oldDomain', [...rep.oldDomain.listing, ...rep.oldDomain.desc].map(f => f[0]));
    put('hosts', flat(rep.hosts));
    put('fileHosts', flat(rep.fileHosts));
    put('siteHosts', flat(rep.siteHosts));
    put('videos', flat(rep.videos));
  }
  return { date: newest, items };
}

const valueHtml = (it, x) => {
  if (!x) return '<span class="none">немає даних</span>';
  if (!x.n) return '<span class="none">немає</span>';
  return `<span class="v-${it.kind}">${it.sign ? signed(x.n) : x.n}</span>`;
};

function rowHtml(it, was, now) {
  let diff = '', gone = '', came = '';
  if (was && now) {
    const d = now.n - was.n;
    const cls = !d || !it.good ? 'none' : Math.abs(now.n) < Math.abs(was.n) ? 'better' : 'worse';
    diff = d ? `<span class="${cls}">${signed(d)}</span>` : '<span class="none">без змін</span>';
    if (was.ids && now.ids) {
      const a = new Set(was.ids), b = new Set(now.ids);
      const g = was.ids.filter(x => !b.has(x)).length, c = now.ids.filter(x => !a.has(x)).length;
      gone = g || ''; came = c || '';
    }
  }
  return `<tr><td class="nm"><span class="ic">${it.icon}</span>${esc(it.name)}</td><td>${valueHtml(it, was)}</td><td>${valueHtml(it, now)}</td>` +
    `<td>${diff}</td><td class="sm">${gone}</td><td class="sm">${came}</td></tr>`;
}

function pageHtml(was, now) {
  const d0 = fmtDate(new Date(was.date)), d1 = fmtDate(new Date(now.date));
  return `<!DOCTYPE html>
<html lang="uk">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Було й стало: ${d0} і ${d1}</title>
${narrowGameScript()}
${faviconLinks()}
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet">
<link rel="stylesheet" href="map-common.css${assetVer(path.join(DIR, 'map-common.css'))}">
<style>
  html, body { height: auto; overflow: visible; }
  :root { --vn-bad: #b91c1c; --vn-chk: #c2410c; --vn-host: #a21caf; }
  @media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { --vn-bad: #f87171; --vn-chk: #fb923c; --vn-host: #e879f9; } }
  :root[data-theme="dark"] { --vn-bad: #f87171; --vn-chk: #fb923c; --vn-host: #e879f9; }
  .ch-wrap { max-width: 1020px; margin: 0 auto; padding: 24px 20px 48px; }
  .ch-wrap h1 { font-size: 1.05rem; margin-bottom: 6px; }
  .ch-wrap p { font-size: 0.8rem; line-height: 1.55; color: var(--text-muted); max-width: 860px; }
  .ch { width: 100%; margin-top: 14px; border-collapse: collapse; table-layout: fixed; font-size: 0.86rem; background: var(--bg-white); border: 1px solid var(--border-color); }
  .ch th, .ch td { padding: 7px 10px; text-align: center; border-bottom: 1px solid var(--border-color); }
  .ch thead th { font-size: 0.78rem; font-weight: 600; color: var(--text-muted); vertical-align: bottom; }
  .ch thead .date { display: block; font-size: 0.95rem; color: var(--text-main); }
  .ch th:first-child, .ch td.nm { text-align: left; }
  .ch .grp th { padding-top: 16px; font: 700 0.7rem var(--font-sans); letter-spacing: 0.06em; text-transform: uppercase; color: var(--text-subtle); text-align: left; }
  .ch .ic { display: inline-block; width: 26px; }
  .ch td span[class^="v-"], .ch .better, .ch .worse { font-weight: 600; }
  .v-bad { color: var(--vn-bad); } .v-chk { color: var(--vn-chk); } .v-host { color: var(--vn-host); }
  .ch .none, .ch .sm { color: var(--text-subtle); }
  #closed-overlay { align-items: center; }
  .closed-panel { max-width: 380px; }
  .closed-panel .help-panel-head { border-bottom: 0; padding: 22px 24px; }
  .closed-panel h3 { font-size: 1.15rem; }
  #btn-game svg { color: var(--status-yes); }
  .ch .better { color: var(--status-yes); } .ch .worse { color: var(--status-no); }
</style>
</head>
<body>
  <header class="app-header">
    <div class="header-left"><span class="catalog-title">cncprom.ua</span></div>
    <div class="header-center"></div>
    <div class="header-right">
      <button type="button" id="btn-game" class="btn-theme-toggle">${ICONS.game} Гра</button>
${helpButtonHtml('map')}
      <button id="btn-theme-toggle" class="btn-theme-toggle"><span class="theme-icon">🌙</span> <span class="theme-text">Темна</span></button>
      <button type="button" id="btn-map-closed" class="btn-theme-toggle" aria-haspopup="dialog">${ICONS.map} Мапа сайту</button>
    </div>
  </header>
${narrowGuardHtml()}
  <main class="ch-wrap">
    <h1>${ICONS.compare} Було й стало: ${d0} і ${d1}</h1>
    <p>Числа з меню мапи сайту: ліворуч за ${d0}, праворуч останні. Обидва дні пораховано за однаковими правилами.</p>
    <table class="ch">
      <colgroup><col><col style="width:125px"><col style="width:125px"><col style="width:120px"><col style="width:105px"><col style="width:105px"></colgroup>
      <thead><tr><th></th><th>Було<span class="date">${d0}</span></th><th>Стало<span class="date">${d1}</span></th><th>Різниця</th><th>Зникло зі списку</th><th>З'явилось у списку</th></tr></thead>
${GROUPS.map(g => `      <tbody><tr class="grp"><th colspan="6">${g.title}</th></tr>
${g.items.map(it => '        ' + rowHtml(it, was.items[it.key], now.items[it.key])).join('\n')}</tbody>`).join('\n')}
    </table>
    <p style="margin-top:14px">Запис зникає зі списку, коли магазин його виправив або прибрав разом з описом чи товаром, або коли картинка чи сторінка знову відкрилась.</p>
  </main>
  <!-- «Мапа сайту» веде не на lastmap.html, а до повідомлення (користувач 24.12.2026) → HISTORY.md п. 79 -->
  <div class="help-overlay" id="closed-overlay" role="dialog" aria-modal="true" aria-labelledby="closed-title">
    <div class="help-panel closed-panel">
      <div class="help-panel-head">
        <h3 id="closed-title">Проєкт закрито</h3>
        <button class="btn-help-close" id="btn-closed-close" data-tip="Закрити (Esc)">✕</button>
      </div>
    </div>
  </div>
<script src="map-common.js${assetVer(path.join(DIR, 'map-common.js'))}"></script>
<script>initThemeToggle(); initHelpWindow(); initNarrowGuard(); setupTooltips();
setupModalOverlay('closed-overlay', 'btn-map-closed', 'btn-closed-close');
// Через 1,3 с після «Проєкт закрито» відкривається гра (користувач 29.12.2026 → HISTORY.md п. 81).
// Закрите за цей час повідомлення гру скасовує.
(function () {
  var overlay = document.getElementById('closed-overlay'), timer;
  document.getElementById('btn-map-closed').addEventListener('click', function () {
    clearTimeout(timer);
    timer = setTimeout(function () {
      if (!overlay.classList.contains('open')) return;
      overlay.classList.remove('open'); // щоб «Назад» із гри не повертало до відкритого вікна
      location.href = 'game.html';
    }, 1300);
  });
  document.getElementById('btn-game').addEventListener('click', function () { location.href = 'game.html'; });
})();</script>
</body>
</html>
`;
}

const at = process.argv.indexOf('--baseline');
if (at > 0) {
  const st = collectState(path.resolve(process.argv[at + 1]));
  fs.writeFileSync(BASELINE, JSON.stringify(st) + '\n', 'utf-8');
  console.log(`Початкові числа за ${fmtDate(new Date(st.date))} записано: ${path.basename(BASELINE)}`);
} else {
  fs.writeFileSync(path.join(DIR, 'change.html'), pageHtml(readJson(BASELINE), collectState(DIR)), 'utf-8');
  console.log('Збережено change.html');
}
