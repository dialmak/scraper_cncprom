// build-change.js: change.html: числа меню map.html на початку й тепер (HISTORY.md п. 77).
//
//   node build-change.js                    сторінка з output/site і change-baseline.json
//   node build-change.js --baseline <тека>  записати change-baseline.json з іншої збірки сайту
//
// «Початок» це 18.10.2026, найдавніша збережена копія сайту після появи меню (тег site-v1.2).
// Її каталоги й media-check.json зібрано нинішнім build-maps.js, тож обидва стовпці
// пораховано за однаковими правилами. Запускається після build-reports.js.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ICONS } = require('./lib/icons');
const { escapeHtmlOuter: esc } = require('./lib/html');
const { assetVer, faviconLinks } = require('./lib/assets');
const { fmtDate } = require('./lib/time');
const { signed } = require('./lib/num');
const { helpButtonHtml } = require('./lib/help');
const { narrowGuardHtml } = require('./lib/notice');

const DIR = path.join(__dirname, 'output', 'site');
const BASELINE = path.join(__dirname, 'change-baseline.json');
const readJson = f => JSON.parse(fs.readFileSync(f, 'utf-8'));
const hash = s => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 10);

// good: куди добре рухатись (less: що менше, то краще; без нього просто факт).
const GROUPS = [
  { title: 'Історія каталогу', items: [
    { key: 'all', icon: ICONS.history, name: 'Усі зміни', kind: 'chg', perNight: true },
    { key: 'content', icon: ICONS.content, name: 'Змінений контент', kind: 'chg', perNight: true },
  ] },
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
  try {
    const last = readJson(path.join(dir, 'reports', 'data', 'index.json')).daily.slice(-1)[0];
    items.all = { n: ['in', 'out', 'added', 'removed', 'moved', 'price', 'content', 'cats'].reduce((n, k) => n + (last.t[k] || 0), 0) };
    items.content = { n: last.t.content || 0 };
  } catch (e) { /* історії ще немає */ }
  return { date: newest, items };
}

const valueHtml = (it, x) => {
  if (!x) return '<span class="none">немає даних</span>';
  if (!x.n) return '<span class="none">немає</span>';
  return `<span class="v-${it.kind}">${it.sign ? signed(x.n) : x.n}</span>`;
};

function rowHtml(it, was, now) {
  let diff = '', gone = '', came = '';
  if (it.perNight) diff = '<span class="none">лише останні</span>';
  else if (was && now) {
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
${faviconLinks()}
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet">
<link rel="stylesheet" href="map-common.css${assetVer(path.join(DIR, 'map-common.css'))}">
<style>
  html, body { height: auto; overflow: visible; }
  :root { --vn-bad: #b91c1c; --vn-chk: #c2410c; --vn-host: #a21caf; --vn-chg: #1d4ed8; }
  @media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { --vn-bad: #f87171; --vn-chk: #fb923c; --vn-host: #e879f9; --vn-chg: #60a5fa; } }
  :root[data-theme="dark"] { --vn-bad: #f87171; --vn-chk: #fb923c; --vn-host: #e879f9; --vn-chg: #60a5fa; }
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
  .v-bad { color: var(--vn-bad); } .v-chk { color: var(--vn-chk); } .v-host { color: var(--vn-host); } .v-chg { color: var(--vn-chg); }
  .ch .none, .ch .sm { color: var(--text-subtle); }
  .ch .better { color: var(--status-yes); } .ch .worse { color: var(--status-no); }
</style>
</head>
<body>
  <header class="app-header">
    <div class="header-left"><span class="catalog-title">cncprom.ua</span></div>
    <div class="header-center"></div>
    <div class="header-right">
${helpButtonHtml('map')}
      <button id="btn-theme-toggle" class="btn-theme-toggle"><span class="theme-icon">🌙</span> <span class="theme-text">Темна</span></button>
      <a href="map.html" class="btn-theme-toggle" data-tip="Мапа всіх категорій сайту">${ICONS.map} Мапа сайту</a>
    </div>
  </header>
${narrowGuardHtml()}
  <main class="ch-wrap">
    <h1>Що змінилось: ${d0} і ${d1}</h1>
    <p>Ліворуч числа з меню мапи сайту на початку, праворуч останні. ${d0} це найдавніша збережена копія після появи меню. Обидва дні пораховано за однаковими правилами, тож «Важкі зображення» і «Посилання на старий домен» теж є, хоча в меню вони з'явились на два дні пізніше.</p>
    <table class="ch">
      <colgroup><col><col style="width:125px"><col style="width:125px"><col style="width:120px"><col style="width:105px"><col style="width:105px"></colgroup>
      <thead><tr><th></th><th>Було<span class="date">${d0}</span></th><th>Стало<span class="date">${d1}</span></th><th>Різниця</th><th>Зникло зі списку</th><th>З'явилось у списку</th></tr></thead>
${GROUPS.map(g => `      <tbody><tr class="grp"><th colspan="6">${g.title}</th></tr>
${g.items.map(it => '        ' + rowHtml(it, was.items[it.key], now.items[it.key])).join('\n')}</tbody>`).join('\n')}
    </table>
    <p style="margin-top:14px">Запис зникає зі списку, коли магазин його виправив або прибрав разом з описом чи товаром, або коли картинка чи сторінка знову відкрилась.</p>
  </main>
<script src="map-common.js${assetVer(path.join(DIR, 'map-common.js'))}"></script>
<script>initThemeToggle(); initHelpWindow(); initNarrowGuard(); setupTooltips();</script>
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
