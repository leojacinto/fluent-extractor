#!/usr/bin/env node
// Single-attempt login check for every row in Build Agent App Submission.csv.
// Never retries a (host, username) pair — if it fails once, it's recorded as failed and left alone.
// Writes results into a new last column, "Login Test Result", and rewrites the CSV in place.
import { readFileSync, writeFileSync } from 'node:fs';

const CSV_PATH = process.argv[2] || '/Users/leo.francia/Extractor/Build Agent App Submission.csv';
const CONCURRENCY = 8;
const TIMEOUT_MS = 20000;

// --- RFC4180-ish CSV parse/stringify (quoted fields, embedded commas/newlines, doubled-quote escaping) ---
function parseCSV(text) {
  const rows = [];
  let row = [], field = '', inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else { inQuotes = false; }
      } else field += c;
    } else {
      if (c === '"') inQuotes = true;
      else if (c === ',') { row.push(field); field = ''; }
      else if (c === '\r') { /* skip */ }
      else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
      else field += c;
    }
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows;
}
function stringifyCSV(rows) {
  return rows.map((row) => row.map((f) => `"${String(f ?? '').replace(/"/g, '""')}"`).join(',')).join('\n') + '\n';
}

// --- credential parsing -----------------------------------------------------------------------
const SKIP_PATTERNS = [
  /^no login$/i, /^na$/i, /^n\/a$/i, /ping me/i, /details are (within|in) the video/i,
  /application had errors/i, /sorry.*laptop/i, /re[- ]?submit/i, /^hihop/i,
];

function extractHost(url) {
  const m = (url || '').match(/https?:\/\/([a-zA-Z0-9.-]+\.service-now\.com)/i);
  return m ? m[1].toLowerCase() : null;
}

// Returns { username, password, skipReason } — skipReason set (and username/password null) whenever
// this function isn't confident, rather than guessing and burning the one allowed attempt on a guess.
function parseCredentials(raw) {
  const text = (raw || '').trim();
  if (!text) return { skipReason: 'empty login-details field' };
  if (SKIP_PATTERNS.some((p) => p.test(text))) return { skipReason: `matched skip pattern: "${text.slice(0, 60)}"` };

  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);

  // Explicit "username: X" / "password: Y" labels anywhere in the text. \b prevents "Passwords:"
  // from being torn apart as "Password" + "s:"; (?:[:\-]\s*)+ absorbs multi-char separators like
  // "Password: - X" (colon, space, dash, space) without losing the value to the stray dash.
  const userLabelRe = /\b(?:usernames?|users?|ids?|logins?)\b\s*(?:[:\-]\s*)+([^\s|]+)/i;
  const passLabelRe = /\b(?:passwords?|pass|pwd|pw)\b\s*(?:[:\-]\s*)+(\S+)/i;
  const uLabelMatch = text.match(userLabelRe);
  const pLabelMatch = text.match(passLabelRe);
  if (uLabelMatch && pLabelMatch) {
    return { username: uLabelMatch[1].replace(/[|,]$/, ''), password: pLabelMatch[1] };
  }
  // "Initial admin password: X" / "password: X" with no separate username label -> admin.
  if (pLabelMatch && !uLabelMatch) {
    return { username: 'admin', password: pLabelMatch[1] };
  }

  // First line containing "/" or "," splitting into exactly two non-empty tokens — but never a URL
  // (a path has multiple "/"s and isn't a credential pair, even when it happens to split into two).
  const firstLine = lines[0] || '';
  if (!/^https?:\/\//i.test(firstLine)) {
    for (const sep of ['/', ',']) {
      if (firstLine.includes(sep)) {
        const parts = firstLine.split(sep).map((p) => p.trim()).filter(Boolean);
        if (parts.length === 2) return { username: parts[0], password: parts[1] };
      }
    }
  }

  // Exactly two usable lines: drop URLs, instructions, and anything with internal whitespace (every
  // real credential token in this data is a single word — a sentence slipping through, e.g. a video
  // timestamp note, is not a credential).
  const usable = lines.filter((l) => !/^https?:\/\//i.test(l) && !/\s/.test(l) && !/please|type '|file uploaded|instance \d/i.test(l));
  if (usable.length === 2) return { username: usable[0], password: usable[1] };

  // Single usable line: if it has an internal "/", split on the FIRST one only (a password may itself
  // contain "/", so don't require the line to cleanly split into exactly two "/"-separated parts).
  if (usable.length === 1) {
    const slashIdx = usable[0].indexOf('/');
    if (slashIdx > 0) return { username: usable[0].slice(0, slashIdx), password: usable[0].slice(slashIdx + 1) };
    return { username: 'admin', password: usable[0] };
  }

  return { skipReason: `could not confidently parse: "${text.slice(0, 80).replace(/\n/g, '\\n')}"` };
}

// --- single-attempt HTTP check ----------------------------------------------------------------
async function attemptLogin(host, username, password) {
  const url = `https://${host}/api/now/table/sys_user?sysparm_limit=1`;
  const auth = Buffer.from(`${username}:${password}`).toString('base64');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { headers: { Authorization: `Basic ${auth}` }, signal: controller.signal });
    if (res.status === 200) return { result: 'Success' };
    if (res.status === 401 || res.status === 403) return { result: `Failed (HTTP ${res.status} — invalid credentials)` };
    return { result: `Unexpected response (HTTP ${res.status})` };
  } catch (e) {
    if (e.name === 'AbortError') return { result: 'Unreachable (timed out — instance may be hibernating)' };
    return { result: `Unreachable (${e.cause?.code || e.message})` };
  } finally {
    clearTimeout(timer);
  }
}

// --- main ---------------------------------------------------------------------------------------
const rows = parseCSV(readFileSync(CSV_PATH, 'utf8'));
const header = rows[0];
header.push('Login Test Result');

const dataRows = rows.slice(1);
const attemptCache = new Map(); // "host|username" -> result string, so the same account is never hit twice

const jobs = dataRows.map((row, idx) => async () => {
  const appLinkCol = 3; // "Link to the Application"
  const credsCol = 8; // "Login details to access application"
  const host = extractHost(row[appLinkCol]) || extractHost(row[4]) || extractHost(row[7]);
  if (!host) {
    row.push('Skipped — no service-now.com URL found');
    return;
  }
  const creds = parseCredentials(row[credsCol]);
  if (creds.skipReason) {
    row.push(`Skipped — ${creds.skipReason}`);
    return;
  }
  const cacheKey = `${host}|${creds.username}`;
  if (attemptCache.has(cacheKey)) {
    row.push(`${attemptCache.get(cacheKey)} (same host+user already attempted this run)`);
    return;
  }
  const { result } = await attemptLogin(host, creds.username, creds.password);
  attemptCache.set(cacheKey, result);
  row.push(`${result} [${host} as ${creds.username}]`);
  console.log(`[login-check] row ${idx + 2}: ${host} as ${creds.username} -> ${result}`);
});

// bounded concurrency
let cursor = 0;
async function worker() {
  while (cursor < jobs.length) {
    const job = jobs[cursor++];
    await job();
  }
}
await Promise.all(Array.from({ length: CONCURRENCY }, worker));

writeFileSync(CSV_PATH, stringifyCSV([header, ...dataRows]));

const counts = {};
for (const row of dataRows) {
  const last = row[row.length - 1];
  const key = last.startsWith('Success') ? 'Success'
    : last.startsWith('Failed') ? 'Failed'
    : last.startsWith('Unreachable') ? 'Unreachable'
    : last.startsWith('Skipped') ? 'Skipped'
    : 'Other';
  counts[key] = (counts[key] || 0) + 1;
}
console.log('[login-check] summary:', counts);
