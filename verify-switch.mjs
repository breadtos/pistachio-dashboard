#!/usr/bin/env node
/**
 * verify-switch.mjs — the company switcher and the shared unlock.
 *
 * One password now opens both dashboards, and both pages live on
 * https://breadtos.github.io, so they share an origin and a localStorage and
 * keep the key under one name: dash_key. Unlocking either therefore unlocks
 * the other, and the round trip should never prompt twice.
 *
 *   PISTA_DASH_KEY   required (same value as BT_DASH_KEY)
 *   node verify-switch.mjs
 */
let chromium;
try { ({ chromium } = await import('playwright-core')); }
catch { console.error('verify-switch: npm install'); process.exit(2); }
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const PS_URL = 'https://breadtos.github.io/pistachio-dashboard/';
const BT_URL = 'https://breadtos.github.io/breadtoast-dashboard/';
const KEY = process.env.PISTA_DASH_KEY;
if (!KEY) { console.error('verify-switch: PISTA_DASH_KEY is not set'); process.exit(2); }

function findChromium() {
  if (process.env.PLAYWRIGHT_CHROMIUM && existsSync(process.env.PLAYWRIGHT_CHROMIUM))
    return process.env.PLAYWRIGHT_CHROMIUM;
  const cache = process.env.LOCALAPPDATA
    ? join(process.env.LOCALAPPDATA, 'ms-playwright')
    : join(process.env.HOME || '', '.cache', 'ms-playwright');
  if (existsSync(cache)) {
    for (const d of readdirSync(cache).filter(x => x.startsWith('chromium')).sort().reverse())
      for (const rel of ['chrome-win64/chrome.exe',
                         'chrome-headless-shell-win64/chrome-headless-shell.exe',
                         'chrome-linux/chrome'])
        if (existsSync(join(cache, d, rel))) return join(cache, d, rel);
  }
  for (const p of ['C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome'])
    if (existsSync(p)) return p;
  return null;
}

const problems = [], ok = [];
const check = (cond, label) => (cond ? ok : problems).push(label);

const exe = findChromium();
if (!exe) { console.error('verify-switch: no Chromium found'); process.exit(2); }
const browser = await chromium.launch({ executablePath: exe, args: ['--no-sandbox'] });
// ONE context for the whole run: the shared localStorage is the thing under test
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
const page = await ctx.newPage();
page.on('pageerror', e => problems.push('uncaught: ' + e.message.slice(0, 120)));

const gateShowing = async () => !!(await page.$('#gatePass'));
/** The gate markup is in the DOM from the start; a remembered key removes it a
 *  moment later. So "no prompt" means: wait for it to go, and it does. */
async function settled() {
  await page.waitForSelector('#gate', { state: 'detached', timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(600);
}

async function unlock(where) {
  await page.waitForSelector('#gatePass', { timeout: 30000 });
  const rb = await page.$('#gateRemember');
  check(!!rb, where + ': the Remember checkbox is on the gate');
  if (rb) check(await rb.isChecked(), where + ': Remember defaults to on');
  await page.fill('#gatePass', KEY);
  await page.click('.gate-btn');
  await page.waitForSelector('#gate', { state: 'detached', timeout: 45000 });
}

async function openSwitcher(where) {
  await page.click('#brandBtn');
  await page.waitForSelector('#cs.on', { timeout: 10000 });
  const txt = (await page.textContent('#cs')) || '';
  check(/Switch company/.test(txt), where + ': sheet titled "Switch company"');
  check(/Bread Toast/.test(txt) && /Pistachio Sweets/.test(txt), where + ': both dashboards listed');
  check(/You are here/.test(txt), where + ': the current dashboard is marked');
  const imgs = await page.$$eval('#cs img', els => els.map(e => e.getAttribute('src')));
  check(imgs.length === 2, where + ': both logos shown (' + imgs.join(', ') + ')');
  const href = await page.$eval('#cs a.cs-i', a => a.getAttribute('href')).catch(() => '');
  check(/#tab=/.test(href), where + ': link carries the view (' + href.split('#')[1] + ')');
  check(!href.includes(KEY) && !/[?&#](key|dash_key|token)=/i.test(href),
        where + ': link carries NO key');
  return href;
}

/* ---------- 1. first unlock, on Pistachio ---------- */
await page.goto(PS_URL + '#tab=drivers&day=2026-12-12', { waitUntil: 'domcontentloaded' });
check(await gateShowing(), 'PS: gate shown on a first visit');
await unlock('PS');
await page.waitForTimeout(2500);
const t1 = await page.$eval('.nav button.on', b => b.dataset.tab).catch(() => '?');
check(t1 === 'drivers', 'PS: opened on the tab from the hash (got ' + t1 + ')');
const stored = await page.evaluate(() => Object.keys(localStorage));
check(stored.includes('dash_key'), 'PS: stored under the shared name dash_key (' + stored.join(', ') + ')');
check(!stored.includes('pista_dash_key') && !stored.includes('bt_dash_key'),
      'PS: no per-dashboard key names left');

/* ---------- 2. Pistachio -> Bread Toast, no second prompt ---------- */
const toBT = await openSwitcher('PS');
await page.goto(toBT, { waitUntil: 'domcontentloaded' });
await settled();
check(!(await gateShowing()), 'BT: NO prompt — the shared key unlocked it');
const t2 = await page.$eval('.nav button.on', b => b.dataset.tab).catch(() => '?');
check(t2 === 'drivers', 'BT: arrived on the same tab (got ' + t2 + ')');

/* ---------- 3. back to Pistachio, still no prompt ---------- */
const backToPS = await openSwitcher('BT');
await page.goto(backToPS, { waitUntil: 'domcontentloaded' });
await settled();
check(!(await gateShowing()), 'PS: NO prompt on the return leg');

/* ---------- 4. and round again, to prove it is not a one-off ---------- */
const toBT2 = await openSwitcher('PS');
await page.goto(toBT2, { waitUntil: 'domcontentloaded' });
await settled();
check(!(await gateShowing()), 'BT: NO prompt on the second hop — round trip complete');

/* ---------- 5. migration from the old per-dashboard names ---------- */
await page.evaluate(() => {
  localStorage.clear();
  localStorage.setItem('bt_dash_key', 'MIGRATE_ME');
});
await page.goto(PS_URL, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(1500);
const after = await page.evaluate(() => ({
  shared: localStorage.getItem('dash_key'),
  old: localStorage.getItem('bt_dash_key'),
}));
check(after.old === null, 'migration: the old bt_dash_key name is removed');
// it was a bogus value, so it is then rejected and cleared - both are correct
check(after.shared === 'MIGRATE_ME' || after.shared === null,
      'migration: the value moved to dash_key (then rejected, as it was bogus)');

/* ---------- 6. a rejected key clears and re-prompts ---------- */
await page.evaluate(() => localStorage.setItem('dash_key', 'definitely-not-the-key'));
await page.goto(PS_URL, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => localStorage.getItem('dash_key') === null,
  { timeout: 20000 }).catch(() => {});
check(await gateShowing(), 'PS: a rejected key re-prompts');
check((await page.evaluate(() => localStorage.getItem('dash_key'))) === null,
      'PS: the rejected key was cleared from storage');
await unlock('PS');   // leave the profile usable

await ctx.close();
await browser.close();

console.log('');
ok.forEach(o => console.log('  PASS  ' + o));
if (problems.length) {
  console.log('');
  problems.forEach(p => console.log('  FAIL  ' + p));
  console.log('\n  ' + ok.length + ' passed, ' + problems.length + ' failed');
  process.exit(1);
}
console.log('\n  ' + ok.length + ' passed, 0 failed');
