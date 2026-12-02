'use strict';

// Internet Archive (Wayback Machine) client: polite fetch, CDX queries, capture URLs.
//
// Every request in a process goes through politeFetch(), which keeps at least GAP_MS
// between requests and backs off on HTTP 429 / 5xx / network errors. Each attempt is
// capped at TIMEOUT_MS (headers and body) so a request the archive never answers fails
// and retries instead of stalling the run for good. The archive also
// sometimes answers with a 200 "Temporarily Offline" HTML page; callers that expect
// JSON or XML treat that as retryable through fetchText({ expect }).

const zlib = require('zlib');

const GAP_MS = 1000;
const BACKOFF_MS = [5000, 15000, 45000, 90000];
const TIMEOUT_MS = 60000;
const USER_AGENT = `wayback2wxr/${require('../package.json').version} (WordPress blog recovery)`;

let lastRequestAt = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(msg) { process.stderr.write(msg + '\n'); }

async function throttle() {
	const wait = lastRequestAt + GAP_MS - Date.now();
	if (wait > 0) await sleep(wait);
	lastRequestAt = Date.now();
}

function retryAfterMs(res) {
	const h = res.headers.get('retry-after');
	if (!h) return 0;
	const s = Number(h);
	if (!isNaN(s)) return s * 1000;
	const t = Date.parse(h) - Date.now();
	return t > 0 ? t : 0;
}

// Some captures are stored gzip-encoded twice; fetch() undoes one layer, this undoes the other.
function decodeBody(buf) {
	if (buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
		try { return zlib.gunzipSync(buf); } catch { return buf; }
	}
	return buf;
}

// Fetch with throttle + retries. Returns { ok, status, url, headers, buf } or throws after
// the last retry on network errors. 4xx other than 429 is returned (not retried).
// `expect` ('json' | 'xml') makes a 200 that doesn't look like that format retryable.
async function politeFetch(url, opts = {}) {
	const { expect = null, method = 'GET', retries = BACKOFF_MS.length, timeout = TIMEOUT_MS } = opts;
	for (let attempt = 0; ; attempt++) {
		await throttle();
		let res, buf, err = null;
		try {
			const signal = AbortSignal.timeout(timeout);
			res = await fetch(url, { method, redirect: 'follow', headers: { 'User-Agent': USER_AGENT }, signal });
			buf = method === 'HEAD' ? Buffer.alloc(0) : decodeBody(Buffer.from(await res.arrayBuffer()));
		} catch (e) {
			err = e;
			res = undefined;
		}

		let retryable = false;
		let reason = '';
		if (err) {
			retryable = true;
			reason = err.name === 'TimeoutError' ? `no response in ${Math.round(timeout / 1000)}s` : (err.cause?.code || err.message);
		}
		else if (res.status === 429 || res.status >= 500) { retryable = true; reason = `HTTP ${res.status}`; }
		else if (res.ok && expect && !looksLike(buf, expect)) { retryable = true; reason = `not ${expect} (archive offline page?)`; }

		if (!retryable) {
			return { ok: res.ok, status: res.status, url: res.url, headers: res.headers, buf };
		}
		if (attempt >= retries) {
			if (err) throw new Error(`${reason} after ${attempt + 1} attempts: ${url}`);
			return { ok: false, status: res.status, url: res.url, headers: res.headers, buf, reason };
		}
		const wait = Math.max(BACKOFF_MS[attempt] || BACKOFF_MS[BACKOFF_MS.length - 1], res ? retryAfterMs(res) : 0);
		log(`  ${reason} — retrying in ${Math.round(wait / 1000)}s (${attempt + 1}/${retries}): ${url}`);
		await sleep(wait);
	}
}

function looksLike(buf, kind) {
	const head = buf.subarray(0, 512).toString('utf8').trimStart();
	if (kind === 'json') return head.startsWith('[') || head.startsWith('{') || head === '';
	if (kind === 'xml') return head.startsWith('<?xml') || /^<(rss|feed)\b/.test(head);
	return true;
}

// CDX query. `params` is an object of query params; filter can be an array.
// Returns an array of row objects keyed by the header row.
async function cdx(params) {
	const rows = await cdxJson(params);
	if (!rows.length) return [];
	const [header, ...data] = rows;
	return data.map((row) => Object.fromEntries(header.map((h, i) => [h, row[i]])));
}

// Same as cdx(), one CDX index page at a time. A site-wide query on a large site can take
// longer than the archive's own 60s gateway limit as one request; each page is a small
// slice of the index and answers well within it. With collapse: 'urlkey', a URL whose
// captures straddle two pages appears on both, so rows are de-duplicated here (pages come
// in urlkey then timestamp order, so the first row kept is that URL's earliest capture).
async function cdxPaged(params) {
	// The page count depends only on url / from / to; with fl set it comes back as [null, …].
	const { fl: _fl, filter: _filter, collapse: _collapse, ...range } = params;
	const count = await cdxJson({ ...range, showNumPages: 'true' }); // [["numpages"], ["88"]]
	const pages = Number(count[1]?.[0]) || 0;
	const dedupe = params.collapse === 'urlkey';
	const fl = params.fl ? params.fl.split(',') : null;
	const addKey = dedupe && fl && !fl.includes('urlkey');
	const query = addKey ? { ...params, fl: [...fl, 'urlkey'].join(',') } : params;
	const out = [];
	const seen = new Set();
	for (let page = 0; page < pages; page++) {
		if (pages > 1) log(`  page ${page + 1}/${pages}`);
		for (const row of await cdx({ ...query, page })) {
			if (dedupe) {
				if (seen.has(row.urlkey)) continue;
				seen.add(row.urlkey);
				if (addKey) delete row.urlkey;
			}
			out.push(row);
		}
	}
	return out;
}

async function cdxJson(params) {
	const qs = new URLSearchParams();
	qs.set('output', 'json');
	for (const [k, v] of Object.entries(params)) {
		if (v === undefined || v === null || v === '') continue;
		for (const item of Array.isArray(v) ? v : [v]) qs.append(k, String(item));
	}
	const url = 'https://web.archive.org/cdx/search/cdx?' + qs.toString();
	const r = await politeFetch(url, { expect: 'json' });
	if (!r.ok) throw new Error(`CDX query failed (HTTP ${r.status}${r.reason ? ', ' + r.reason : ''}): ${url}`);
	const text = r.buf.toString('utf8').trim();
	return text ? JSON.parse(text) : [];
}

// Wayback URL for a capture. flag: 'id_' (raw original bytes) or 'im_' (image).
function captureUrl(timestamp, flag, originalUrl) {
	return `https://web.archive.org/web/${timestamp}${flag}/${originalUrl}`;
}

// web.archive.org/web/<ts>[flag]/<original> → { timestamp, original }, else null.
function parseCaptureUrl(u) {
	const m = /^https?:\/\/web\.archive\.org\/web\/(\d{1,14})(?:[a-z]{2}_)?\/(.+)$/i.exec(u || '');
	if (!m) return null;
	let original = m[2];
	if (/^https?:\/[^/]/i.test(original)) original = original.replace(/^(https?:)\//i, '$1//');
	if (!/^https?:\/\//i.test(original)) original = 'http://' + original;
	return { timestamp: m[1], original };
}

// YYYYMMDD (or any prefix of a 14-digit timestamp) → padded end-of-period timestamp.
function cutoffTimestamp(to) {
	if (!to) return '';
	if (!/^\d{4,14}$/.test(to)) throw new Error(`--to must be digits like YYYYMMDD, got "${to}"`);
	return (to + '1231235959'.slice(to.length - 4)).slice(0, 14);
}

// A snapshot date (YYYY, YYYYMM, YYYYMMDD … up to 14 digits) as a full 14-digit timestamp,
// filling the missing part with the start of that year / month / day.
function fullTimestamp(ts) {
	if (!/^\d{4,14}$/.test(ts || '')) throw new Error(`a snapshot date must be digits like YYYYMMDD, got "${ts}"`);
	return (ts + '00000101000000'.slice(ts.length)).slice(0, 14);
}

function timestampMs(ts) {
	const t = fullTimestamp(ts);
	return Date.UTC(+t.slice(0, 4), +t.slice(4, 6) - 1, +t.slice(6, 8), +t.slice(8, 10), +t.slice(10, 12), +t.slice(12, 14));
}

function msTimestamp(ms) {
	return new Date(ms).toISOString().replace(/\D/g, '').slice(0, 14);
}

// Captures within ±days of the snapshot date, as CDX from/to bounds. cutoff (--to) still caps the end.
function snapshotWindow(at, days, cutoff) {
	const ms = timestampMs(at);
	const span = days * 86400e3;
	let to = msTimestamp(ms + span);
	if (cutoff && cutoff < to) to = cutoff;
	return { from: msTimestamp(ms - span), to };
}

function inWindow(ts, win) {
	const t = fullTimestamp(ts);
	return t >= win.from && t <= win.to;
}

// Sort CDX rows by closeness to the snapshot date (ties: the earlier capture first).
function byNearness(at) {
	const ms = timestampMs(at);
	return (a, b) => (Math.abs(timestampMs(a.timestamp) - ms) - Math.abs(timestampMs(b.timestamp) - ms)) || a.timestamp.localeCompare(b.timestamp);
}

// A Wayback snapshot link (web.archive.org/web/<ts>/<url>) → { root, at, original }, else null.
function parseSnapshotLink(u) {
	const cap = parseCaptureUrl(/^web\.archive\.org\//i.test(u || '') ? 'https://' + u : u);
	if (!cap) return null;
	let original;
	try { original = new URL(cap.original); } catch { return null; }
	return { root: original.origin + '/', at: cap.timestamp, original: cap.original };
}

function dayLabel(ts) {
	const t = fullTimestamp(ts);
	return `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}`;
}

module.exports = { politeFetch, cdx, cdxPaged, captureUrl, parseCaptureUrl, cutoffTimestamp, sleep, log, GAP_MS,
	fullTimestamp, timestampMs, snapshotWindow, inWindow, byNearness, parseSnapshotLink, dayLabel };
