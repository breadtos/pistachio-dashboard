/* Exercises the real fetch handler. Run: node test-worker.mjs
   Nothing here talks to Odoo: global fetch is stubbed and records what the
   Worker *would* have forwarded, which is exactly what the allowlist guards. */
import worker from './index.js';

const ORIGIN = 'https://breadtos.github.io';
const DASH = 'test-dash-key';
const ENV = {
  DASH_KEY: DASH,
  ODOO_URL: 'https://pistachios-swwets-pistachio-sweet.odoo.com',
  ODOO_DB: 'pistachios-swwets-pistachio-sweet-production-35058874',
  ODOO_USER: 'owner@example.com',
  ODOO_PASS: 'TEST_KEY_NOT_REAL',
};

let forwarded = null;
globalThis.fetch = async (url, init) => {
  forwarded = { url, body: init.body };
  return new Response('<methodResponse/>', { status: 200, headers: { 'Content-Type': 'text/xml' } });
};

const S = (v) => `<param><value><string>${v}</string></value></param>`;
const I = (v) => `<param><value><int>${v}</int></value></param>`;

function execKw(model, method, { kwargs = '<struct></struct>', extraArgs = '' } = {}) {
  return `<?xml version="1.0"?><methodCall><methodName>execute_kw</methodName><params>` +
    S('__ODOO_DB__') + I(2) + S('__ODOO_PASS__') + S(model) + S(method) +
    `<param><value><array><data>${extraArgs}</data></array></value></param>` +
    `<param><value>${kwargs}</value></param>` +
    `</params></methodCall>`;
}
function common(method) {
  return `<?xml version="1.0"?><methodCall><methodName>${method}</methodName><params>` +
    S('__ODOO_DB__') + S('__ODOO_USER__') + S('__ODOO_PASS__') +
    `<param><value><struct></struct></value></param></params></methodCall>`;
}
const req = (path, body, { origin = ORIGIN, method = 'POST', noOrigin = false,
                           key = DASH, noKey = false } = {}) => {
  const headers = {};
  if (!noOrigin) headers.Origin = origin;
  if (!noKey) headers['X-Dash-Key'] = key;
  if (method !== 'GET') headers['Content-Type'] = 'text/xml';
  return new Request('https://w.example.com' + path, {
    method,
    headers,
    body: method === 'POST' ? body : undefined,
  });
};

let pass = 0, fail = 0;
async function check(name, path, body, want, extra = {}) {
  forwarded = null;
  const res = await worker.fetch(req(path, body, extra), ENV);
  const ok = res.status === want.status && (!want.test || want.test(forwarded, res));
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}  (status ${res.status}, wanted ${want.status})`);
  if (!ok) { fail++; if (forwarded) console.log('        forwarded: ' + String(forwarded.body).slice(0, 220)); }
  else pass++;
}

console.log('--- origin and transport gates ---');
await check('OPTIONS preflight, right origin', '/xmlrpc/2/object', null,
  { status: 204 }, { method: 'OPTIONS' });
await check('OPTIONS preflight, wrong origin', '/xmlrpc/2/object', null,
  { status: 403 }, { method: 'OPTIONS', origin: 'https://evil.example' });
await check('POST from another site', '/xmlrpc/2/object', execKw('pos.order', 'search_read'),
  { status: 403 }, { origin: 'https://evil.example' });
await check('POST with no Origin at all', '/xmlrpc/2/object', execKw('pos.order', 'search_read'),
  { status: 403 }, { noOrigin: true });
await check('GET', '/xmlrpc/2/object', null, { status: 405 }, { method: 'GET' });
await check('unknown path', '/xmlrpc/2/db', execKw('pos.order', 'search_read'), { status: 403 });

console.log('\n--- common endpoint ---');
await check('authenticate', '/xmlrpc/2/common', common('authenticate'), { status: 200 });
await check('version', '/xmlrpc/2/common', common('version'), { status: 200 });
await check('list_databases blocked', '/xmlrpc/2/common', common('list_databases'), { status: 403 });

console.log('\n--- object endpoint: the allowlist ---');
await check('pos.order search_read', '/xmlrpc/2/object', execKw('pos.order', 'search_read'),
  { status: 200 });
await check('account.move read_group', '/xmlrpc/2/object', execKw('account.move', 'read_group'),
  { status: 200 });
await check('report.pos.order read_group', '/xmlrpc/2/object',
  execKw('report.pos.order', 'read_group'), { status: 200 });
await check('res.users WRITE blocked', '/xmlrpc/2/object', execKw('res.users', 'write'),
  { status: 403 });
await check('account.move create blocked', '/xmlrpc/2/object', execKw('account.move', 'create'),
  { status: 403 });
await check('unlink blocked', '/xmlrpc/2/object', execKw('pos.order', 'unlink'), { status: 403 });
await check('ir.config_parameter blocked', '/xmlrpc/2/object',
  execKw('ir.config_parameter', 'search_read'), { status: 403 });
await check('res.config.settings blocked', '/xmlrpc/2/object',
  execKw('res.config.settings', 'search_read'), { status: 403 });
await check('button_draft blocked', '/xmlrpc/2/object', execKw('account.move', 'button_draft'),
  { status: 403 });

console.log('\n--- the parser cannot be fooled by args ---');
await check('disallowed model smuggled into args', '/xmlrpc/2/object',
  execKw('ir.config_parameter', 'search_read', {
    extraArgs: '<value><string>pos.order</string></value><value><string>search_read</string></value>',
  }), { status: 403 });
await check('allowed model, writer smuggled into args', '/xmlrpc/2/object',
  execKw('pos.order', 'search_read', {
    extraArgs: '<value><string>write</string></value>',
  }), { status: 200 });

console.log('\n--- context forcing ---');
await check('allowed_company_ids injected', '/xmlrpc/2/object',
  execKw('pos.order', 'search_read'), {
    status: 200,
    test: (f) => /allowed_company_ids/.test(f.body) &&
                 /<int>1<\/int>/.test(f.body) && !/<int>5<\/int>/.test(f.body),
  });
await check('caller context is replaced, not merged', '/xmlrpc/2/object',
  execKw('pos.order', 'search_read', {
    kwargs: '<struct><member><name>context</name><value><struct>' +
            '<member><name>allowed_company_ids</name><value><array><data>' +
            '<value><int>9</int></value></data></array></value></member>' +
            '</struct></value></member></struct>',
  }), {
    status: 200,
    test: (f) => !/<int>9<\/int>/.test(f.body) && /allowed_company_ids/.test(f.body),
  });
await check('tz and lang pinned', '/xmlrpc/2/object', execKw('pos.order', 'read_group'), {
  status: 200,
  test: (f) => /Asia\/Bahrain/.test(f.body) && /en_US/.test(f.body),
});
await check('other kwargs survive', '/xmlrpc/2/object',
  execKw('pos.order', 'search_read', {
    kwargs: '<struct><member><name>limit</name><value><int>40000</int></value></member></struct>',
  }), { status: 200, test: (f) => /<name>limit<\/name>/.test(f.body) && /allowed_company_ids/.test(f.body) });

console.log('\n--- credentials ---');
await check('placeholders substituted, key forwarded only upstream', '/xmlrpc/2/object',
  execKw('pos.order', 'search_read'), {
    status: 200,
    test: (f) => !/__ODOO_(DB|USER|PASS)__/.test(f.body) &&
                 f.body.includes(ENV.ODOO_PASS) &&
                 f.url === 'https://pistachios-swwets-pistachio-sweet.odoo.com/xmlrpc/2/object',
  });
const noSecrets = await worker.fetch(req('/xmlrpc/2/object', execKw('pos.order', 'search_read')), {});
console.log(`  ${noSecrets.status === 500 ? 'PASS' : 'FAIL'}  missing secrets -> 500 (status ${noSecrets.status})`);
noSecrets.status === 500 ? pass++ : fail++;

console.log('\n--- malformed input ---');
await check('no methodName', '/xmlrpc/2/object', '<methodCall></methodCall>', { status: 403 });
await check('too few params', '/xmlrpc/2/object',
  '<methodCall><methodName>execute_kw</methodName><params>' + S('db') + '</params></methodCall>',
  { status: 403 });
await check('oversized body', '/xmlrpc/2/object', 'x'.repeat(300 * 1024), { status: 413 });

console.log('\n--- scrap models (drivers + branch scrap) ---');
await check('pos.product.scrap search_read', '/xmlrpc/2/object',
  execKw('pos.product.scrap', 'search_read'), { status: 200 });
await check('pos.product.scrap read_group', '/xmlrpc/2/object',
  execKw('pos.product.scrap', 'read_group'), { status: 200 });
await check('pos.product.scrap.line search_read', '/xmlrpc/2/object',
  execKw('pos.product.scrap.line', 'search_read'), { status: 200 });
await check('pos.product.scrap.line read_group', '/xmlrpc/2/object',
  execKw('pos.product.scrap.line', 'read_group'), { status: 200 });
await check('pos.product.scrap search_count', '/xmlrpc/2/object',
  execKw('pos.product.scrap', 'search_count'), { status: 200 });
await check('scrap WRITE blocked', '/xmlrpc/2/object',
  execKw('pos.product.scrap', 'write'), { status: 403 });
await check('scrap CREATE blocked', '/xmlrpc/2/object',
  execKw('pos.product.scrap', 'create'), { status: 403 });
await check('scrap UNLINK blocked', '/xmlrpc/2/object',
  execKw('pos.product.scrap', 'unlink'), { status: 403 });
await check('scrap line WRITE blocked', '/xmlrpc/2/object',
  execKw('pos.product.scrap.line', 'write'), { status: 403 });
await check('stock.scrap is NOT allowed (different model)', '/xmlrpc/2/object',
  execKw('stock.scrap', 'search_read'), { status: 403 });

console.log('\n--- dashboard key (the gate, now server-side) ---');
await check('correct key is accepted', '/xmlrpc/2/object',
  execKw('pos.order', 'search_read'), { status: 200 });
await check('wrong key -> 401', '/xmlrpc/2/object',
  execKw('pos.order', 'search_read'), { status: 401 }, { key: 'not-the-password' });
await check('no X-Dash-Key header at all -> 401', '/xmlrpc/2/object',
  execKw('pos.order', 'search_read'), { status: 401 }, { noKey: true });
await check('empty key -> 401', '/xmlrpc/2/object',
  execKw('pos.order', 'search_read'), { status: 401 }, { key: '' });
await check('right Origin but no key -> still 401', '/xmlrpc/2/object',
  execKw('pos.order', 'search_read'), { status: 401 }, { noKey: true, origin: ORIGIN });
await check('authenticate also needs the key', '/xmlrpc/2/common',
  common('authenticate'), { status: 401 }, { noKey: true });
await check('version also needs the key', '/xmlrpc/2/common',
  common('version'), { status: 401 }, { noKey: true });
await check('key is checked BEFORE the allowlist', '/xmlrpc/2/object',
  execKw('ir.config_parameter', 'write'), { status: 401 }, { key: 'wrong' });
// Whitespace can reach a header; a BOM cannot (headers are ByteStrings), so the
// BOM case is tested where it actually happens - on the secret, which wrangler
// may have stored with one if PowerShell piped it in.
await check('whitespace around the sent key is tolerated', '/xmlrpc/2/object',
  execKw('pos.order', 'search_read'), { status: 200 }, { key: '  ' + DASH + ' ' });
forwarded = null;
const bomSecret = await worker.fetch(
  req('/xmlrpc/2/object', execKw('pos.order', 'search_read')),
  { ...ENV, DASH_KEY: '﻿' + DASH });
const bomOk = bomSecret.status === 200;
console.log(`  ${bomOk ? 'PASS' : 'FAIL'}  a DASH_KEY secret stored with a BOM still matches (status ${bomSecret.status})`);
bomOk ? pass++ : fail++;
await check('preflight still works without a key, and advertises the header',
  '/xmlrpc/2/object', null,
  { status: 204, test: (f, res) =>
      /X-Dash-Key/i.test(res.headers.get('Access-Control-Allow-Headers') || '') },
  { method: 'OPTIONS', noKey: true });

// Fail closed: an unconfigured DASH_KEY must lock everyone out, never let them in.
forwarded = null;
const noDash = await worker.fetch(
  req('/xmlrpc/2/object', execKw('pos.order', 'search_read')),
  { ...ENV, DASH_KEY: undefined });
const noDashOk = noDash.status === 500 && forwarded === null;
console.log(`  ${noDashOk ? 'PASS' : 'FAIL'}  missing DASH_KEY -> 500, nothing forwarded (status ${noDash.status})`);
noDashOk ? pass++ : fail++;

// A rejected request must never reach Odoo.
forwarded = null;
await worker.fetch(
  req('/xmlrpc/2/object', execKw('pos.order', 'search_read'), { key: 'wrong' }), ENV);
const nothingSent = forwarded === null;
console.log(`  ${nothingSent ? 'PASS' : 'FAIL'}  a 401 forwards nothing upstream`);
nothingSent ? pass++ : fail++;


console.log('\n--- Pistachio model set ---');
await check('hr.employee search_read (Drivers tab)', '/xmlrpc/2/object',
  execKw('hr.employee', 'search_read'), { status: 200 });
await check('hr.employee read_group', '/xmlrpc/2/object',
  execKw('hr.employee', 'read_group'), { status: 200 });
await check('hr.employee WRITE blocked', '/xmlrpc/2/object',
  execKw('hr.employee', 'write'), { status: 403 });
await check('hr.employee UNLINK blocked', '/xmlrpc/2/object',
  execKw('hr.employee', 'unlink'), { status: 403 });
await check('pos.config search_read (till selector)', '/xmlrpc/2/object',
  execKw('pos.config', 'search_read'), { status: 200 });
await check('pos.config WRITE blocked', '/xmlrpc/2/object',
  execKw('pos.config', 'write'), { status: 403 });
await check('fields_get is allowed (schema probe)', '/xmlrpc/2/object',
  execKw('pos.product.scrap', 'fields_get'), { status: 200 });
await check('res.company NOT allowed (single company)', '/xmlrpc/2/object',
  execKw('res.company', 'search_read'), { status: 403 });
await check('res.users NOT allowed', '/xmlrpc/2/object',
  execKw('res.users', 'search_read'), { status: 403 });
await check('res.partner NOT allowed (names ride on the m2o tuple)', '/xmlrpc/2/object',
  execKw('res.partner', 'search_read'), { status: 403 });
await check('product.product NOT allowed', '/xmlrpc/2/object',
  execKw('product.product', 'search_read'), { status: 403 });
await check('mrp.bom NOT allowed', '/xmlrpc/2/object',
  execKw('mrp.bom', 'search_read'), { status: 403 });
await check('only company 1 is ever forwarded', '/xmlrpc/2/object',
  execKw('account.move', 'read_group'), { status: 200,
    test: (f) => {
      const m = /allowed_company_ids<\/name><value><array><data>([\s\S]*?)<\/data>/.exec(f.body);
      return !!m && m[1] === '<value><int>1</int></value>';
    } });


