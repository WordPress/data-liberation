#!/usr/bin/env node
'use strict';

// Rebuild WordPress posts from Wayback Machine captures, one JSON file per post in the
// shape lib/build-wxr.js reads.
//
// Usage:
//   node extract-post.js <post-url>   [options]
//   node extract-post.js --list <file> [options]      (one URL per line; sequential)
//
// Options:
//   --work-dir <dir>     default output/wayback-blog. Posts go to <dir>/posts/<slug>.json;
//                        posts with no usable body go to <dir>/posts/_held/<slug>.json
//                        (build-wxr.js skips that folder). Also writes <dir>/report.json and
//                        <dir>/image-cache.json.
//   --to <YYYYMMDD>      last good capture date (cutoff). Default: newest capture.
//   --feed <file>        feed.json from discover.js. Default: <work-dir>/feed.json if present.
//   --root <url>         original site root. Default: discovery.json's root, else the URL's origin.
//   --max-captures <n>   captures to try per post, newest first (default 6).
//   --at <YYYYMMDD>      snapshot date: try the captures closest to it first (before or after).
//                        Default: discovery.json's.
//   --within <days>      only captures within that many days of --at, before or after; the feed
//                        is not used for bodies. Posts with no capture in that window are held.
//                        Default: discovery.json's.
//   --no-check-images    don't look images up in the archive (faster; images left unrewritten).
//   --forms <renderer>   how contact forms are written: jetpack (default, jetpack/contact-form
//                        blocks) or the path to a module of your own (see lib/blocks.js
//                        loadFormRenderer and docs/reference.md).
//   --out <file>         single-URL mode only: write the post JSON here instead.
//
// Per post: the newest capture on or before the cutoff is fetched in id_ form (original
// bytes, no Wayback toolbar). Broken, truncated, non-post or empty captures fall through to
// the next older one. If no capture gives a body (or the post was never captured), the
// feed's <content:encoded> is used when the feed has it. Nothing is written or reworded.
//
// Pages: a capture whose body class marks a static page is built as a page into
// <dir>/pages/ (child pages: <parent>--<slug>.json) with type "page", parentPath, menuOrder
// (its position in the site menu) and front (the static front page). The blog's posts page
// becomes an empty page. Page candidates from discover.js whose capture is neither a post
// nor a page are skipped (status "skipped"). Contact forms become Jetpack forms (or --forms).

const fs = require('fs');
const path = require('path');
const { cdx, politeFetch, captureUrl, parseCaptureUrl, cutoffTimestamp, fullTimestamp, timestampMs, snapshotWindow, byNearness, dayLabel, log } = require('./lib/wayback');
const wp = require('./lib/wp');
const { toBlocks, swapForms, loadFormRenderer } = require('./lib/blocks');
const { spawnSync } = require('child_process');

const VALIDATOR = path.join(__dirname, 'lib', 'validate-blocks.js');

// lib/validate-blocks.js on a block-markup string → [] when clean, else its report lines.
function validateBlocks(markup) {
	if (!markup) return [];
	const r = spawnSync(process.execPath, [VALIDATOR], { input: markup, encoding: 'utf8' });
	if (r.status === 0) return [];
	return (r.stdout + r.stderr).split('\n').map((l) => l.trim()).filter(Boolean);
}

const PARTIAL_RATIO = 0.6; // archive body shorter than 60% of the feed's text = partial

function parseArgs(argv) {
	const args = {
		url: null, list: null, workDir: 'output/wayback-blog', to: '', feed: null, root: null,
		maxCaptures: 6, checkImages: true, out: null, at: '', within: null, forms: null,
	};
	const rest = argv.slice(2);
	for (let i = 0; i < rest.length; i++) {
		const a = rest[i];
		if (a === '--list') { args.list = rest[++i]; continue; }
		if (a === '--work-dir') { args.workDir = rest[++i]; continue; }
		if (a === '--to') { args.to = rest[++i]; continue; }
		if (a === '--feed') { args.feed = rest[++i]; continue; }
		if (a === '--root') { args.root = rest[++i]; continue; }
		if (a === '--max-captures') { args.maxCaptures = Math.max(1, parseInt(rest[++i], 10) || 6); continue; }
		if (a === '--no-check-images') { args.checkImages = false; continue; }
		if (a === '--forms') { args.forms = rest[++i]; continue; }
		if (a === '--out') { args.out = rest[++i]; continue; }
		if (a === '--at') { args.at = rest[++i]; continue; }
		if (a === '--within') { args.within = parseInt(rest[++i], 10); continue; }
		if (a === '-h' || a === '--help') { args.help = true; continue; }
		if (!args.url) { args.url = a; continue; }
	}
	return args;
}

function readJson(file, fallback) {
	try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function decodeHtml(buf, contentType) {
	let charset = /charset=([\w-]+)/i.exec(contentType || '')?.[1];
	if (!charset) charset = /<meta[^>]+charset=["']?([\w-]+)/i.exec(buf.subarray(0, 4096).toString('latin1'))?.[1];
	try { return new TextDecoder((charset || 'utf-8').toLowerCase()).decode(buf); }
	catch { return buf.toString('utf8'); }
}

// ---------------------------------------------------------------------------
// Images

function imageBases(u) {
	let url;
	try { url = new URL(u); } catch { return []; }
	const bare = url.origin + url.pathname;
	const bases = [bare];
	const photon = /^i\d\.wp\.com$/i.exec(url.host);
	if (photon) {
		bases.push('https://' + url.pathname.replace(/^\/+/, ''));
	} else if (/\.(jpe?g|png|gif|webp|avif)$/i.test(url.pathname)) {
		for (const n of [0, 1, 2]) bases.push(`https://i${n}.wp.com/${url.host}${url.pathname}`);
	}
	return [...new Set(bases)];
}

function widthHint(original) {
	try {
		const q = new URL(original).searchParams;
		const v = q.get('w') || q.get('resize') || q.get('fit') || '';
		return parseInt(v, 10) || 0;
	} catch { return 0; }
}

// Bump when the image lookup learns new places to search, so cached "missing" results are retried.
const IMAGE_LOOKUP_VERSION = 4;

const { sizeFamily } = wp;

const escapeRe = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The archived row for the largest size of the same upload (the full-size original first), or null.
async function findOtherSize(original) {
	const fam = sizeFamily(original);
	if (!fam) return null;
	// The site's own host first, then Jetpack's Photon CDN, which often holds the only copy.
	const rows = [];
	let failures = 0;
	const prefixes = [fam.prefix, ...[0, 1, 2].map((n) => `i${n}.wp.com/${fam.prefix}`)];
	for (const prefix of prefixes) {
		try {
			rows.push(...await cdx({ url: prefix, matchType: 'prefix', filter: ['statuscode:200', 'mimetype:image/.*'], fl: 'timestamp,original', collapse: 'urlkey', limit: 200 }));
		} catch (e) { failures++; }
	}
	if (failures === prefixes.length) throw new Error('every size lookup failed');
	const re = new RegExp('/' + escapeRe(fam.stem) + '(?:-e\\d{10,13})?(?:-(\\d+)x(\\d+))?' + escapeRe(fam.ext) + '$', 'i');
	const sized = [];
	for (const r of rows) {
		let p;
		try { p = new URL(r.original).pathname; } catch { continue; }
		const m = re.exec(p);
		if (m) sized.push({ row: r, width: m[1] ? +m[1] : Infinity }); // no -WxH = the full-size original
	}
	if (!sized.length) return null;
	sized.sort((a, b) => b.width - a.width);
	return sized[0].row;
}

// Find an archived copy of an image. Returns { status: 'archived'|'live'|'missing'|'unknown', url, matched }.
// 'unknown' = the archive kept failing; it isn't cached, so a rerun tries again.
async function resolveImage(original, cache) {
	// "missing" results cached by an older version of the lookup are looked up again.
	if (cache[original] && !(cache[original].status === 'missing' && cache[original].lookup !== IMAGE_LOOKUP_VERSION)) return cache[original];
	let result = null;
	let lookupFailed = false;
	for (const base of imageBases(original)) {
		let rows;
		try {
			rows = await cdx({ url: base, matchType: 'prefix', filter: ['statuscode:200', 'mimetype:image/.*'], fl: 'timestamp,original', collapse: 'urlkey', limit: 50 });
		} catch (e) { lookupFailed = true; log(`    image lookup failed (${e.message.slice(0, 60)}…)`); continue; }
		const basePath = new URL(base).pathname;
		rows = rows.filter((r) => { try { return new URL(r.original).pathname === basePath; } catch { return false; } });
		if (!rows.length) continue;
		const exact = rows.find((r) => r.original === original || r.original.replace(/^http:/, 'https:') === original.replace(/^http:/, 'https:'));
		const noQuery = rows.find((r) => !r.original.includes('?'));
		const largest = [...rows].sort((a, b) => widthHint(b.original) - widthHint(a.original))[0];
		const pick = exact || noQuery || largest;
		result = { status: 'archived', url: captureUrl(pick.timestamp, 'im_', pick.original), matched: pick.original };
		break;
	}
	if (!result) {
		try {
			const row = await findOtherSize(original);
			if (row) result = { status: 'archived', url: captureUrl(row.timestamp, 'im_', row.original), matched: row.original, otherSize: true };
		} catch (e) { lookupFailed = true; log(`    image size lookup failed (${e.message.slice(0, 60)}…)`); }
	}
	if (!result) {
		let live = false;
		try {
			const r = await politeFetch(original, { method: 'HEAD', retries: 1 });
			live = r.ok && /^image\//i.test(r.headers.get('content-type') || '');
		} catch {}
		if (live) result = { status: 'live', url: original, matched: original };
		else if (lookupFailed) return { status: 'unknown', url: original, matched: '' };
		else result = { status: 'missing', url: original, matched: '', lookup: IMAGE_LOOKUP_VERSION };
	}
	cache[original] = result;
	return result;
}

// ---------------------------------------------------------------------------
// One post

function findFeedItem(feed, url, id) {
	if (!feed) return null;
	const key = wp.pageKey(url);
	for (const it of feed.items) {
		if (wp.pageKey(it.link) === key) return it;
		if (id && new RegExp(`[?&]p=${id}\\b`).test(it.guid || '')) return it;
	}
	return null;
}

function notSinglePost(doc) {
	const cls = doc.body ? (doc.body.getAttribute('class') || '') : '';
	if (!cls) return false;
	return /\b(home|blog|archive|search|error404|page-template)\b/.test(cls) && !/\bsingle\b/.test(cls);
}

async function extractOne(url, ctx) {
	const { cutoff, at, win, feed, listings, siteOrigin, siteHost, maxCaptures, checkImages, imageCache } = ctx;
	const pageCandidate = ctx.pageCandidates.has(wp.pageKey(url));
	const listing = listings && listings.posts ? listings.posts[wp.pageKey(url)] : null;
	const cls = wp.classifyUrl(url, siteHost);
	const feedItem = findFeedItem(feed, url, cls.id);
	const feedBody = feedItem && feedItem.content ? feedItem.content : '';
	const feedText = feedBody ? wp.bodyText(feedBody) : '';
	const notes = [];

	let rows = [];
	try {
		rows = await cdx({ url, filter: ['statuscode:200', 'mimetype:text/html'], from: win ? win.from : '', to: win ? win.to : cutoff, fl: 'timestamp,original', collapse: 'digest' });
	} catch (e) { notes.push(`capture list failed: ${e.message}`); }
	// Newest first, or closest to the snapshot date first.
	rows.sort(at ? byNearness(at) : (a, b) => b.timestamp.localeCompare(a.timestamp));

	let accepted = null;
	let best = null;
	const tried = [];
	for (const row of rows.slice(0, maxCaptures)) {
		const cap = captureUrl(row.timestamp, 'id_', row.original);
		let r;
		try { r = await politeFetch(cap); } catch (e) { tried.push(`${row.timestamp}: ${e.message}`); continue; }
		if (!r.ok) { tried.push(`${row.timestamp}: HTTP ${r.status}`); continue; }
		const html = decodeHtml(r.buf, r.headers.get('content-type'));
		const finalCap = parseCaptureUrl(r.url) || { timestamp: row.timestamp, original: row.original };
		const doc = wp.parseDoc(html);
		// Static pages are built as pages (/%postname%/ candidates share the /slug/ shape).
		const type = wp.pageType(doc) === 'page' ? 'page' : 'post';
		if (type === 'post' && wp.isPostsPage(doc)) {
			// The page WordPress shows the blog on: an empty page, set as the posts page after import.
			return { postsPage: true, url, nav: wp.navMenu(doc, finalCap.original), capture: captureUrl(finalCap.timestamp, '', finalCap.original), timestamp: finalCap.timestamp };
		}
		if (type === 'post' && notSinglePost(doc)) {
			if (pageCandidate) return { skip: true, url, reason: `neither a post nor a page (body class: ${(doc.body && doc.body.getAttribute('class') || '').slice(0, 80)})` };
			tried.push(`${row.timestamp}: not a single-post page (redirected?)`);
			continue;
		}
		const truncated = !/<\/html\s*>/i.test(html);
		const meta = wp.extractMeta(doc, finalCap.original);
		const raw = wp.findBodyHtml(doc);
		const cleaned = raw ? wp.cleanBody(raw, { base: finalCap.original, siteOrigin }) : null;
		const text = cleaned ? wp.bodyText(cleaned.html) : '';
		const cand = { timestamp: finalCap.timestamp, original: finalCap.original, meta, cleaned, text, truncated, type, nav: type === 'page' ? wp.navMenu(doc, finalCap.original) : [] };
		if (!best || text.length > best.text.length) best = cand;
		const shortVsFeed = feedText && text.length < feedText.length * PARTIAL_RATIO;
		// A page may be all images or a form; it only needs some content.
		const hasContent = text || (type === 'page' && cleaned && cleaned.html);
		if (hasContent && !truncated && !shortVsFeed) { accepted = cand; break; }
		tried.push(`${row.timestamp}: ${!text ? 'empty body' : truncated ? 'truncated HTML' : `body ${text.length} chars vs feed ${feedText.length}`}`);
	}
	// --within with nothing in the window: name the closest capture outside it, so the user can
	// widen --within.
	let nearestDays = null;
	if (!rows.length && win) {
		let near = null;
		try {
			near = (await cdx({ url, filter: ['statuscode:200', 'mimetype:text/html'], to: cutoff, fl: 'timestamp,original', collapse: 'digest' })).sort(byNearness(at))[0] || null;
		} catch {}
		if (near) {
			const diff = (timestampMs(near.timestamp) - timestampMs(at)) / 86400e3;
			nearestDays = Math.ceil(Math.abs(diff)); // rounded up, so --within nearestDays includes it
			notes.push(`no capture between ${dayLabel(win.from)} and ${dayLabel(win.to)} (--within ${ctx.within}); the closest is ${dayLabel(near.timestamp)}, ${nearestDays} days ${diff < 0 ? 'before' : 'after'} the snapshot (--within ${nearestDays} would include it)`);
		} else {
			notes.push('no archived capture of this address at all');
		}
	} else if (!rows.length) notes.push('no archived capture of the post page');
	if (tried.length) notes.push(...tried.map((t) => `capture ${t}`));

	// Body source decision.
	let listingMeta = null;
	let source = 'archive';
	let status = 'ok';
	let cleaned = null;
	if (accepted) {
		cleaned = accepted.cleaned;
	} else if (feedBody && !win) {
		source = 'feed';
		cleaned = wp.cleanBody(feedBody, { base: feedItem.link, siteOrigin });
		notes.push('body taken from the archived feed (no usable post capture)');
	} else if (listing && listing.full) {
		// The post as a listing page (monthly archive, category, home) showed it in full.
		source = 'listing';
		const ldoc = wp.parseDoc(`<!doctype html><html><head></head><body>${listing.html}</body></html>`);
		const raw = wp.findBodyHtml(ldoc);
		cleaned = raw ? wp.cleanBody(raw, { base: listing.listing, siteOrigin }) : null;
		listingMeta = wp.extractMeta(ldoc, listing.url);
		notes.push(`body taken from the listing page ${listing.listing} (capture ${listing.listingTimestamp}), which showed the whole post`);
		if (!cleaned || !wp.bodyText(cleaned.html)) { cleaned = null; status = 'empty'; }
	} else if (best && best.text) {
		cleaned = best.cleaned;
		status = 'partial';
		notes.push(best.truncated ? 'capture HTML is truncated — body may be cut off' : 'body may be incomplete');
	} else {
		status = 'empty';
	}
	if (win && feedBody && !accepted) notes.push(`the archived feed has this post; not used (--within ${ctx.within})`);
	if (feedItem && !feedBody && feedItem.description && status !== 'ok') notes.push('feed only has an excerpt for this post (not used as body)');
	if (listing && !listing.full && status !== 'ok') notes.push(`listing page ${listing.listing} only shows an excerpt (not used as body)`);

	const page = accepted || best;
	const isPage = !!(page && page.type === 'page');
	const m = page && source !== 'listing' ? page.meta : listingMeta || { title: '', date: '', dateModified: '', author: '', featuredImage: '', description: '', canonical: '', categories: [], tags: [] };

	// Title / date / author with fallbacks.
	const title = m.title || (feedItem && feedItem.title) || (listing && listing.title) || '';
	let date = m.date;
	let dateSource = date ? 'page' : '';
	if (!date && feedItem && feedItem.date) { date = feedItem.date; dateSource = 'feed'; }
	if (!date && listing && listing.date) { date = listing.date; dateSource = 'listing'; }
	if (!date && isPage && rows.length) {
		const ts = [ctx.firstCaptures.get(wp.pageKey(url)), ...rows.map((r) => r.timestamp)].filter(Boolean).sort()[0];
		date = `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}T12:00:00Z`;
		dateSource = 'first capture';
		notes.push('the page shows no date: used its first archive capture');
	}
	if (!date && cls.year) { date = `${cls.year}-${cls.month}-${cls.day || '01'}T12:00:00Z`; dateSource = 'permalink'; notes.push('date taken from the permalink (no time of day)'); }
	if (m.date && feedItem && feedItem.date && Math.abs(new Date(m.date) - new Date(feedItem.date)) > 36 * 3600e3) {
		notes.push(`page date ${m.date} differs from feed date ${feedItem.date}`);
	}
	let author = m.author;
	if (!author && feedItem && feedItem.author) { author = feedItem.author; notes.push('author taken from the feed (dc:creator — may be a login name)'); }

	// Slug.
	// Pages: the last path segment; parents come from the path (/parent/child/).
	const segs = new URL(url).pathname.split('/').filter(Boolean);
	const front = isPage && !segs.length;
	let slug = isPage ? (segs.length ? wp.normPathSegment(segs[segs.length - 1]) : wp.slugifyTitle(title) || 'home') : '';
	const parentPath = isPage && segs.length > 1 ? '/' + segs.slice(0, -1).map(wp.normPathSegment).join('/') + '/' : '';
	if (!slug) slug = cls.keep && cls.kind === 'permalink' ? cls.slug : '';
	if (!slug) {
		for (const cand of [page && page.original, m.canonical, feedItem && feedItem.link]) {
			const c = cand ? wp.classifyUrl(cand, siteHost) : null;
			if (c && c.keep && c.kind === 'permalink') { slug = c.slug; break; }
		}
	}
	if (!slug) {
		try { const seg = new URL(url).pathname.split('/').filter(Boolean).pop(); if (seg && !cls.id) slug = wp.normPathSegment(seg); } catch {}
	}
	if (!slug && title) { slug = wp.slugifyTitle(title); notes.push('slug derived from the title (no pretty permalink found)'); }
	if (!slug) slug = cls.id ? `p-${cls.id}` : 'untitled';

	// Categories.
	const feedTerms = feedItem ? feedItem.terms : [];
	const categories = isPage ? [] : m.categories;
	if (!isPage && !categories.length && feedTerms.length) notes.push('no categories on an archived page; feed terms are sorted into categories / tags by build-categories.js');

	// Images.
	let body = cleaned ? cleaned.html : '';
	let featuredImage = m.featuredImage;
	if (!featuredImage && (source === 'feed' || source === 'listing')) notes.push('no featured image (post page never archived)');
	const images = { total: 0, archived: 0, otherSize: [], live: [], missing: [], unknown: [], linksToArchive: 0 };
	if (checkImages) {
		const list = [...new Set([...(cleaned ? cleaned.images : []), ...(featuredImage ? [featuredImage] : [])])];
		images.total = list.length;
		const map = {};
		for (const img of list) {
			const res = await resolveImage(img, imageCache);
			map[img] = res.url;
			if (res.status === 'archived') { images.archived++; if (res.otherSize) images.otherSize.push(`${img} → ${res.matched}`); }
			else if (res.status === 'live') images.live.push(img);
			else if (res.status === 'unknown') images.unknown.push(img);
			else images.missing.push(img);
		}
		if (body) body = wp.applyImageMap(body, map, images);
		if (featuredImage) featuredImage = map[featuredImage] || featuredImage;
	}

	// Block markup. Bodies that already carry block comments are left as they are.
	let htmlBlocks = [];
	let blockSplits = 0;
	let blockIssues = [];
	if (body && !(cleaned && cleaned.keptBlocks)) {
		const b = toBlocks(body);
		body = b.markup;
		htmlBlocks = b.htmlBlocks;
		blockSplits = b.splits;
	}
	if (htmlBlocks.length) notes.push(`${htmlBlocks.length} element(s) kept as core/html (no clean block mapping)`);
	if (blockSplits) notes.push(`${blockSplits} paragraph(s) split around an image or embed`);
	// Contact forms → Jetpack forms (or --forms), mailed to the first mailto: address on the page.
	const fr = ctx.formRenderer;
	const forms = { found: cleaned && cleaned.forms ? cleaned.forms.length : 0, placed: 0, to: '', unmapped: [] };
	// Only a renderer of your own is recorded, so the default report stays as it was; payment
	// forms never reach it.
	if (fr.file && cleaned && cleaned.forms && cleaned.forms.some((f) => !f.payment)) Object.assign(forms, { renderer: fr.file, with: fr.name });
	if (forms.found && body) {
		const mail = /href="mailto:([^"?]+)/i.exec(body);
		forms.to = mail ? decodeURIComponent(mail[1]) : '';
		const r = swapForms(body, cleaned.forms, { to: forms.to, subject: `${wp.bareHost(siteHost)}: contact form`, render: fr.render });
		body = r.markup;
		forms.placed = r.placed;
		if (!fr.file) for (const f of cleaned.forms) for (const fld of f.fields) if (fld.type === 'file') forms.unmapped.push(`file upload "${fld.label}"`);
		forms.payment = cleaned.forms.filter((f) => f.payment).length;
		if (forms.payment) notes.push(`${forms.payment} payment or donation form(s) replaced by a placeholder paragraph: add a payment block by hand`);
		if (r.placed > forms.payment) notes.push(`${r.placed - forms.payment} contact form(s) ${fr.file ? `rebuilt with ${fr.name}` : "rebuilt as Jetpack forms (needs Jetpack's Forms module)"}${forms.to ? `, sent to ${forms.to}` : '; no email address on the page: set the recipient by hand'}`);
		if (r.lost) notes.push(`${r.lost} contact form(s) sat inside other content and were left out: rebuild by hand`);
		if (forms.unmapped.length) notes.push(`form fields with no Jetpack equivalent, left out: ${forms.unmapped.join(', ')}`);
	}
	if (body) blockIssues = validateBlocks(body);
	if (blockIssues.length) notes.push('validate-blocks.js flagged the body: ' + blockIssues.join(' / '));

	const captureTs = source === 'archive' && page ? page.timestamp : '';
	// Menu position: where the page sits in the site's menu on its own capture (0 = not in it).
	const menuIdx = isPage && page.nav ? page.nav.findIndex((it) => wp.pageKey(it.url) === wp.pageKey(url)) : -1;
	const post = {
		...(isPage ? { type: 'page', parentPath, menuOrder: menuIdx + 1, front } : {}),
		url: siteOrigin.replace(/\/$/, '') + new URL(url).pathname + new URL(url).search,
		slug,
		title,
		description: m.description || (feedItem ? wp.bodyText(feedItem.description) : ''),
		date,
		dateModified: m.dateModified || '',
		author,
		featuredImage,
		categories,
		tags: m.tags,
		body,
		_wayback: {
			source, status, capture: captureTs ? captureUrl(captureTs, '', page.original) : '',
			captureTimestamp: captureTs, dateSource, feedTerms, pageTags: m.tags,
			bodyChars: body.length, textChars: cleaned ? wp.bodyText(body).length : 0, feedTextChars: feedText.length,
			keptBlockMarkup: !!(cleaned && cleaned.keptBlocks), linksRewritten: cleaned ? cleaned.links : 0,
			htmlBlocks, blockSplits, blockIssues,
			images, forms, notes, nearestDays,
		},
	};
	return post;
}

// ---------------------------------------------------------------------------

async function main() {
	const args = parseArgs(process.argv);
	if ((!args.url && !args.list) || args.help) {
		process.stderr.write('Usage: node extract-post.js <post-url> | --list <file>  [--work-dir dir] [--to YYYYMMDD] [--feed feed.json] [--root url] [--max-captures n] [--no-check-images] [--forms jetpack|module.js] [--out file]\n');
		process.exit(args.help ? 0 : 2);
	}

	const formRenderer = loadFormRenderer(args.forms);
	const discovery = readJson(path.join(args.workDir, 'discovery.json'), null);
	const feedPath = args.feed || path.join(args.workDir, 'feed.json');
	const feed = readJson(feedPath, null);
	const listings = readJson(path.join(args.workDir, 'listings.json'), null);
	const urls = args.list
		? fs.readFileSync(args.list, 'utf8').split(/\r?\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith('#'))
		: [args.url];
	const rootUrl = new URL(args.root || (discovery && discovery.root) || urls[0]);
	const siteOrigin = rootUrl.origin;
	const cutoff = cutoffTimestamp(args.to || (discovery && discovery.to) || '');
	const atArg = args.at || (discovery && discovery.at) || '';
	const at = atArg ? fullTimestamp(atArg) : '';
	const within = args.within || (discovery && discovery.within) || null;
	if (within && !at) throw new Error('--within needs a snapshot date (--at)');
	const win = within ? snapshotWindow(at, within, cutoff) : null;
	if (win) log(`Within ${within} days of ${dayLabel(at)}: only captures from ${dayLabel(win.from)} to ${dayLabel(win.to)}.`);
	else if (at) log(`Snapshot date ${dayLabel(at)}: closest captures first.`);

	const postsDir = path.join(args.workDir, 'posts');
	const heldDir = path.join(postsDir, '_held');
	fs.mkdirSync(heldDir, { recursive: true });
	const pagesDir = path.join(args.workDir, 'pages');
	const pagesHeldDir = path.join(pagesDir, '_held');
	// Page candidates from discover.js: URLs that are skipped, not retried, when a capture is neither a post nor a page.
	const pageCandidates = new Set(((discovery && discovery.pages) || []).map((p) => wp.pageKey(p.url)));
	const cachePath = path.join(args.workDir, 'image-cache.json');
	const imageCache = args.checkImages ? readJson(cachePath, {}) : {};
	const reportPath = path.join(args.workDir, 'report.json');
	const report = readJson(reportPath, { posts: [] });
	// First capture of each URL (discovery), for pages that show no date.
	const firstCaptures = new Map([...((discovery && discovery.posts) || []), ...((discovery && discovery.pages) || [])].filter((p) => p.firstCapture).map((p) => [wp.pageKey(p.url), p.firstCapture]));
	const ctx = { cutoff, at, win, within, firstCaptures, feed, listings, siteOrigin, siteHost: rootUrl.host, maxCaptures: args.maxCaptures, checkImages: args.checkImages, imageCache, pageCandidates, formRenderer };

	if (!feed) log(`(no feed file at ${feedPath} — feed fallbacks disabled)`);
	const slugsThisRun = new Map();
	let i = 0;
	for (const url of urls) {
		i++;
		let post;
		try {
			post = await extractOne(url, ctx);
		} catch (e) {
			log(`[${i}/${urls.length}] FAILED ${url}: ${e.message}`);
			upsert(report, { url, slug: '', title: '', status: 'error', source: '', notes: [e.message] });
			fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
			continue;
		}
		// A file an earlier run wrote for this URL elsewhere (posts/ vs pages/, held or not) goes.
		const prev = report.posts.find((p) => p.url === url);
		const dropPrev = (keep) => { if (prev && prev.file && prev.file !== keep && fs.existsSync(prev.file)) fs.unlinkSync(prev.file); };
		if (post.skip) {
			dropPrev('');
			upsert(report, { url, slug: '', title: '', status: 'skipped', source: '', notes: [post.reason] });
			fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
			log(`[${i}/${urls.length}] skipped ${url}: ${post.reason}`);
			continue;
		}
		if (post.postsPage) {
			// An empty page: WordPress lists the posts on it once it is set as the posts page.
			const segs = new URL(url).pathname.split('/').filter(Boolean);
			const slug = wp.normPathSegment(segs[segs.length - 1] || 'blog');
			const navItem = post.nav.find((it) => wp.pageKey(it.url) === wp.pageKey(url));
			const title = (navItem && navItem.title) || slug.charAt(0).toUpperCase() + slug.slice(1);
			const ts = post.timestamp;
			const page = {
				type: 'page', parentPath: segs.length > 1 ? '/' + segs.slice(0, -1).join('/') + '/' : '', menuOrder: navItem ? post.nav.indexOf(navItem) + 1 : 0, front: false, postsPage: true,
				url: siteOrigin + new URL(url).pathname, slug, title, description: '',
				date: `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}T12:00:00Z`, dateModified: '', author: '', featuredImage: '', categories: [], tags: [], body: '',
				_wayback: { source: 'archive', status: 'ok', capture: post.capture, notes: ['the blog\'s posts page: left empty; set it as the Posts page in Settings → Reading'] },
			};
			fs.mkdirSync(pagesDir, { recursive: true });
			const f = path.join(pagesDir, safeFileName(slug) + '.json');
			dropPrev(f);
			fs.writeFileSync(f, JSON.stringify(page, null, 2) + '\n');
			upsert(report, { url, slug, title, type: 'page', postsPage: true, file: f, status: 'ok', source: 'archive', capture: post.capture, notes: page._wayback.notes });
			fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
			log(`[${i}/${urls.length}] posts page ${slug} (empty page)`);
			continue;
		}
		const w = post._wayback;
		const isPage = post.type === 'page';
		const slugKey = (isPage ? 'page:' + post.parentPath : 'post:') + post.slug;
		if (slugsThisRun.has(slugKey)) {
			log(`[${i}/${urls.length}] skipped ${url}: same slug as ${slugsThisRun.get(slugKey)}`);
			upsert(report, { url, slug: post.slug, title: post.title, type: isPage ? 'page' : 'post', status: 'duplicate', source: w.source, notes: [`duplicate of ${slugsThisRun.get(slugKey)}`] });
			continue;
		}
		slugsThisRun.set(slugKey, url);

		// Pages: pages/<parent>--<slug>.json, so child pages with the same slug don't collide.
		const base = safeFileName((isPage && post.parentPath ? post.parentPath.replace(/^\/|\/$/g, '').replace(/\//g, '--') + '--' : '') + post.slug) + '.json';
		const [okDir, holdDir] = isPage ? [pagesDir, pagesHeldDir] : [postsDir, heldDir];
		if (isPage) fs.mkdirSync(pagesHeldDir, { recursive: true });
		const file = args.out && !args.list
			? args.out
			: path.join(w.status === 'empty' ? holdDir : okDir, base);
		// A post that moved between posts/ and posts/_held/ (or became a page) must not exist twice.
		for (const other of [path.join(okDir, base), path.join(holdDir, base)]) {
			if (other !== file && fs.existsSync(other)) fs.unlinkSync(other);
		}
		dropPrev(file);
		fs.writeFileSync(file, JSON.stringify(post, null, 2) + '\n');
		if (args.checkImages) fs.writeFileSync(cachePath, JSON.stringify(imageCache, null, 2) + '\n');

		upsert(report, {
			url, slug: post.slug, title: post.title, type: isPage ? 'page' : 'post', file, status: w.status, source: w.source,
			...(isPage ? { parentPath: post.parentPath, menuOrder: post.menuOrder, front: post.front } : {}), forms: w.forms,
			capture: w.capture, dateSource: w.dateSource, textChars: w.textChars, feedTextChars: w.feedTextChars,
			categories: post.categories.map((c) => c.name), feedTerms: w.feedTerms,
			images: w.images, htmlBlocks: w.htmlBlocks, blockIssues: w.blockIssues, notes: w.notes,
			...(w.nearestDays !== null && w.nearestDays !== undefined ? { nearestDays: w.nearestDays } : {}),
		});
		fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');

		const flags = [w.source === 'feed' ? 'feed only' : '', w.status !== 'ok' ? w.status.toUpperCase() : '',
			w.images.missing.length ? `${w.images.missing.length} image(s) missing` : '',
			w.images.unknown.length ? `${w.images.unknown.length} image lookup(s) failed — re-run` : '',
			w.htmlBlocks.length ? `${w.htmlBlocks.length} core/html` : '',
			w.blockIssues.length ? 'BLOCK MARKUP ISSUES' : ''].filter(Boolean).join(', ');
		log(`[${i}/${urls.length}] extracted ${isPage ? 'page ' : ''}${post.slug} (${w.textChars} chars${flags ? '; ' + flags : ''})`);
	}
}

// A slug as a file name on any OS: no characters Windows forbids, no trailing dot or space
// (Windows drops them), and not a name Windows reserves (con, nul, com1…, with any extension).
function safeFileName(slug) {
	const s = slug.replace(/[\/\\:*?"<>|]/g, '-').slice(0, 180).replace(/[. ]+$/, '') || 'untitled';
	return /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(s) ? s + '-' : s;
}

function upsert(report, entry) {
	const idx = report.posts.findIndex((p) => p.url === entry.url);
	if (idx >= 0) report.posts[idx] = entry; else report.posts.push(entry);
}

main().catch((e) => {
	process.stderr.write('Error: ' + (e.stack || e.message) + '\n');
	process.exit(1);
});
