// Vercel serverless function for the Share Recovery website: POST /api/enquiry
//
// Validates the share recovery enquiry and forwards it server-to-server to the
// same Google Apps Script as the main website, which appends a row to the
// "Enquiries" tab of the Website spreadsheet.
//
// Secrets live only in this Vercel project's environment variables:
//   GOOGLE_SCRIPT_URL  – the Apps Script web app /exec URL
//   FORM_SECRET        – shared secret, checked by the Apps Script
//
// Sent to Apps Script (POST, application/json):
//   { secret, name, phone, email, service, query, source, submittedAt }
// "service" is always "Recovery of Shares"; company, shareholder status and
// details are combined into "query" so they land in the existing Query column.
// The Apps Script must reply { "success": true } only after the row is written.

'use strict';

const SERVICE = 'Recovery of Shares';
const STATUS_OPTIONS = [
  'Shareholder is alive',
  'Shareholder has passed away (legal heir)',
  'Not sure'
];
const SOURCES = {
  hero: 'Share Recovery website - Free case review',
  popup: 'Share Recovery website - Enquiry popup'
};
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

// Stop spreadsheet formula injection: Sheets treats a leading = + - @ as a formula.
function sheetSafe(value) {
  return /^[=+\-@]/.test(value) ? "'" + value : value;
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

  const scriptUrl = process.env.GOOGLE_SCRIPT_URL;
  const secret = process.env.FORM_SECRET;
  if (!scriptUrl || !secret) {
    console.error('[share-enquiry] GOOGLE_SCRIPT_URL or FORM_SECRET is not set');
    return send(res, 500, { ok: false, error: 'Enquiry service is not configured.' });
  }

  const query = 'Company: ' + data.company
    + ' | Shareholder: ' + data.status
    + (data.details ? ' | Details: ' + data.details : '');

  const payload = {
    secret,
    name: sheetSafe(data.name),
    phone: sheetSafe(data.phone),
    email: sheetSafe(data.email),
    service: SERVICE,
    query: sheetSafe(query),
    source: SOURCES[data.form],
    submittedAt: new Date().toISOString()
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    // Apps Script answers a POST with a 302 to googleusercontent.com; fetch follows it.
    const upstream = await fetch(scriptUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'follow',
      signal: controller.signal
    });
    const text = await upstream.text();
    let result = null;
    try { result = JSON.parse(text); } catch (e) { /* not JSON */ }

    if (upstream.ok && upstreamConfirmed(result)) {
      console.log('[share-enquiry] saved to Google Sheets', { form: data.form });
      return send(res, 200, { ok: true });
    }
    console.error('[share-enquiry] Apps Script did not confirm save', {
      status: upstream.status,
      body: text.slice(0, 300)
    });
    return send(res, 502, { ok: false, error: 'We could not save your details.' });
  } catch (e) {
    console.error('[share-enquiry] Apps Script request failed:', e && e.name === 'AbortError' ? 'timeout' : e && e.message);
    return send(res, 502, { ok: false, error: 'We could not save your details.' });
  } finally {
    clearTimeout(timer);
  }
};

module.exports.STATUS_OPTIONS = STATUS_OPTIONS;
