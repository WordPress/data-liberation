#!/usr/bin/env node
'use strict';

// Discover a WordPress blog's posts in the Internet Archive.
//
// Usage: node discover.js <site-root> [--to YYYYMMDD] [--work-dir output/wayback-blog]
//                         [--all-feeds] [--extra-urls file.txt] [--postname] [--no-listings] [--no-pages]
//                         [--at YYYYMMDD[hhmmss]] [--within days]
//
// --at: a snapshot date. The feed, listing pages and home page are read from the capture
// closest to it (before or after) instead of the newest / first one. --within <days>: only
// captures within that many days of --at, before or after, are used for content. Posts that existed
// by the end of the window (first captured by then, or dated by then in the permalink or the
// feed) are still listed, so the ones with no capture in the window show up as held; later
// ones are left out. The feed capture closest to --at is read for that list only.
//
// 1. CDX lists every captured HTML URL on the domain (200s only, one row per URL, up to
//    the cutoff). URLs shaped like WordPress post permalinks are kept:
//    /YYYY/MM/DD/slug/, /YYYY/MM/slug/, /?p=ID. Feeds, pages, archives, attachment pages
//    and query-string variants are dropped (counted in the summary).
// 2. The latest archived /feed/ on or before the cutoff is fetched (--all-feeds: every
//    distinct feed capture, merged, newest wins). Feed items confirm dates / authors /
//    categories, and are the body source of last resort.
// 3. Feed items with no post capture are listed as "feed only". Feed links in any URL shape
//    (e.g. /%postname%/ permalinks) are kept when CDX has them.
// 4. /%postname%/ blogs (most feed links are /slug/, or --postname): every other captured
//    /slug/ URL is kept too, as kind "candidate". Pages share that shape, so extract-post.js
//    checks each capture's body class and skips pages (status "not-post").
//
// 5. Listing pages (home, /page/N/, date / category / tag / author archives) are fetched
//    once each and every post on them is added — they reach posts whose own page was never
//    captured. Full posts shown there are saved to listings.json as a body source of last
//    resort for extract-post.js. --no-listings skips this step (one fetch per listing page).
//
// 6. Pages: other captured URLs shaped like page paths (/about/, /parent/child/) are listed as
//    page candidates; extract-post.js builds the ones whose capture is a WordPress page and
//    skips the rest. The newest home-page capture gives the site menu (its order becomes the
//    pages' menu order) and tells whether the front page was a static page. --no-pages skips
//    this.
//
// Writes <work-dir>/discovery.json, <work-dir>/feed.json, <work-dir>/posts.txt (one URL
// per line, every discovered post; trim it to choose which posts to build)
// and <work-dir>/pages.txt (page candidates).

const fs = require('fs');
const path = require('path');
const { cdx, cdxPaged, politeFetch, captureUrl, parseCaptureUrl, cutoffTimestamp, fullTimestamp, snapshotWindow, inWindow, byNearness, dayLabel, log } = require('./lib/wayback');
const { classifyUrl, pageKey, parseFeed, parseListing, bareHost, normPathSegment, singleSegment, parseDoc, pageType, navMenu, NOT_POST_SEGMENTS } = require('./lib/wp');

// A URL shaped like a WordPress page path: /about/, /parent/child/ (up to 3 levels), not a
// post permalink, archive, feed, file or WordPress system path. '' otherwise, else the path.
function pagePath(u, host) {
	let url;
	try { url = new URL(u); } catch { return ''; }
	if (bareHost(url.host) !== host || url.search) return '';
	const p = url.pathname.replace(/\/{2,}/g, '/');
	const segs = p.split('/').filter(Boolean);
	if (!segs.length || segs.length > 3) return '';
	if (segs.some((g) => g.includes('.') || /^(wp-|xmlrpc)/i.test(g))) return '';
	if (NOT_POST_SEGMENTS.has(segs[0].toLowerCase()) || /^(category|tag|author|\d{4})$/i.test(segs[0])) return '';
	if (segs.some((g) => /^(feed|page|comment-page-\d+|trackback|embed|amp)$/i.test(g))) return '';
	const c = classifyUrl(u, host);
	if (c.keep || c.reason !== 'not a post permalink') return '';
	return '/' + segs.map(normPathSegment).join('/') + '/';
}

function parseArgs(argv) {
	const args = { root: null, to: '', workDir: 'output/wayback-blog', allFeeds: false, extraUrls: null, postname: false, listings: true, pages: true, at: '', within: null };
	const rest = argv.slice(2);
	for (let i = 0; i < rest.length; i++) {
		const a = rest[i];
		if (a === '--to') { args.to = rest[++i]; continue; }
		if (a === '--work-dir') { args.workDir = rest[++i]; continue; }
		if (a === '--all-feeds') { args.allFeeds = true; continue; }
		if (a === '--postname') { args.postname = true; continue; }
		if (a === '--no-listings') { args.listings = false; continue; }
		if (a === '--no-pages') { args.pages = false; continue; }
		if (a === '--extra-urls') { args.extraUrls = rest[++i]; continue; }
		if (a === '--at') { args.at = rest[++i]; continue; }
		if (a === '--within') { args.within = parseInt(rest[++i], 10); continue; }
		if (a === '-h' || a === '--help') { args.help = true; continue; }
		if (!args.root) { args.root = a; continue; }
	}
	return args;
}

async function fetchFeeds(host, cutoff, all, at, win) {
	let rows = [];
	for (const feedPath of [`${host}/feed/`, `${host}/feed`, `${host}/?feed=rss2`]) {
		rows = await cdx({ url: feedPath, filter: 'statuscode:200', from: win ? win.from : '', to: win ? win.to : cutoff, fl: 'timestamp,original,digest' });
		if (rows.length) break;
	}
	// Newest first, or closest to the snapshot date first.
	rows.sort(at ? byNearness(at) : (a, b) => b.timestamp.localeCompare(a.timestamp));
	// One fetch per distinct content.
	const seen = new Set();
	rows = rows.filter((r) => !seen.has(r.digest) && seen.add(r.digest));

	const captures = [];
	const items = new Map();
	let channel = null;
	for (const row of rows) {
		const r = await politeFetch(captureUrl(row.timestamp, 'id_', row.original), { expect: 'xml' });
		if (!r.ok) { log(`  feed capture ${row.timestamp}: HTTP ${r.status}, trying another`); continue; }
		const feed = parseFeed(r.buf.toString('utf8'));
		if (!feed || !feed.items.length) { log(`  feed capture ${row.timestamp}: no items, trying another`); continue; }
		captures.push({ timestamp: row.timestamp, url: row.original, items: feed.items.length });
		if (!channel) channel = { title: feed.title, link: feed.link };
		for (const it of feed.items) {
			const key = pageKey(it.link);
			if (!items.has(key)) items.set(key, { ...it, feedCapture: row.timestamp });
		}
		if (!all) break;
	}
	return { captures, channel, items: [...items.values()] };
}

function postDate(p) {
	if (p.feedDate) return p.feedDate.slice(0, 10);
	if (p.listingDate) return p.listingDate.slice(0, 10);
	if (p.year) return `${p.year}-${p.month}-${p.day || '00'}`;
	return '';
}

async function main() {
	const args = parseArgs(process.argv);
	if (!args.root || args.help) {
		process.stderr.write('Usage: node discover.js <site-root> [--to YYYYMMDD] [--work-dir dir] [--all-feeds] [--extra-urls file] [--at YYYYMMDD] [--within days]\n');
		process.exit(args.help ? 0 : 2);
	}
	const rootUrl = new URL(/^https?:\/\//.test(args.root) ? args.root : 'https://' + args.root);
	const host = bareHost(rootUrl.host);
	const cutoff = cutoffTimestamp(args.to);
	if (args.within !== null && !args.at) throw new Error('--within needs a snapshot date (--at, or a snapshot link)');
	if (args.within !== null && !(args.within > 0)) throw new Error('--within must be a number of days above 0');
	const at = args.at ? fullTimestamp(args.at) : '';
	const win = args.within ? snapshotWindow(at, args.within, cutoff) : null;
	fs.mkdirSync(args.workDir, { recursive: true });
	if (at) log(win ? `Within ${args.within} days of ${dayLabel(at)}: only captures from ${dayLabel(win.from)} to ${dayLabel(win.to)}.` : `Snapshot date ${dayLabel(at)}: captures closest to it are used first.`);

	// One row per URL (its first capture).
	log(`CDX: listing captured HTML on ${host}${cutoff ? ' up to ' + cutoff : ''} …`);
	let rows = await cdxPaged({
		url: `${host}/*`, filter: ['statuscode:200', 'mimetype:text/html'],
		collapse: 'urlkey', to: cutoff, fl: 'original,timestamp',
	});
	log(`  ${rows.length} distinct URLs captured`);
	// --within: leave out URLs that didn't exist yet (first captured after the window,
	// and no permalink date on or before its end).
	const lateLeftOut = { urls: 0, feed: 0 };
	if (win) {
		const end = win.to.slice(0, 8);
		rows = rows.filter((r) => {
			if (r.timestamp <= win.to) return true;
			const c = classifyUrl(r.original, host);
			if (c.keep && c.year && `${c.year}${c.month || '01'}${c.day || '01'}` <= end) return true;
			lateLeftOut.urls++;
			return false;
		});
		if (lateLeftOut.urls) log(`  ${lateLeftOut.urls} first archived after ${dayLabel(win.to)}: left out (--within ${args.within})`);
	}

	// Every captured page, keyed by pageKey, so feed links can match non-date permalinks too.
	const captured = new Map();
	for (const r of rows) {
		const key = pageKey(r.original);
		if (!captured.has(key)) captured.set(key, r);
	}

	const posts = new Map();
	const dropped = {};
	const droppedSamples = {};
	for (const r of rows) {
		const c = classifyUrl(r.original, host);
		if (!c.keep) {
			dropped[c.reason] = (dropped[c.reason] || 0) + 1;
			(droppedSamples[c.reason] = droppedSamples[c.reason] || []).length < 5 && droppedSamples[c.reason].push(r.original);
			continue;
		}
		const key = pageKey(r.original);
		if (posts.has(key)) continue;
		posts.set(key, {
			url: r.original, slug: c.slug, kind: c.kind, id: c.id || '',
			year: c.year || '', month: c.month || '', day: c.day || '',
			captured: true, firstCapture: r.timestamp, inFeed: false, feedDate: '', title: '',
		});
	}

	log('Feed: looking for archived /feed/ …');
	// --within: the feed capture closest to --at, any time, only to list the posts that
	// existed by the window's end; extract-post.js never takes post text from it in that mode.
	const feed = await fetchFeeds(host, cutoff, args.allFeeds, at, null);
	if (win) {
		const end = win.to.slice(0, 8);
		const before = feed.items.length;
		feed.items = feed.items.filter((it) => !it.date || it.date.slice(0, 10).replace(/-/g, '') <= end);
		lateLeftOut.feed = before - feed.items.length;
		if (lateLeftOut.feed) log(`  ${lateLeftOut.feed} feed item(s) dated after ${dayLabel(win.to)}: left out (--within ${args.within})`);
	}
	if (!feed.captures.length) log('  no usable feed capture found');
	else log(`  ${feed.captures.length} feed capture(s) used, ${feed.items.length} distinct items`);

	// ?p=ID guid → feed item, for sites that serve plain permalinks.
	const byGuid = new Map();
	for (const it of feed.items) {
		const m = /[?&]p=(\d+)/.exec(it.guid || '');
		if (m) byGuid.set(m[1], it);
	}

	for (const it of feed.items) {
		const key = pageKey(it.link);
		let post = posts.get(key);
		if (!post) {
			const m = /[?&]p=(\d+)/.exec(it.guid || '');
			if (m) {
				for (const [k, p] of posts) {
					if (p.kind === 'p' && p.id === m[1]) { post = p; posts.delete(k); posts.set(key, p); break; }
				}
			}
		}
		if (!post) {
			const c = classifyUrl(it.link, host);
			const cap = captured.get(key);
			post = {
				url: it.link, slug: c.keep ? c.slug : '', kind: c.keep ? c.kind : 'feed-link',
				id: '', year: c.year || '', month: c.month || '', day: c.day || '',
				captured: !!cap, firstCapture: cap ? cap.timestamp : '', inFeed: false, feedDate: '', title: '',
			};
			if (!post.slug) {
				try { post.slug = normPathSegment(new URL(it.link).pathname.split('/').filter(Boolean).pop() || ''); } catch {}
			}
			posts.set(key, post);
		}
		post.inFeed = true;
		post.feedDate = it.date;
		post.title = it.title;
		if (post.kind === 'p' && post.id && byGuid.has(post.id)) post.title = byGuid.get(post.id).title;
	}

	// /%postname%/ blogs: posts look like pages (/slug/), so keep every captured /slug/ URL
	// as a candidate; extract-post.js drops the ones that turn out to be pages.
	const feedSlugLinks = feed.items.filter((it) => singleSegment(it.link, host)).length;
	const postnameMode = args.postname || (feed.items.length > 0 && feedSlugLinks * 2 >= feed.items.length);
	let candidates = 0;
	if (postnameMode) {
		for (const r of rows) {
			const seg = singleSegment(r.original, host);
			const key = pageKey(r.original);
			if (!seg) continue;
			const c = classifyUrl(r.original, host);
			if (c.keep) continue;
			// Counted as dropped above; a /slug/ URL is now kept (or is a duplicate of one kept).
			dropped[c.reason]--;
			if (!dropped[c.reason]) delete dropped[c.reason];
			if (droppedSamples[c.reason]) droppedSamples[c.reason] = droppedSamples[c.reason].filter((u) => u !== r.original);
			if (posts.has(key)) continue;
			posts.set(key, {
				url: r.original, slug: normPathSegment(seg), kind: 'candidate', id: '', year: '', month: '', day: '',
				captured: true, firstCapture: r.timestamp, inFeed: false, feedDate: '', title: '',
			});
			candidates++;
		}
		log(`/%postname%/ permalinks${args.postname ? ' (--postname)' : ' (from the feed links)'}: ${candidates} more captured /slug/ URLs kept as candidates (pages among them are built as pages)`);
	}

	// Listing pages: every post they show is a post, captured or not.
	const listingPosts = {};
	const listingPages = [];
	if (args.listings) {
		const listingRows = rows.filter((r) => {
			let p;
			try { p = new URL(r.original).pathname; } catch { return false; }
			if (p === '/' || p === '/index.php') return true;
			const c = classifyUrl(r.original, host);
			return !c.keep && c.reason === 'archive' && !/\/feed\/?$/.test(p);
		});
		const seenPages = new Set();
		if (listingRows.length) log(`Listings: reading ${listingRows.length} captured listing pages (home, archives, categories) …`);
		for (const r of listingRows) {
			const pk = pageKey(r.original);
			if (seenPages.has(pk)) continue;
			seenPages.add(pk);
			// With a snapshot date, the archive serves the capture closest to it.
			let res;
			try { res = await politeFetch(captureUrl(at || r.timestamp, 'id_', r.original)); } catch (e) { log(`  ${r.original}: ${e.message.slice(0, 80)}`); listingPages.push({ url: r.original, timestamp: r.timestamp, error: e.message }); continue; }
			if (!res.ok) { listingPages.push({ url: r.original, timestamp: r.timestamp, error: `HTTP ${res.status}` }); continue; }
			const ts = (at && (parseCaptureUrl(res.url) || {}).timestamp) || r.timestamp;
			if (win && !inWindow(ts, win)) { listingPages.push({ url: r.original, timestamp: ts, error: 'closest capture is outside the snapshot window' }); continue; }
			const found = parseListing(res.buf.toString('utf8'), r.original, host);
			listingPages.push({ url: r.original, timestamp: ts, posts: found.length });
			for (const it of found) {
				const key = pageKey(it.url);
				const prev = listingPosts[key];
				// Keep one copy per post, preferring a full one.
				if (!prev || (!prev.full && it.full)) listingPosts[key] = { ...it, listing: r.original, listingTimestamp: ts };
			}
		}
		let added = 0;
		for (const [key, it] of Object.entries(listingPosts)) {
			const post = posts.get(key);
			if (post) {
				post.inListing = true;
				if (!post.feedDate && !post.listingDate) post.listingDate = it.date;
				if (post.kind === 'candidate') post.kind = 'postname'; // a listing page shows it, so it's a post
				if (!post.title) post.title = it.title;
				continue;
			}
			const c = classifyUrl(it.url, host);
			const seg = singleSegment(it.url, host);
			const cap = captured.get(key);
			posts.set(key, {
				url: it.url, slug: c.keep ? c.slug : normPathSegment(seg || it.url.split('/').filter(Boolean).pop() || ''),
				kind: c.keep ? c.kind : 'listing', id: c.id || '', year: c.year || '', month: c.month || '', day: c.day || '',
				captured: !!cap, firstCapture: cap ? cap.timestamp : '', inFeed: false, feedDate: '', title: it.title,
				inListing: true, listingDate: it.date,
			});
			added++;
		}
		const full = Object.values(listingPosts).filter((it) => it.full).length;
		log(`  ${Object.keys(listingPosts).length} posts shown on listing pages (${full} in full); ${added} not found any other way`);
		fs.writeFileSync(path.join(args.workDir, 'listings.json'), JSON.stringify({ pages: listingPages, posts: listingPosts }, null, 2) + '\n');
	}

	if (args.extraUrls) {
		for (const line of fs.readFileSync(args.extraUrls, 'utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
			const key = pageKey(line);
			if (posts.has(key)) continue;
			const c = classifyUrl(line, host);
			const cap = captured.get(key);
			posts.set(key, {
				url: line, slug: c.slug || '', kind: 'manual', id: c.id || '', year: c.year || '', month: c.month || '', day: c.day || '',
				captured: !!cap, firstCapture: cap ? cap.timestamp : '', inFeed: false, feedDate: '', title: '',
			});
		}
	}

	// Pages: the newest home-page capture gives the menu and whether the front page is a page.
	const pages = new Map();
	let menu = [];
	let home = null;
	if (args.pages) {
		log(`Pages: reading the ${at ? 'home-page capture closest to the snapshot date' : 'newest home-page capture'} (menu, static front page) …`);
		try {
			const homeRows = (await cdx({ url: host + '/', filter: ['statuscode:200', 'mimetype:text/html'], from: win ? win.from : '', to: win ? win.to : cutoff, fl: 'timestamp,original' }))
				.sort(at ? byNearness(at) : (a, b) => b.timestamp.localeCompare(a.timestamp));
			for (const r of homeRows.slice(0, 3)) {
				const res = await politeFetch(captureUrl(r.timestamp, 'id_', r.original));
				if (!res.ok) continue;
				const doc = parseDoc(res.buf.toString('utf8'));
				menu = navMenu(doc, r.original);
				home = { url: r.original, timestamp: r.timestamp, staticPage: pageType(doc) === 'page' };
				break;
			}
		} catch (e) { log(`  home page: ${e.message.slice(0, 80)}`); }
		const menuTitle = new Map(menu.map((it) => [pageKey(it.url), it.title]));
		if (home && home.staticPage) {
			pages.set(pageKey(home.url), { url: home.url, slug: '', path: '/', home: true, captured: true, firstCapture: home.timestamp, title: menuTitle.get(pageKey(home.url)) || 'Home' });
		}
		for (const r of rows) {
			const key = pageKey(r.original);
			if (posts.has(key) || pages.has(key)) continue;
			const p = pagePath(r.original, host);
			if (!p) continue;
			pages.set(key, { url: r.original, slug: p.split('/').filter(Boolean).pop(), path: p, home: false, captured: true, firstCapture: r.timestamp, title: menuTitle.get(key) || '' });
			// Counted as dropped above; it is listed as a page candidate now.
			const c = classifyUrl(r.original, host);
			if (dropped[c.reason]) { dropped[c.reason]--; if (!dropped[c.reason]) delete dropped[c.reason]; }
		}
		// /%postname%/ candidates in the menu are almost surely pages: list them as pages
		// (the capture still decides; a post found there is built as a post).
		for (const [key, p] of [...posts]) {
			if (p.kind !== 'candidate' || !menuTitle.has(key)) continue;
			posts.delete(key);
			candidates--;
			pages.set(key, { url: p.url, slug: p.slug, path: pagePath(p.url, host) || '/' + p.slug + '/', home: false, captured: true, firstCapture: p.firstCapture, title: menuTitle.get(key) });
		}
		const notCaptured = menu.filter((it) => { try { return bareHost(new URL(it.url).host) === host && !captured.has(pageKey(it.url)); } catch { return false; } });
		log(`  ${pages.size} page candidates${home ? `; front page: ${home.staticPage ? 'a static page' : 'the blog'}` : '; no home-page capture'}; menu: ${menu.length} items${notCaptured.length ? `, ${notCaptured.length} never archived` : ''}`);
	}
	const pageList = [...pages.values()].sort((a, b) => (b.home - a.home) || a.path.localeCompare(b.path));

	const list = [...posts.values()].sort((a, b) => postDate(a).localeCompare(postDate(b)) || a.url.localeCompare(b.url));

	const discovery = {
		root: rootUrl.origin + '/', host, to: args.to || '', cutoff, at, within: win ? args.within : null, snapshotWindow: win, lateLeftOut: win ? lateLeftOut : null, postnameMode, candidates,
		feed: { captures: feed.captures, items: feed.items.length },
		posts: list.map(({ url, slug, kind, id, captured, firstCapture, inFeed, inListing, feedDate, listingDate, title }) =>
			({ url, slug, kind, id, captured, firstCapture, inFeed, inListing: !!inListing, date: feedDate || listingDate || '', title })),
		dropped, droppedSamples,
		pages: pageList.map(({ url, slug, path: p, home: h, captured: cap, firstCapture, title }) => ({ url, slug, path: p, home: h, captured: cap, firstCapture, title })),
		menu, home,
	};
	fs.writeFileSync(path.join(args.workDir, 'discovery.json'), JSON.stringify(discovery, null, 2) + '\n');
	fs.writeFileSync(path.join(args.workDir, 'feed.json'), JSON.stringify({ root: discovery.root, channel: feed.channel, captures: feed.captures, items: feed.items }, null, 2) + '\n');
	fs.writeFileSync(path.join(args.workDir, 'posts.txt'), list.map((p) => p.url).join('\n') + (list.length ? '\n' : ''));
	fs.writeFileSync(path.join(args.workDir, 'pages.txt'), pageList.map((p) => p.url).join('\n') + (pageList.length ? '\n' : ''));

	// Human summary on stdout.
	const out = [];
	const nCaptured = list.filter((p) => p.captured).length;
	const nFeedOnly = list.filter((p) => !p.captured && p.inFeed).length;
	const nListingOnly = list.filter((p) => !p.captured && !p.inFeed && p.inListing).length;
	const nCheck = list.filter((p) => p.kind === 'candidate').length;
	out.push(`Discovered ${list.length} posts on ${host} (${nCaptured} with archived post pages, ${nFeedOnly} feed only, ${nListingOnly} listing only${nCheck ? `; ${nCheck} [check]: /slug/ URLs that may be pages, sorted out at extraction` : ''}).`);
	if (win) out.push(`Within ${args.within} days of ${dayLabel(at)}: only captures from ${dayLabel(win.from)} to ${dayLabel(win.to)}.`);
	else if (at) out.push(`Snapshot date ${dayLabel(at)}: captures closest to it are used first.`);
	out.push(`Feed: ${feed.captures.length ? feed.captures.map((c) => `${c.timestamp} (${c.items} items)`).join(', ') : 'none archived'}`);
	out.push('');
	list.forEach((p, i) => {
		const tag = p.kind === 'candidate' ? '  [check: post or page]' : p.captured ? '' : p.inFeed ? '  [feed only]' : p.inListing ? '  [listing only]' : '';
		out.push(`  ${String(i + 1).padStart(3)}. ${postDate(p) || '????-??-??'}  ${p.slug || p.url}${p.kind === 'p' ? `  (?p=${p.id})` : ''}${tag}`);
	});
	if (pageList.length) {
		out.push('');
		out.push(`Page candidates (${pageList.length}; built when the capture is a WordPress page, skipped otherwise):`);
		pageList.forEach((p, i) => out.push(`  ${String(list.length + i + 1).padStart(3)}. ${p.home ? '/ (front page)' : p.path}${p.title ? `  "${p.title}"` : ''}`));
	}
	out.push('');
	const droppedTotal = Object.values(dropped).reduce((a, b) => a + b, 0);
	out.push(`Dropped ${droppedTotal} non-post URLs: ${Object.entries(dropped).map(([k, v]) => `${v} ${k}`).join(', ') || 'none'}`);
	out.push(`Wrote ${path.join(args.workDir, 'discovery.json')}, feed.json, posts.txt, pages.txt`);
	process.stdout.write(out.join('\n') + '\n');
}

main().catch((e) => {
	process.stderr.write('Error: ' + (e.stack || e.message) + '\n');
	process.exit(1);
});
