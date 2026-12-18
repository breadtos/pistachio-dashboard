#!/usr/bin/env node
/**
 * verify-page.mjs — load the dashboard in a real headless Chromium, unlock it,
 * open every tab on several dates, and fail on any console error or "Could not
 * load" banner. Run it before every push.
 *
 *   node verify-page.mjs                    # the published page
 *   node verify-page.mjs --local            # file:// this folder's index.html
 *   node verify-page.mjs --url https://...  # somewhere else
 *
 * Needs PISTA_DASH_KEY in the environment (User scope on the owner's PC):
 *   $env:PISTA_DASH_KEY=[Environment]::GetEnvironmentVariable('PISTA_DASH_KEY','User')
 *
 * It drives playwright-core against whatever Chromium is already on the machine,
 * so there is no browser download. Point PLAYWRIGHT_CHROMIUM at an executable to
 * override the search.
 *
 * Why it exists: a port once shipped `escd.driver` — valid syntax, so
 * `node --check` was happy, and the data layer was fine because the bug was in
 * the HTML builder. It only threw on a day a driver had sales. Nothing short of
 * rendering every tab on a day with data would have caught it.
 */
let chromium;
try {
  ({ chromium } = await import('playwright-core'));
} catch {
  console.error('verify-page: playwright-core is not installed.');
  console.error('  npm install --no-save playwright-core');
  console.error('  (it drives a Chromium already on the machine; nothing is downloaded)');
  process.exit(2);
}
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const args = process.argv.slice(2);
const argUrl = (() => { const i = args.indexOf('--url'); return i >= 0 ? args[i + 1] : null; })();
const URL_UNDER_TEST = argUrl
  || (args.includes('--local')
      ? 'file:///' + join(HERE, 'index.html').replace(/\\/g, '/')
      : 'https://breadtos.github.io/pistachio-dashboard/');

const KEY = process.env.PISTA_DASH_KEY;
if (!KEY) {
  console.error('verify-page: PISTA_DASH_KEY is not set — cannot unlock the dashboard.');
  process.exit(2);
}

/* ---------- find a Chromium without downloading one ---------- */
function findChromium() {
  if (process.env.PLAYWRIGHT_CHROMIUM && existsSync(process.env.PLAYWRIGHT_CHROMIUM))
    return process.env.PLAYWRIGHT_CHROMIUM;
  const cache = process.env.LOCALAPPDATA
    ? join(process.env.LOCALAPPDATA, 'ms-playwright')
    : join(process.env.HOME || '', '.cache', 'ms-playwright');
  if (existsSync(cache)) {
    for (const d of readdirSync(cache).filter(x => x.startsWith('chromium')).sort().reverse()) {
      for (const rel of ['chrome-win64/chrome.exe',
                         'chrome-headless-shell-win64/chrome-headless-shell.exe',
                         'chrome-linux/chrome', 'chrome-mac/Chromium.app/Contents/MacOS/Chromium']) {
        const p = join(cache, d, rel);
        if (existsSync(p)) return p;
      }
    }
  }
  for (const p of ['C:/Program Files/Google/Chrome/Application/chrome.exe',
                   'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
                   '/usr/bin/google-chrome', '/usr/bin/chromium']) {
    if (existsSync(p)) return p;
  }
  return null;
}

const TABS = ['today', 'month', 'money', 'drivers', 'customers'];
/* Dates chosen deliberately: today, a day a driver traded (12 Dec 2026, the day
   the escd bug surfaced), and a day before the driver existed (18 Nov 2026). */
const DATES = [
  { label: 'today', set: null },
  { label: '12 Dec 2026', set: { y: 2026, m: 12, d: 12 } },
  { label: '18 Nov 2026', set: { y: 2026, m: 11, d: 18 } },
];

/* ---------- static pass, before a browser is even started ----------
   Rendering only exercises the code paths a given day happens to take; a
   symbol scan covers the rest. The escd.driver bug was perfectly valid
   syntax, so node --check saw nothing wrong with it. eslint is optional -
   if it is missing the run says so rather than pretending it passed. */
async function staticScan() {
  const localPage = join(HERE, "index.html");
  if (!existsSync(localPage)) return;
  const html = readFileSync(localPage, "utf8");
  const blocks = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)];

  for (const m of blocks) {
    if (!m[1].trim()) continue;
    try { new Function(m[1]); }
    catch (e) { console.log("  static  : SYNTAX ERROR - " + e.message); process.exit(1); }
  }

  let ESLint;
  try { ({ ESLint } = await import("eslint")); }
  catch {
    console.log("  static  : syntax OK; eslint absent, symbol scan SKIPPED");
    console.log("            (npm install --no-save eslint enables it)");
    return;
  }
  const linter = new ESLint({
    useEslintrc: false,
    overrideConfig: {
      env: { browser: true, es2022: true },
      parserOptions: { ecmaVersion: 2022, sourceType: "script" },
      rules: { "no-undef": "error", "no-dupe-keys": "error", "no-dupe-args": "error",
               "no-redeclare": "error", "no-const-assign": "error",
               "no-unreachable": "error", "use-isnan": "error", "valid-typeof": "error" },
    },
  });
  const found = [];
  for (const m of blocks) {
    if (!m[1].trim()) continue;
    const offset = html.slice(0, m.index).split("\n").length;
    for (const r of await linter.lintText(m[1], { filePath: "page.js" }))
      for (const msg of r.messages)
        found.push("line " + (msg.line + offset) + "  " + msg.ruleId + ": " + msg.message);
  }
  if (found.length) {
    console.log("  static  : FAILED");
    found.forEach(f => console.log("    - " + f));
    process.exit(1);
  }
  console.log("  static  : syntax OK, no undefined identifiers");
}
await staticScan();

const problems = [];
const note = (where, what) => { problems.push(where + ' :: ' + what); };

const browser = await (async () => {
  const exe = findChromium();
  if (!exe) {
    console.error('verify-page: no Chromium found. Set PLAYWRIGHT_CHROMIUM to an executable.');
    process.exit(2);
  }
  console.log('  chromium: ' + exe);
  return chromium.launch({ executablePath: exe, args: ['--no-sandbox'] });
})();

const ctx = await browser.newContext({
  viewport: { width: 390, height: 844 },      // iPhone 14 Pro, the target
  deviceScaleFactor: 3,
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 ' +
             '(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
});
const page = await ctx.newPage();

/* When the page under test is NOT served from the allowed origin (--local, or a
   preview URL), the Worker's origin gate would refuse every call. That gate is
   exactly what we want in production, so instead of weakening it we hand the
   browser the right Origin for this run only. The key still has to be correct,
   and every other gate still applies. */
const ALLOWED_ORIGIN = 'https://breadtos.github.io';
if (!URL_UNDER_TEST.startsWith(ALLOWED_ORIGIN)) {
  // a glob does not match this host; a regex on the CONTEXT does
  await ctx.route(/pistachio-proxy/, async route => {
    const req = route.request();
    // send the Origin the Worker expects...
    const resp = await route.fetch({ headers: { ...req.headers(), origin: ALLOWED_ORIGIN } });
    // ...and relax the CORS answer so this page's own origin accepts it. Only the
    // test client sees this; the deployed Worker is untouched.
    const headers = { ...resp.headers(), 'access-control-allow-origin': '*' };
    // the body handed back is already decoded, so these two must not ride along
    delete headers['access-control-allow-credentials'];
    delete headers['content-encoding'];
    delete headers['content-length'];
    await route.fulfill({ response: resp, headers });
  });
  console.log('  note    : supplying Origin ' + ALLOWED_ORIGIN + ' (page is not served from it)');
}

let current = 'boot';
page.on('console', m => {
  if (m.type() === 'error') note(current, 'console error: ' + m.text().slice(0, 200));
});
page.on('pageerror', e => note(current, 'uncaught: ' + String(e.message).slice(0, 200)));
page.on('requestfailed', r => {
  const u = r.url();
  if (/odoo|workers\.dev|pistachio/.test(u)) note(current, 'request failed: ' + u.slice(0, 110));
});

console.log('  url     : ' + URL_UNDER_TEST);
await page.goto(URL_UNDER_TEST, { waitUntil: 'domcontentloaded', timeout: 60000 });

/* ---------- unlock ---------- */
current = 'gate';
await page.waitForSelector('#gatePass', { timeout: 30000 });
await page.fill('#gatePass', KEY);
await page.click('.gate-btn');
try {
  await page.waitForSelector('#gate', { state: 'detached', timeout: 45000 });
} catch {
  const err = await page.textContent('#gateErr').catch(() => '');
  console.error('  gate did not open' + (err ? ' — ' + err.trim() : ''));
  await browser.close();
  process.exit(1);
}
console.log('  gate    : unlocked');

const settle = async () => {
  await page.waitForFunction(
    // STATE is declared with const, so it is a global binding, not window.STATE
    () => { try { return STATE.loading === false; } catch { return true; } },
    { timeout: 45000 }).catch(() => {});
  await page.waitForTimeout(900);
};

async function checkTab(tab, dateLabel) {
  current = tab + ' @ ' + dateLabel;
  await page.click(`.nav button[data-tab="${tab}"]`);
  await settle();

  const body = (await page.textContent('#body').catch(() => '')) || '';
  if (/Could not load/i.test(body)) note(current, 'shows "Could not load"');
  if (/is not defined|undefined is not|Cannot read/i.test(body)) note(current, 'error text in body: ' +
    body.replace(/\s+/g, ' ').slice(0, 160));
  if (!body.trim()) note(current, 'body rendered empty');

  if (tab === 'drivers') {
    const rows = await page.$$eval('#body .li:not(.lih)', els => els.length).catch(() => 0);
    const txt = body.replace(/\s+/g, ' ');
    if (/No driver activity/i.test(txt)) note(current, 'the "No driver activity" placeholder is back');
    if (!/Unassigned/.test(txt)) note(current, 'the Unassigned row is missing');
    if (rows < 2) note(current, 'expected every driver plus Unassigned, saw ' + rows + ' row(s)');
  }
  return body.length;
}

let failed = false;
for (const d of DATES) {
  if (d.set) {
    await page.evaluate(({ y, m, dd }) => {
      STATE.range = null;
      STATE.day = bhMidnightUtcMs(y, m, dd);
      STATE.mon = { y, m };
    }, { y: d.set.y, m: d.set.m, dd: d.set.d });
  }
  const line = [];
  for (const tab of TABS) line.push(tab + ':' + (await checkTab(tab, d.label)));
  console.log('  ' + d.label.padEnd(12) + line.join('  '));
}

await ctx.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});
await browser.close();

console.log('');
if (problems.length) {
  console.log('  FAILED — ' + problems.length + ' problem(s):');
  problems.forEach(p => console.log('    • ' + p));
  failed = true;
} else {
  console.log('  PASS — ' + (TABS.length * DATES.length) + ' tab/date combinations, ' +
              'no console errors, no "Could not load", drivers always listed.');
}
process.exit(failed ? 1 : 0);
