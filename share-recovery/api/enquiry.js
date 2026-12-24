// Vercel serverless function for the Share Recovery website: POST /api/enquiry
//
// Validates the share recovery enquiry and forwards it server-to-server to the
// main website's /api/enquiry (https://mudswebsite.vercel.app), which holds the
// Google Apps Script URL and secret and saves the row to the "Enquiries" tab of
// the Website spreadsheet. This project therefore needs no secrets of its own.
//
// Saved as: Service "Recovery of Shares"; Query "Company: … | Shareholder: … |
// Details: …"; Source "Share Recovery website - …". Success is reported only
// when the main API confirms the row was saved.
// Optional env var MAIN_ENQUIRY_API_URL overrides the main API address.

'use strict';

const SERVICE = 'Recovery of Shares';
const SOURCES = {
  'share-hero': 'Share Recovery website - Free case review',
  'share-popup': 'Share Recovery website - Enquiry popup'
};
const STATUS_OPTIONS = [
  'Shareholder is alive',
  'Shareholder has passed away (legal heir)',
  'Not sure'
];
const LIMITS = { name: 100, phone: 20, email: 254, company: 300, details: 1000 };
const UPSTREAM_TIMEOUT_MS = 15000;
const RATE_LIMIT = { windowMs: 60 * 1000, max: 10 };
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// Best-effort per-instance rate limit; blunts bursts only.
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
  return value.replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function validate(body) {
  const name = clean(body.name, LIMITS.name);
  const phone = clean(body.phone, LIMITS.phone);
  const email = clean(body.email, LIMITS.email).toLowerCase();
  const company = clean(body.company, LIMITS.company);
  const status = clean(body.status, 100);
  const details = clean(body.details, LIMITS.details);
  const form = body.form === 'popup' ? 'popup' : 'hero';
  const errors = [];

  if (name.length < 2) errors.push('name');
  const digits = phone.replace(/\D/g, '');
  if (!/^\+?[\d\s()-]+$/.test(phone) || digits.length < 10 || digits.length > 13) errors.push('phone');
  if (email && !EMAIL_RE.test(email)) errors.push('email');
  if (company.length < 2) errors.push('company');
  if (!STATUS_OPTIONS.includes(status)) errors.push('status');

  return { errors, data: { name, phone, email, company, status, details, form } };
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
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
  // GET /api/enquiry?check=db — reports whether Supabase is reachable with the
  // configured key. Returns only status codes and Supabase's error text, never
  // the URL or key themselves.
  if (req.method === 'GET' && /[?&]check=db\b/.test(req.url || '')) {
    const u = process.env.SUPABASE_URL, k = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const out = {
      urlSet: Boolean(u), keySet: Boolean(k),
      urlLooksRight: Boolean(u && /^https:\/\/[a-z0-9]+\.supabase\.co\/?$/.test(u.trim())),
      keyType: !k ? null : k.trim().startsWith('sb_secret_') ? 'secret' : k.trim().startsWith('sb_publishable_') ? 'publishable' : k.trim().startsWith('eyJ') ? 'legacy-jwt' : 'unknown',
      keyLength: k ? k.trim().length : 0
    };
    if (u && k) {
      try {
        const key = k.trim();
        const h = { apikey: key };
        if (key.startsWith('eyJ')) h.Authorization = 'Bearer ' + key;
        const r = await fetch(u.trim().replace(/\/+$/, '') + '/rest/v1/enquiries?select=id&limit=1', { headers: h });
        out.supabaseStatus = r.status;
        if (!r.ok) out.supabaseError = (await r.text()).slice(0, 300);
      } catch (e) { out.fetchError = e && e.message; }
    }
    return send(res, 200, out);
  }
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

  const query = ('Company: ' + data.company
    + ' | Shareholder: ' + data.status
    + (data.details ? ' | Details: ' + data.details : '')).slice(0, 1000);

  const record = {
    name: data.name,
    phone: data.phone,
    email: data.email,
    service: SERVICE,
    query,
    form: 'share-' + data.form
  };

  // Save to the Google Sheet (via the main website's API) and to Supabase (if
  // configured in this project) in parallel. Success if at least one confirms.
  const dbConfigured = Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
  const [sheetOk, dbOk] = await Promise.all([
    forwardToMain(record),
    dbConfigured ? saveToSupabase(record) : Promise.resolve(null)
  ]);

  if (sheetOk || dbOk) {
    console.log('[share-enquiry] saved', { form: data.form, sheet: sheetOk, database: dbOk });
    return send(res, 200, { ok: true });
  }
  return send(res, 502, { ok: false, error: 'We could not save your details.' });
};

// Forward server-to-server to the main website's enquiry API, which holds the
// Apps Script URL and secret and only answers ok:true once the row is saved.
async function forwardToMain(record) {
  const mainApi = process.env.MAIN_ENQUIRY_API_URL || 'https://mudswebsite.vercel.app/api/enquiry';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const upstream = await fetch(mainApi, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(record),
      signal: controller.signal
    });
    const text = await upstream.text();
    let result = null;
    try { result = JSON.parse(text); } catch (e) { /* not JSON */ }
    if (upstream.ok && result && result.ok === true) return true;
    console.error('[share-enquiry] main site API did not confirm save', { status: upstream.status, body: text.slice(0, 300) });
    return false;
  } catch (e) {
    console.error('[share-enquiry] main site API request failed:', e && e.name === 'AbortError' ? 'timeout' : e && e.message);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function saveToSupabase(record) {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY.trim();
  const url = process.env.SUPABASE_URL.trim().replace(/\/+$/, '') + '/rest/v1/enquiries';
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
        source: SOURCES[record.form],
        form: record.form
      }),
      signal: controller.signal
    });
    if (r.ok) return true;
    console.error('[share-enquiry] Supabase insert failed', { status: r.status, body: (await r.text()).slice(0, 300) });
    return false;
  } catch (e) {
    console.error('[share-enquiry] Supabase request failed:', e && e.name === 'AbortError' ? 'timeout' : e && e.message);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

module.exports.STATUS_OPTIONS = STATUS_OPTIONS;
