#!/usr/bin/env node
/**
 * verify-switch.mjs — the company switcher and the persistent unlock.
 *
 * Both dashboards live on https://breadtos.github.io, so they share an origin
 * and therefore a localStorage. Each stores its own key under its own name
 * (bt_dash_key / pista_dash_key), which is what lets you hop between them
 * without re-entering anything after the first unlock.
 *
 *   PISTA_DASH_KEY  required
 *   BT_DASH_KEY     optional — without it the Bread Toast legs are skipped
 *                   and the script says so rather than passing quietly
 *
 *   node verify-switch.mjs
 */
let chromium;
try { ({ chromium } = await import('playwright-core')); }
catch { console.error('verify-switch: npm install'); process.exit(2); }
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const PS_URL = 'https://breadtos.github.io/pistachio-dashboard/';
const BT_URL = 'https://breadtos.github.io/breadtoast-dashboard/';
const PS_KEY = process.env.PISTA_DASH_KEY;
const BT_KEY = process.env.BT_DASH_KEY || null;
if (!PS_KEY) { console.error('verify-switch: PISTA_DASH_KEY is not set'); process.exit(2); }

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

const problems = [];
const ok = [];
const check = (cond, label) => (cond ? ok : problems).push(label);

const exe = findChromium();
if (!exe) { console.error('verify-switch: no Chromium found'); process.exit(2); }
const browser = await chromium.launch({ executablePath: exe, args: ['--no-sandbox'] });
// ONE context for the whole run: that shared localStorage is the thing under test
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
const page = await ctx.newPage();
page.on('pageerror', e => problems.push('uncaught: ' + e.message.slice(0, 120)));

const gateShowing = async () => !!(await page.$('#gatePass'));

async function unlock(key, where) {
  await page.waitForSelector('#gatePass', { timeout: 30000 });
  const rb = await page.$('#gateRemember');
  check(!!rb, where + ': the Remember checkbox is on the gate');
  if (rb) check(await rb.isChecked(), where + ': Remember defaults to on');
  await page.fill('#gatePass', key);
  await page.click('.gate-btn');
  await page.waitForSelector('#gate', { state: 'detached', timeout: 45000 });
}

async function openSwitcher(where) {
  await page.click('#brandBtn');
  await page.waitForSelector('#cs.on', { timeout: 10000 });
  const txt = (await page.textContent('#cs')) || '';
  check(/Switch company/.test(txt), where + ': the sheet is titled "Switch company"');
  check(/Bread Toast/.test(txt), where + ': Bread Toast is listed');
  check(/Pistachio Sweets/.test(txt), where + ': Pistachio Sweets is listed');
  check(/You are here/.test(txt), where + ': the current dashboard is marked');
  const imgs = await page.$$eval('#cs img', els => els.map(e => e.getAttribute('src')));
  check(imgs.length === 2, where + ': both logos are shown (' + imgs.join(', ') + ')');
  const href = await page.$eval('#cs a.cs-i', a => a.getAttribute('href')).catch(() => '');
  check(/#tab=/.test(href), where + ': the link carries the current view (' + href.split('#')[1] + ')');
  // "dash" appears in "breadtoast-dashboard", so test for the real secrets
  const leak = [PS_KEY, BT_KEY].filter(Boolean).some(k => href.includes(k));
  check(!leak && !/[?&#](key|dash_key|token)=/i.test(href), where + ': the link carries NO key');
  return href;
}

/* ---------------- Pistachio: first unlock ---------------- */
await page.goto(PS_URL + '#tab=drivers&day=2026-12-12', { waitUntil: 'domcontentloaded' });
check(await gateShowing(), 'PS: gate shown on a first visit');
await unlock(PS_KEY, 'PS');
await page.waitForTimeout(2500);
const tabAfterHash = await page.$eval('.nav button.on', b => b.dataset.tab).catch(() => '?');
check(tabAfterHash === 'drivers', 'PS: opened on the tab named in the hash (got ' + tabAfterHash + ')');

const toBT = await openSwitcher('PS');
await page.click('#ov');
await page.waitForTimeout(300);
check(!(await page.$('#cs.on')), 'PS: tapping the backdrop closes the switcher');

/* ---------------- hop to Bread Toast ---------------- */
if (!BT_KEY) {
  console.log('  NOTE: BT_DASH_KEY is not set — the Bread Toast legs are SKIPPED.');
  console.log('        Set it to test the full BT -> Pistachio -> BT round trip:');
  console.log("        [Environment]::SetEnvironmentVariable('BT_DASH_KEY','<key>','User')");
  await page.goto(toBT, { waitUntil: 'domcontentloaded' });
  check(await gateShowing(), 'BT: reachable, gate shown (cannot unlock without BT_DASH_KEY)');
} else {
  await page.goto(toBT, { waitUntil: 'domcontentloaded' });
  check(await gateShowing(), 'BT: gate shown on a first visit');
  await unlock(BT_KEY, 'BT');
  await page.waitForTimeout(2500);
  const btTab = await page.$eval('.nav button.on', b => b.dataset.tab).catch(() => '?');
  check(btTab === 'drivers', 'BT: arrived on the same tab (got ' + btTab + ')');

  const backToPS = await openSwitcher('BT');
  await page.goto(backToPS, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  check(!(await gateShowing()), 'PS: NO re-prompt on return — the stored key was reused');

  const toBT2 = await openSwitcher('PS');
  await page.goto(toBT2, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  check(!(await gateShowing()), 'BT: NO re-prompt on return — the stored key was reused');
}

/* ---------------- the stored key is dropped when rejected ---------------- */
await page.goto(PS_URL, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2000);
check(!(await gateShowing()), 'PS: still unlocked after a plain reload');
const names = await page.evaluate(() => Object.keys(localStorage));
check(names.includes('pista_dash_key'), 'PS: key stored under pista_dash_key (' + names.join(', ') + ')');
await page.evaluate(() => localStorage.setItem('pista_dash_key', 'definitely-not-the-key'));
await page.goto(PS_URL, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('#gatePass', { timeout: 30000 }).catch(() => {});
// the gate markup is present from the start; the rejection only lands once the
// Worker has answered 401, so wait for the stored value to actually go
await page.waitForFunction(() => localStorage.getItem('pista_dash_key') === null,
  { timeout: 20000 }).catch(() => {});
check(await gateShowing(), 'PS: a rejected key re-prompts');
const leftover = await page.evaluate(() => localStorage.getItem('pista_dash_key'));
check(leftover === null, 'PS: the rejected key was cleared from storage');
await unlock(PS_KEY, 'PS');            // leave the browser profile usable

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
