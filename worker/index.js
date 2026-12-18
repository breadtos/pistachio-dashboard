/* ============================================================================
   Pistachio Sweets — guarded CORS proxy for Odoo XML-RPC (Cloudflare Worker)
   ----------------------------------------------------------------------------
   Odoo sends no CORS headers, and the dashboard must never hold the credentials.
   So the page sends XML-RPC bodies carrying the placeholders __ODOO_DB__ /
   __ODOO_USER__ / __ODOO_PASS__, and this Worker substitutes the real values
   from its own secrets before forwarding. Credentials never reach the browser,
   the HTML, or GitHub.

   THIS WORKER IS LOAD-BEARING. The credential it injects belongs to uid 2, a full
   administrator, so the only thing standing between the public internet and a
   write call is the allowlist below. It is deliberately a *positive* list: an
   unknown model, an unknown method, or an unexpected shape is rejected with
   403, never forwarded "just in case".

   Three gates, in order:
     1. Origin must be the dashboard's own origin.
     2. Path must be one of the two XML-RPC endpoints.
     3. methodName, and for execute_kw the model and method, must be allowlisted.

   Gate 1 stops another website from driving this Worker through a visitor's
   browser. It does NOT stop curl, which can send any Origin it likes — that is
   what gates 2 and 3 are for, and why the method list contains no writer.

   Every execute_kw also has allowed_company_ids forced into its context, so a
     caller cannot change which company it reads. Pistachio is a single
     company, so this pins every read to company 1.

   SECRETS (set once, never in code or wrangler.toml):
       wrangler secret put DASH_KEY    ->  the dashboard key (User env PISTA_DASH_KEY)
       wrangler secret put ODOO_URL    ->  https://pistachios-swwets-pistachio-sweet.odoo.com
       wrangler secret put ODOO_DB     ->  pistachios-swwets-pistachio-sweet-production-35058874
       wrangler secret put ODOO_USER   ->  pistachiossweet@gmail.com
       wrangler secret put ODOO_PASS   ->  <API key from Preferences > Account Security>

     ODOO_URL MUST be the odoo.com hostname above. The vanity domain
     pistachiosweet.com does NOT serve XML-RPC: it 307-redirects /xmlrpc/2/*
     into the website's language path (/en/xmlrpc/2/...), which does not
     answer RPC at all. www.pistachiosweet.com 301s to it, so neither host
     works here. Verified 18 Dec 2026.

     This Worker replaces an earlier pistachio-proxy that had no origin
     check, no key and no method allowlist — an unauthenticated,
     write-capable path into production for anyone who read the worker URL
     out of the published HTML.

   DEPLOY:  wrangler deploy        (from the worker/ folder)
   ========================================================================== */

const ALLOWED_ORIGIN = 'https://breadtos.github.io';

const PATH_COMMON = '/xmlrpc/2/common';
const PATH_OBJECT = '/xmlrpc/2/object';

// methodName permitted on each endpoint
const COMMON_METHODS = new Set(['authenticate', 'version']);
const OBJECT_METHODS = new Set(['execute_kw']);

// For execute_kw: the ORM method named in param 5. Read-only by construction.
const ORM_METHODS = new Set(['search_read', 'read_group', 'search_count', 'read', 'fields_get']);

// For execute_kw: the model named in param 4.
const MODELS = new Set([
  // exactly what the dashboard calls - nothing speculative
  'pos.order',
  'pos.order.line',
  'pos.payment',
  'pos.payment.method',
  'pos.config',            // till names for the selector and internal scrap
  'report.pos.order',
  'account.move',
  'account.move.line',
  'account.payment',
  'pos.product.scrap',
  'pos.product.scrap.line',
  // A driver is an employee, not a till: Pistachio's tills are "POS 1"/"POS 2",
  // so the Drivers tab reads job_title here instead of matching a till name.
  'hr.employee',
]);

// Pistachio Sweets is a single company (id 1, no branches). Forced into every
// execute_kw context so a caller cannot widen the read, and so the gate is
// already in place if branches are ever added.
const ALLOWED_COMPANY_IDS = [1];

// X-Dash-Key must be listed here or the browser refuses to send it: a custom
// header makes every request non-simple, so it is preflighted first and
// dropped unless the preflight names it.
const CORS = {
  'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Dash-Key',
  'Access-Control-Max-Age': '86400',
  'Vary': 'Origin',
};

function deny(msg, status) {
  return new Response(msg, { status, headers: { ...CORS, 'Content-Type': 'text/plain' } });
}

function xmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Secrets arrive as whatever the terminal piped in. PowerShell prepends a
 * UTF-8 BOM to piped stdin, which silently poisons every value: the URL became
 * "﻿https://..." and fetch rejected it as an invalid URL, while the db
 * name and the API key would have failed authentication just as quietly.
 * Strip it here so the Worker does not care which shell set the secret.
 */
function clean(s) {
  return String(s == null ? '' : s).replace(/^﻿/, '').trim();
}

/* ---------------------------------------------------------------------------
   A very small, depth-aware XML walker.

   We only need three things from the body: the methodName, the top-level
   <param> values, and the ability to rewrite the last one. A regex cannot do
   this safely — <string> and <struct> also occur *inside* args, so matching the
   "first string after <params>" would read attacker-controlled data as if it
   were the model name. Tracking tag depth is what makes the read trustworthy.
--------------------------------------------------------------------------- */

function methodNameOf(xml) {
  const m = /<methodName>\s*([A-Za-z0-9_.]+)\s*<\/methodName>/.exec(xml);
  return m ? m[1] : null;
}

/** Byte ranges of each top-level <param> inside <params>. */
function topLevelParams(xml) {
  const open = xml.indexOf('<params>');
  const close = xml.lastIndexOf('</params>');
  if (open < 0 || close < 0 || close < open) return [];

  const out = [];
  let depth = 0;
  let start = -1;
  const re = /<\/?param>/g;
  re.lastIndex = open + '<params>'.length;

  let m;
  while ((m = re.exec(xml)) && m.index < close) {
    if (m[0] === '<param>') {
      if (depth === 0) start = m.index;
      depth++;
    } else {
      depth--;
      if (depth === 0 && start >= 0) {
        out.push({ start, end: m.index + m[0].length });
        start = -1;
      }
    }
    if (depth < 0) return [];          // malformed
  }
  return out;
}

/** The <string> directly inside this param's <value>, or null. */
function paramString(xml, range) {
  const slice = xml.slice(range.start, range.end);
  const m = /^<param>\s*<value>\s*<string>([\s\S]*?)<\/string>\s*<\/value>\s*<\/param>$/.exec(
    slice.trim()
  );
  if (!m) return null;
  return m[1]
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .trim();
}

/** Remove a <member> whose <name> is `name` from a struct body, depth-aware. */
function dropMember(structBody, name) {
  const re = /<\/?member>/g;
  let depth = 0;
  let start = -1;
  let m;
  while ((m = re.exec(structBody))) {
    if (m[0] === '<member>') {
      if (depth === 0) start = m.index;
      depth++;
    } else {
      depth--;
      if (depth === 0 && start >= 0) {
        const block = structBody.slice(start, m.index + m[0].length);
        const nm = /<name>\s*([^<]*?)\s*<\/name>/.exec(block);
        if (nm && nm[1] === name) {
          return structBody.slice(0, start) + structBody.slice(m.index + m[0].length);
        }
        start = -1;
      }
    }
  }
  return structBody;
}

const CONTEXT_MEMBER =
  '<member><name>context</name><value><struct>' +
  '<member><name>allowed_company_ids</name><value><array><data>' +
  ALLOWED_COMPANY_IDS.map((id) => `<value><int>${id}</int></value>`).join('') +
  '</data></array></value></member>' +
  '<member><name>tz</name><value><string>Asia/Bahrain</string></value></member>' +
  '<member><name>lang</name><value><string>en_US</string></value></member>' +
  '</struct></value></member>';

/**
 * Force our context onto the kwargs param.
 *
 * tz and lang go in with it on purpose: read_group returns *rendered* day and
 * month labels ("01 Dec 2026", "November 2026"), and the dashboard matches on
 * those strings. Pinning them here means the buckets cannot shift if uid 2's
 * preferences are ever changed in Odoo.
 */
function withForcedContext(xml, params) {
  // execute_kw params: db, uid, pass, model, method, args, kwargs
  if (params.length >= 7) {
    const r = params[6];
    const slice = xml.slice(r.start, r.end);
    const sm = /^(<param>\s*<value>\s*<struct>)([\s\S]*?)(<\/struct>\s*<\/value>\s*<\/param>)$/.exec(
      slice.trim()
    );
    if (!sm) return null;                        // unexpected kwargs shape -> refuse
    const body = dropMember(sm[2], 'context');
    return xml.slice(0, r.start) + sm[1] + body + CONTEXT_MEMBER + sm[3] + xml.slice(r.end);
  }
  if (params.length === 6) {
    // No kwargs at all: append one.
    const r = params[5];
    const kwargs =
      '<param><value><struct>' + CONTEXT_MEMBER + '</struct></value></param>';
    return xml.slice(0, r.end) + kwargs + xml.slice(r.end);
  }
  return null;
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin');

    // ---- gate 1: origin ----------------------------------------------------
    if (request.method === 'OPTIONS') {
      if (origin !== ALLOWED_ORIGIN) return deny('Origin not allowed', 403);
      return new Response(null, { status: 204, headers: CORS });
    }
    if (request.method !== 'POST') return deny('Method not allowed', 405);
    if (origin !== ALLOWED_ORIGIN) return deny('Origin not allowed', 403);

    // ---- gate 1b: the dashboard password, checked here rather than in the page
    // The page used to hold a SHA-256 of the password, which was published with
    // it and so protected nothing. The secret now lives only in this Worker and
    // the password is never stored anywhere the visitor can read. Applies to
    // every POST, authenticate included, so no call is reachable without it.
    // Missing secret fails CLOSED: an unconfigured Worker must not be an open one.
    const dashKey = clean(env.DASH_KEY);
    if (!dashKey) return deny('Dashboard key not configured', 500);
    if (clean(request.headers.get('X-Dash-Key')) !== dashKey) {
      return deny('Unauthorized', 401);
    }

    // ---- gate 2: path ------------------------------------------------------
    const url = new URL(request.url);
    const path = url.pathname;
    if (path !== PATH_COMMON && path !== PATH_OBJECT) return deny('Path not allowed', 403);

    let body;
    try {
      body = await request.text();
    } catch (e) {
      return deny('Unreadable body', 400);
    }
    if (body.length > 256 * 1024) return deny('Body too large', 413);

    // ---- gate 3: methodName, model, ORM method ----------------------------
    const methodName = methodNameOf(body);
    if (!methodName) return deny('No methodName', 403);

    if (path === PATH_COMMON) {
      if (!COMMON_METHODS.has(methodName)) return deny('Method not allowed', 403);
    } else {
      if (!OBJECT_METHODS.has(methodName)) return deny('Method not allowed', 403);

      const params = topLevelParams(body);
      if (params.length < 6) return deny('Malformed execute_kw', 403);

      const model = paramString(body, params[3]);
      const ormMethod = paramString(body, params[4]);
      if (!model || !ormMethod) return deny('Malformed execute_kw', 403);
      if (!MODELS.has(model)) return deny('Model not allowed: ' + model, 403);
      if (!ORM_METHODS.has(ormMethod)) return deny('ORM method not allowed: ' + ormMethod, 403);

      const forced = withForcedContext(body, params);
      if (forced === null) return deny('Malformed kwargs', 403);
      body = forced;
    }

    // Checked only after the allowlist, so a disallowed call is refused with 403
    // whether or not this Worker happens to be configured.
    const SEC = {url: clean(env.ODOO_URL), db: clean(env.ODOO_DB),
                 user: clean(env.ODOO_USER), pass: clean(env.ODOO_PASS)};
    if (!SEC.url || !SEC.db || !SEC.user || !SEC.pass) {
      return deny('Worker secrets not configured', 500);
    }

    // ---- substitute the real credentials ----------------------------------
    body = body
      .replaceAll('__ODOO_DB__', xmlEscape(SEC.db))
      .replaceAll('__ODOO_USER__', xmlEscape(SEC.user))
      .replaceAll('__ODOO_PASS__', xmlEscape(SEC.pass));

    try {
      const upstream = await fetch(SEC.url.replace(/\/+$/, '') + path, {
        method: 'POST',
        headers: { 'Content-Type': request.headers.get('Content-Type') || 'text/xml' },
        body,
      });
      const text = await upstream.text();
      return new Response(text, {
        status: upstream.status,
        headers: {
          ...CORS,
          'Content-Type': upstream.headers.get('Content-Type') || 'text/xml',
        },
      });
    } catch (e) {
      return deny('Proxy error: ' + e.message, 502);
    }
  },
};
