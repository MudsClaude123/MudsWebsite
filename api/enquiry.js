// Vercel serverless function: POST /api/enquiry
//
// Receives the website's "Claim your free consultation" form, validates it,
// and forwards it server-to-server to Google Apps Script, which appends a row
// to the enquiries Google Sheet.
//
// Secrets live only in Vercel environment variables and never reach the browser:
//   GOOGLE_SCRIPT_URL          – the Apps Script web app /exec URL
//   FORM_SECRET                – shared secret, checked by the Apps Script
//   SUPABASE_URL               – optional: https://<project>.supabase.co
//   SUPABASE_SERVICE_ROLE_KEY  – optional: service_role / secret key
// When the Supabase variables are set, every enquiry is also inserted into the
// table public.enquiries (see supabase/enquiries.sql).
//
// Request sent to Apps Script (POST, application/json):
//   { secret, name, phone, email, service, query, source, submittedAt }
// The Apps Script must reply with JSON containing { "success": true }
// (or { "ok": true } / { "status": "success" }) only after the row is written.
// Anything else is treated as a failure.

'use strict';

const SERVICE_OPTIONS = [
  'Private Limited Company Registration',
  'LLP Registration',
  'One Person Company Registration',
  'Partnership or Proprietorship',
  'GST Registration and Returns',
  'Trademark Registration',
  'FSSAI, BIS or ISO',
  'Compliance',
  'Physical Shares Recovery',
  'Other services'
];

const LIMITS = { name: 100, phone: 20, email: 254, query: 1000 };
const SOURCES = {
  hero: 'Website - Claim your free consultation',
  popup: 'Website - Get a Quote popup',
  // Forwarded server-to-server by the Share Recovery website's own API.
  'share-hero': 'Share Recovery website - Free case review',
  'share-popup': 'Share Recovery website - Enquiry popup'
};
const SHARE_SERVICE = 'Recovery of Shares';
const UPSTREAM_TIMEOUT_MS = 15000;
const RATE_LIMIT = { windowMs: 60 * 1000, max: 10 };
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// Best-effort per-instance rate limit (Vercel instances are short-lived,
// so this only blunts bursts; it is not a hard guarantee).
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < RATE_LIMIT.windowMs);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) hits.clear();
  return recent.length > RATE_LIMIT.max;
}

function clean(value, max) {
  if (typeof value !== 'string') return '';
  // Strip control characters and collapse whitespace.
  return value.replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

// Stop spreadsheet formula injection: Sheets treats a leading = + - @ as a formula.
function sheetSafe(value) {
  return /^[=+\-@]/.test(value) ? "'" + value : value;
}

function validate(body) {
  const name = clean(body.name, LIMITS.name);
  const phone = clean(body.phone, LIMITS.phone);
  const email = clean(body.email, LIMITS.email).toLowerCase();
  const service = clean(body.service, 100);
  const query = clean(body.query, LIMITS.query);
  const form = Object.prototype.hasOwnProperty.call(SOURCES, body.form) ? body.form : 'hero';
  const errors = [];

  if (name.length < 2) errors.push('name');
  const digits = phone.replace(/\D/g, '');
  if (!/^\+?[\d\s()-]+$/.test(phone) || digits.length < 10 || digits.length > 13) errors.push('phone');
  if (email && !EMAIL_RE.test(email)) errors.push('email');
  const isShare = form.startsWith('share-');
  if (isShare ? service !== SHARE_SERVICE : !SERVICE_OPTIONS.includes(service)) errors.push('service');

  return { errors, data: { name, phone, email, service, query, form } };
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // non-browser clients and some same-origin requests omit it
  try {
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    return new URL(origin).host === host;
  } catch (e) {
    return false;
  }
}

function send(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

function upstreamConfirmed(result) {
  if (!result || typeof result !== 'object') return false;
  if (result.success === true || result.ok === true) return true;
  const status = typeof result.status === 'string' ? result.status.toLowerCase() : '';
  return status === 'success' || status === 'ok';
}

async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') return JSON.parse(req.body);
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 10 * 1024) throw new Error('too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return send(res, 405, { ok: false, error: 'Method not allowed.' });
  }
  if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
    return send(res, 415, { ok: false, error: 'Unsupported content type.' });
  }
  if (!sameOrigin(req)) {
    return send(res, 403, { ok: false, error: 'Forbidden.' });
  }

  const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
  if (rateLimited(ip)) {
    return send(res, 429, { ok: false, error: 'Too many requests. Please try again in a minute.' });
  }

  let body;
  try {
    body = await readBody(req);
  } catch (e) {
    return send(res, 400, { ok: false, error: 'Invalid request.' });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return send(res, 400, { ok: false, error: 'Invalid request.' });
  }

  const { errors, data } = validate(body);
  if (errors.length) {
    return send(res, 400, { ok: false, error: 'Please check your details.', fields: errors });
  }

  const sheetConfigured = Boolean(process.env.GOOGLE_SCRIPT_URL && process.env.FORM_SECRET);
  const dbConfigured = Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
  if (!sheetConfigured && !dbConfigured) {
    console.error('[enquiry] Neither Google Sheets nor Supabase is configured');
    return send(res, 500, { ok: false, error: 'Enquiry service is not configured.' });
  }

  const record = {
    name: data.name,
    phone: data.phone,
    email: data.email,
    service: data.service,
    query: data.query,
    source: SOURCES[data.form],
    form: data.form
  };

  // Save to both stores in parallel. The visitor sees success if at least one
  // of them confirms the save, so a lead is never lost because one is down.
  const [sheetOk, dbOk] = await Promise.all([
    sheetConfigured ? saveToSheet(record) : Promise.resolve(null),
    // Share Recovery enquiries are written to Supabase by that site itself, so
    // skip them here to avoid duplicate rows.
    dbConfigured && !data.form.startsWith('share-') ? saveToSupabase(record) : Promise.resolve(null)
  ]);

  if (sheetOk || dbOk) {
    console.log('[enquiry] saved', { form: data.form, sheet: sheetOk, database: dbOk });
    return send(res, 200, { ok: true });
  }
  return send(res, 502, { ok: false, error: 'We could not save your details.' });
};

async function saveToSheet(record) {
  const payload = {
    secret: process.env.FORM_SECRET,
    name: sheetSafe(record.name),
    phone: sheetSafe(record.phone),
    email: sheetSafe(record.email),
    service: record.service,
    query: sheetSafe(record.query),
    source: record.source,
    submittedAt: new Date().toISOString()
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    // Apps Script answers a POST with a 302 to googleusercontent.com; fetch follows it.
    const upstream = await fetch(process.env.GOOGLE_SCRIPT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'follow',
      signal: controller.signal
    });
    const text = await upstream.text();
    let result = null;
    try { result = JSON.parse(text); } catch (e) { /* not JSON */ }
    if (upstream.ok && upstreamConfirmed(result)) return true;
    console.error('[enquiry] Apps Script did not confirm save', { status: upstream.status, body: text.slice(0, 300) });
    return false;
  } catch (e) {
    console.error('[enquiry] Apps Script request failed:', e && e.name === 'AbortError' ? 'timeout' : e && e.message);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// Inserts one row into the Supabase table public.enquiries through its REST API.
// The service-role/secret key bypasses row level security and stays server-side.
async function saveToSupabase(record) {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const url = process.env.SUPABASE_URL.replace(/\/+$/, '') + '/rest/v1/enquiries';
  const headers = { 'Content-Type': 'application/json', apikey: key, Prefer: 'return=minimal' };
  if (key.startsWith('eyJ')) headers.Authorization = 'Bearer ' + key; // legacy JWT service_role key
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: record.name,
        phone: record.phone,
        email: record.email || null,
        service: record.service,
        query: record.query || null,
        source: record.source,
        form: record.form
      }),
      signal: controller.signal
    });
    if (r.status === 201 || r.status === 204 || r.ok) return true;
    console.error('[enquiry] Supabase insert failed', { status: r.status, body: (await r.text()).slice(0, 300) });
    return false;
  } catch (e) {
    console.error('[enquiry] Supabase request failed:', e && e.name === 'AbortError' ? 'timeout' : e && e.message);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

module.exports.SERVICE_OPTIONS = SERVICE_OPTIONS;
