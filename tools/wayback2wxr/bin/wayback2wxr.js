#!/usr/bin/env node
'use strict';

// wayback2wxr: lost WordPress blog → WXR from Internet Archive captures.
// Steps: discover.js → confirm the post list → extract-post.js → build-categories.js →
// lib/build-wxr.js → summary.
//
//   wayback2wxr <root>                    discover, show the post list, ask before building
//                                         (<root>: the old site's address, or a Wayback snapshot
//                                         link web.archive.org/web/<date>/<site>)
//                                         (no terminal: discover, print the list, exit)
//   wayback2wxr <root> --yes              build every discovered post
//   wayback2wxr <root> --select <file>    build only these posts: one number, range (3-7),
//                                         slug or URL per line or comma-separated; # comments
//   wayback2wxr <root> --discover-only    discover, print the list, exit
//
// Options: --to YYYYMMDD, --work-dir dir (output/wayback-<host>), --out file
// (output/wayback-<host>.wxr), --all-feeds, --extra-urls file, --postname, --rediscover,
// --status draft|publish (draft), --site-title t (the feed's title), --description d,
// --include-unconfirmed, --max-captures n, --no-check-images.
// --resume: skip posts already extracted cleanly in this work dir; redo new, failed,
// held, partial ones and ones with missing or unchecked images.
//
// discovery.json in the work dir is reused when the root and --to match, unless
// --rediscover, --all-feeds, --extra-urls or --postname is given.
//
// Listing pages (home, /page/N/, date / category archives) are read during discovery: they
// reach posts whose own page was never captured, and a listing that shows a post in full is
// its body source of last resort. --no-listings skips them (saves one fetch per listing page).
//
// --postname: the blog used /%postname%/ permalinks (/slug/). Every captured /slug/ URL is
// then a candidate; pages among them are built as pages. It switches on by itself when most
// feed links are /slug/.
//
// Pages: captured page addresses (/about/, /parent/child/, a static front page) are listed
// after the posts and go into the same WXR as post_type=page, with the site menu's order and
// their parent pages. Contact forms become Jetpack forms. --no-pages leaves pages out.
//
// --forms <module.js>: write contact forms with a module of your own instead of as Jetpack
// forms (another plugin's block or shortcode). docs/reference.md describes the module.
//
// Snapshot links: the site comes from the link and its date becomes --at.
// --at YYYYMMDD[hhmmss]: use each item's capture closest to this date first (before or after),
// then the others by distance. Without it: the newest capture first.
// --within [days]: only captures within that many days of the snapshot date, before or after
// (default 90): no other captures and no feed for post text. Items that existed then but have no
// capture in that window are held and listed in the summary, with their closest capture; items
// first captured after the window are left out.
//
// --new-url <url>: the site is coming back at another address (new domain). The site's own links
// in the WXR are pointed there (http/https, www. or not, on the old and the new domain); links
// inside archive URLs and links to uploaded files are left alone. Applied on every build, so
// --resume and rebuilds keep it.
//
// --gui: open a page in the browser that does all of the above with a form, a list to tick, a
// progress bar and the result (no <root> needed). It runs this same command in the background.
// --port n (default 4717, or the next free one), --no-open (print the address only).
//
// --version prints the version (package.json).
//
// Exit: 0 = built clean (or discovery only), 2 = built but some posts need attention
// (see summary.md), 1 = failed or nothing to build.

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawnSync } = require('child_process');
const { parseSnapshotLink, fullTimestamp, dayLabel } = require('../lib/wayback');
const { relinkSite } = require('../lib/wp');
const { loadFormRenderer } = require('../lib/blocks');

const TOOL = path.resolve(__dirname, '..');
const DEFAULT_WITHIN = 90; // days either side of the snapshot date, for --within with no number
const BUILD_WXR = path.join(TOOL, 'lib', 'build-wxr.js');
const log = (s = '') => process.stderr.write(s + '\n');

function parseArgs(argv) {
	const a = { root: null, to: '', workDir: null, out: null, yes: false, select: null, discoverOnly: false,
		allFeeds: false, extraUrls: null, postname: false, listings: true, pages: true, resume: false, rediscover: false, status: 'draft', siteTitle: null, description: null,
		includeUnconfirmed: false, maxCaptures: null, checkImages: true, help: false, version: false, at: '', within: null, newUrl: null,
		gui: false, port: 4717, open: true, forms: null };
	const rest = argv.slice(2);
	for (let i = 0; i < rest.length; i++) {
		const v = rest[i];
		if (v === '--to') a.to = rest[++i] || '';
		else if (v === '--work-dir') a.workDir = rest[++i];
		else if (v === '--out') a.out = rest[++i];
		else if (v === '--yes' || v === '-y') a.yes = true;
		else if (v === '--select') a.select = rest[++i];
		else if (v === '--discover-only') a.discoverOnly = true;
		else if (v === '--all-feeds') a.allFeeds = true;
		else if (v === '--extra-urls') a.extraUrls = rest[++i];
		else if (v === '--rediscover') a.rediscover = true;
		else if (v === '--postname') a.postname = true;
		else if (v === '--resume') a.resume = true;
		else if (v === '--no-listings') a.listings = false;
		else if (v === '--no-pages') a.pages = false;
		else if (v === '--status') a.status = rest[++i];
		else if (v === '--site-title') a.siteTitle = rest[++i];
		else if (v === '--description') a.description = rest[++i];
		else if (v === '--include-unconfirmed') a.includeUnconfirmed = true;
		else if (v === '--max-captures') a.maxCaptures = rest[++i];
		else if (v === '--no-check-images') a.checkImages = false;
		else if (v === '--forms') a.forms = rest[++i] || '';
		else if (v === '-h' || v === '--help') a.help = true;
		else if (v === '-v' || v === '--version') a.version = true;
		else if (v === '--at') a.at = rest[++i] || '';
		else if (v === '--new-url') a.newUrl = rest[++i] || '';
		else if (v === '--gui') a.gui = true;
		else if (v === '--port') a.port = parseInt(rest[++i], 10);
		else if (v === '--no-open') a.open = false;
		else if (v === '--within') a.within = /^\d+$/.test(rest[i + 1] || '') ? rest[++i] : String(DEFAULT_WITHIN);
		else if (v.startsWith('-')) throw new Error(`unknown option ${v}`);
		else if (!a.root) a.root = v;
		else throw new Error(`unexpected argument ${v}`);
	}
	return a;
}

function usage() {
	const lines = fs.readFileSync(__filename, 'utf8').split('\n');
	const start = lines.findIndex((l) => l.startsWith('// wayback2wxr'));
	const end = lines.findIndex((l, i) => i > start && !l.startsWith('//'));
	return lines.slice(start, end).map((l) => l.replace(/^\/\/ ?/, '')).join('\n');
}

const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };

// Runs one of the existing scripts. stdout is captured (or shown), stderr streams through.
function run(script, args, { quiet = false } = {}) {
	const r = spawnSync(process.execPath, [script, ...args], { stdio: ['ignore', quiet ? 'pipe' : 'inherit', 'inherit'], encoding: 'utf8' });
	if (r.error) throw r.error;
	if (r.status !== 0) throw new Error(`${path.basename(script)} exited with ${r.status}`);
	return r.stdout || '';
}

function postDate(p) {
	if (p.date) return p.date.slice(0, 10);
	const m = /\/(\d{4})\/(\d{2})(?:\/(\d{2}))?\//.exec(p.url);
	return m ? `${m[1]}-${m[2]}-${m[3] || '00'}` : '';
}

function snapshotLine(d) {
	if (d.within && d.snapshotWindow) {
		const late = d.lateLeftOut ? d.lateLeftOut.urls + d.lateLeftOut.feed : 0;
		return `Within ${d.within} days of ${dayLabel(d.at)}: only captures from ${dayLabel(d.snapshotWindow.from)} to ${dayLabel(d.snapshotWindow.to)}${late ? `; ${late} later item(s) left out` : ''}.`;
	}
	if (d.at) return `Snapshot date ${dayLabel(d.at)}: each item's capture closest to it is used first.`;
	return `Captures: newest first${d.to ? `, up to ${d.to}` : ''}.`;
}

function printList(d) {
	const win = d.within ? d.snapshotWindow : null;
	const posts = d.posts;
	const captured = posts.filter((p) => p.captured).length;
	const out = [];
	const feedOnly = posts.filter((p) => !p.captured && p.inFeed).length;
	const listingOnly = posts.filter((p) => !p.captured && !p.inFeed && p.inListing).length;
	out.push(`Discovered ${posts.length} posts on ${d.host} (${captured} with archived post pages, ${feedOnly} feed only, ${listingOnly} listing only).`);
	out.push(snapshotLine(d));
	const caps = (d.feed && d.feed.captures) || [];
	out.push(`Feed: ${caps.length ? caps.map((c) => `${c.timestamp} (${c.items} items)`).join(', ') : 'none archived'}`);
	out.push('');
	posts.forEach((p, i) => {
		let tag = p.kind === 'candidate' ? '  [check: post or page]' : p.captured ? '' : p.inFeed ? '  [feed only]' : p.inListing ? '  [listing only]' : '';
		if (win && (!p.captured || p.firstCapture > win.to)) tag = '  [no capture near the snapshot: will be held]';
		out.push(`  ${String(i + 1).padStart(3)}. ${postDate(p) || '????-??-??'}  ${p.slug || p.url}${p.kind === 'p' ? `  (?p=${p.id})` : ''}${tag}`);
	});
	out.push('');
	const dropped = d.dropped || {};
	const total = Object.values(dropped).reduce((x, y) => x + y, 0);
	out.push(`Dropped ${total} non-post URLs: ${Object.entries(dropped).map(([k, v]) => `${v} ${k}`).join(', ') || 'none'}`);
	const nCand = posts.filter((p) => p.kind === 'candidate').length;
	const pages = d.pages || [];
	if (pages.length) {
		out.push('');
		out.push(`Page candidates (${pages.length}): built as pages when the archived copy is a WordPress page, skipped otherwise.`);
		pages.forEach((p, i) => out.push(`  ${String(posts.length + i + 1).padStart(3)}. ${p.home ? '/ (static front page)' : p.path}${p.title ? `  "${p.title}"` : ''}`));
		out.push('');
	}
	if (nCand) out.push(`[check] ${nCand} captured /slug/ addresses: the blog uses /%postname%/ permalinks, so these may be posts or pages. Pages among them are built as pages.`);
	if (listingOnly) out.push('[listing only] posts have no archived page of their own: their text comes from a listing page (monthly archive, category, home) that showed them in full, with no featured image.');
	if (win) out.push(`With --within ${d.within}, posts with no capture inside that window are held (not imported) and listed in the summary with their closest capture; the feed is never used for post text.`);
	else if (feedOnly) out.push('[feed only] posts have no archived page: their body comes from the feed, with no featured image, and their categories / tags are inferred from the feed\'s terms.');
	process.stdout.write(out.join('\n') + '\n');
}

// "1, 3-5, some-slug, https://…/url/" → discovery posts, in discovery order.
function applySelection(text, posts) {
	const tokens = text.split(/\r?\n/).map((l) => l.replace(/#.*/, '')).join(',').split(',').map((s) => s.trim()).filter(Boolean);
	const picked = new Set();
	const unknown = [];
	const norm = (u) => u.replace(/^https?:\/\/(www\.)?/, '').replace(/\/+$/, '');
	for (const t of tokens) {
		let m;
		if ((m = /^(\d+)\s*-\s*(\d+)$/.exec(t))) {
			const [lo, hi] = [+m[1], +m[2]].sort((x, y) => x - y);
			if (lo < 1 || hi > posts.length) { unknown.push(t); continue; }
			for (let n = lo; n <= hi; n++) picked.add(n - 1);
		} else if (/^\d+$/.test(t) && +t >= 1 && +t <= posts.length) {
			picked.add(+t - 1); // a list number (a numeric slug in range needs its full URL)
		} else {
			const idx = posts.findIndex((p) => p.slug === t || norm(p.url) === norm(t));
			if (idx < 0) unknown.push(t); else picked.add(idx);
		}
	}
	if (unknown.length) throw new Error(`not in the discovered list: ${unknown.join(', ')}`);
	return [...picked].sort((x, y) => x - y).map((i) => posts[i]);
}

async function confirm(args, discovery) {
	const posts = [...discovery.posts, ...(discovery.pages || [])];
	const nPages = (discovery.pages || []).length;
	if (args.select) return applySelection(fs.readFileSync(args.select, 'utf8'), posts);
	if (args.yes) return posts;
	if (args.discoverOnly || !process.stdin.isTTY) return null;
	log('');
	log('Check the list for spam, test posts, or posts from a later owner of the domain.');
	// One reader for the whole loop, so lines typed or pasted ahead aren't dropped.
	const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
	const what = nPages ? `${posts.length - nPages} posts and ${nPages} page candidates` : `${posts.length} posts`;
	const prompt = `Build all ${what}? y = all, n = stop, or type the ones to keep (e.g. 1-4, 7, some-slug): `;
	try {
		process.stderr.write(prompt);
		for await (const line of rl) {
			const ans = line.trim();
			if (/^y(es)?$/i.test(ans)) return posts;
			if (!ans || /^(n|no|q|quit)$/i.test(ans)) return null;
			try {
				const picked = applySelection(ans, posts);
				if (picked.length) return picked;
				log('Nothing selected.');
			} catch (e) { log(e.message); }
			process.stderr.write(prompt);
		}
		return null; // input closed
	} finally {
		rl.close();
	}
}

// Posts in posts/ from an earlier run that aren't in this selection would end up in
// the WXR (build-wxr.js reads every .json there), so move them aside.
function setAsideUnselected(workDir, report, urls) {
	const keep = new Set(report.posts.filter((p) => urls.has(p.url) && p.file).map((p) => path.resolve(p.file)));
	const moved = [];
	for (const sub of ['posts', 'pages']) {
		const dir = path.join(workDir, sub);
		if (!fs.existsSync(dir)) continue;
		for (const f of fs.readdirSync(dir)) {
			const file = path.join(dir, f);
			if (!f.endsWith('.json') || keep.has(path.resolve(file))) continue;
			const aside = path.join(dir, '_unselected');
			fs.mkdirSync(aside, { recursive: true });
			fs.renameSync(file, path.join(aside, f));
			moved.push(`${sub === 'pages' ? 'page ' : ''}${f.replace(/\.json$/, '')}`);
		}
	}
	return moved;
}

const pageKeyOf = (u) => { try { const x = new URL(u); return x.host.replace(/^www\./, '') + x.pathname.replace(/\/?$/, '/'); } catch { return u; } };
const sameHost = (u, host) => { try { return new URL(u).host.replace(/^www\./, '') === host; } catch { return false; } };

function summarize({ args, discovery, entries, cats, wxrPath, wxr, setAside, relink }) {
	const count = (re) => (wxr.match(re) || []).length;
	const nPosts = count(/<wp:post_type><!\[CDATA\[post\]\]><\/wp:post_type>/g);
	const nPages = count(/<wp:post_type><!\[CDATA\[page\]\]><\/wp:post_type>/g);
	const nAtt = count(/<wp:post_type><!\[CDATA\[attachment\]\]><\/wp:post_type>/g);
	const nAuthors = count(/<wp:author>/g);
	const by = (pred) => entries.filter(pred);
	const slugs = (list) => list.map((e) => e.slug || e.url).join(', ') || 'none';
	const imgs = { archived: 0, linksToArchive: 0, otherSize: [], live: [], missing: [], unknown: [] };
	for (const e of entries) {
		if (!e.images) continue;
		imgs.archived += e.images.archived || 0;
		imgs.linksToArchive += e.images.linksToArchive || 0;
		for (const k of ['otherSize', 'live', 'missing', 'unknown']) for (const u of e.images[k] || []) imgs[k].push(`${e.slug}: ${u}`);
	}
	const html = [];
	for (const e of entries) for (const h of e.htmlBlocks || []) html.push(`${e.slug}: <${h.tag}> — ${h.reason}`);
	const blockBad = by((e) => (e.blockIssues || []).length);
	const built = (e) => !['empty', 'error', 'duplicate', 'not-post', 'skipped'].includes(e.status);
	const isPage = (e) => e.type === 'page';
	const fromArchive = by((e) => e.source === 'archive' && built(e) && !isPage(e)).length;
	const fromFeed = by((e) => e.source === 'feed' && built(e)).length;
	const fromListing = by((e) => e.source === 'listing' && built(e)).length;
	const builtPages = by((e) => isPage(e) && built(e));
	const skippedCands = by((e) => e.status === 'skipped');
	const forms = by((e) => e.forms && e.forms.found);
	const unconfirmed = (cats && cats.unconfirmed) || [];
	const list = (items) => (items.length ? '\n' + items.map((s) => `      - ${s}`).join('\n') : ' none');

	const L = [];
	L.push(`Wrote ${wxrPath} — ${nPosts} ${args.status} posts, ${nPages ? `${nPages} ${args.status} pages, ` : ''}${nAtt} attachments, ${(cats && cats.categories.length) || 0} categories, ${(cats && cats.tags.length) || 0} tags, ${nAuthors} authors.`);
	L.push('');
	L.push(`Rebuilt from the Internet Archive (${discovery.root}${discovery.to ? `, captures up to ${discovery.to}` : ''}):`);
	if (discovery.at) L.push(`  - ${snapshotLine(discovery)}`);
	const outside = by((e) => e.status === 'empty' && typeof e.nearestDays === 'number');
	if (discovery.within && outside.length) {
		const days = outside.map((e) => e.nearestDays).sort((a, b) => a - b);
		const half = days[Math.ceil(days.length / 2) - 1];
		const max = days[days.length - 1];
		const range = days[0] === max ? `${max} days` : `${days[0]}–${max} days`;
		const hint = half === max ? `--within ${max} would include ${outside.length === 1 ? 'it' : 'them'}` : `--within ${half} would include half of them, --within ${max} all of them`;
		L.push(`  - ${outside.length} held item(s) have captures outside the window, ${range} from the snapshot. ${hint} (re-run with that and --resume).`);
	}
	L.push(`  - ${fromArchive} posts from archived post pages, ${fromFeed} from the archived feed only, ${fromListing} from listing pages only (monthly archives, categories, home). Feed and listing posts have no featured image.`);
	L.push(`  - Held back (no usable body, not in the WXR${discovery.within ? `; with --within ${discovery.within}, this includes items with no capture in that window` : ''}): ${slugs(by((e) => e.status === 'empty'))}`);
	L.push(`  - Partial bodies (truncated capture, may be cut off): ${slugs(by((e) => e.status === 'partial'))}`);
	L.push(`  - Failed to extract: ${slugs(by((e) => e.status === 'error'))}`);
	L.push(`  - Skipped as duplicates: ${slugs(by((e) => e.status === 'duplicate'))}`);
	if (builtPages.length || skippedCands.length) {
		const menuPos = (e) => (e.menuOrder ? `menu #${e.menuOrder}` : 'not in the menu');
		L.push(`  - Pages (${builtPages.length}):${list(builtPages.map((e) => `${e.front ? '(front page) ' : ''}${e.parentPath || '/'}${e.front ? '' : e.slug + '/'}  "${e.title}" — ${e.postsPage ? 'posts page, left empty' : menuPos(e)}${e.status !== 'ok' ? ` [${e.status}]` : ''}`))}`);
		if (skippedCands.length) L.push(`  - Page candidates skipped (neither a post nor a page):${list(skippedCands.map((e) => e.url))}`);
	}
	if (forms.length) L.push(`  - Forms:${list(forms.map((e) => {
		const pay = e.forms.payment || 0;
		const contact = e.forms.placed - pay;
		return `${e.slug}: ${[contact ? `${contact} contact form(s) ${e.forms.with ? `rebuilt with ${e.forms.with}` : 'rebuilt as Jetpack forms'}${e.forms.to ? `, sent to ${e.forms.to}` : ', NO RECIPIENT: set one by hand'}` : '', pay ? `${pay} payment/donation form(s) replaced by a placeholder: add a payment block` : ''].filter(Boolean).join('; ')}`;
	}))}`);
	const menu = (discovery.menu || []);
	const archivedKeys = new Set(entries.filter(built).map((e) => pageKeyOf(e.url)));
	const menuMissing = menu.filter((it) => sameHost(it.url, discovery.host) && !/\/(category|tag|author|\d{4})\//.test(it.url) && pageKeyOf(it.url) !== pageKeyOf(discovery.root) && !archivedKeys.has(pageKeyOf(it.url)));
	if (menuMissing.length) L.push(`  - In the site menu but not in the WXR (never archived, or not selected):${list(menuMissing.map((it) => `"${it.title}" ${it.url}`))}`);
	if (relink) L.push(`  - New address: ${relink.count} link(s) to the site pointed at ${relink.to}.${relink.oldFiles ? ` ${relink.oldFiles} link(s) to files on the old site (uploads and the like, not images) still point at the old domain and won't work: re-link or remove them by hand.` : ''}`);
	else L.push('  - Links to the site still use its old address. If the site comes back at another domain, re-run with --new-url <address> (add --resume to reuse what was built).');
	if (imgs.linksToArchive) L.push(`  - Image links to the image's own file: ${imgs.linksToArchive}, pointed at the archived copy (the same URL as the image, so the link can move with it into the Media Library).`);
	L.push(`  - Images: ${imgs.archived} archived, ${imgs.live.length} still live at the original URL, ${imgs.missing.length} missing from the archive:${list(imgs.missing)}`);
	if (imgs.otherSize.length) L.push(`  - Images recovered at another size of the same upload (the size the post used isn't archived; check they look right):${list(imgs.otherSize)}`);
	L.push(`  - Image lookups that failed (archive errors, not checked; re-run to retry):${list(imgs.unknown)}`);
	L.push(`  - Kept as core/html (no clean block mapping):${list(html)}`);
	L.push(`  - Block validation: ${blockBad.length ? 'issues in ' + slugs(blockBad) : 'all clean'}`);
	L.push(`  - Tags inferred from feed terms on feed-only posts: ${unconfirmed.join(', ') || 'none'}${unconfirmed.length && !args.includeUnconfirmed ? ' (re-run with --include-unconfirmed if they were categories)' : ''}`);
	if (setAside.length) L.push(`  - Posts from an earlier run moved to posts/_unselected/ (not in the WXR): ${setAside.join(', ')}`);
	L.push('');
	L.push('Per-post notes:');
	for (const e of entries) {
		L.push(`  ${e.slug || e.url} [${e.status}${e.source ? ', ' + e.source : ''}]`);
		for (const n of e.notes || []) L.push(`      - ${n}`);
	}
	L.push('');
	L.push('Import on the WP target:');
	L.push('  1. Tools → Import → WordPress → Install Importer (if not already installed).');
	L.push(`  2. Choose ${path.basename(wxrPath)}.`);
	L.push('  3. Map each author to an existing WP user, or let the importer create new accounts.');
	L.push('  4. CHECK "Download and import file attachments" (sideloads featured images from web.archive.org).');
	L.push(`  5. Run the import. Posts${nPages ? ' and pages' : ''} arrive as ${args.status === 'draft' ? 'drafts' : 'published'}, with block-editor content.`);
	L.push('');
	L.push('After import:');
	L.push('  - Inline body images still point at web.archive.org. Move them into the Media Library with a plugin that imports external images, or by hand. Images inside core/html blocks need fixing by hand.');
	L.push('  - Review each post, especially any listed under "Kept as core/html", then publish.');
	if (args.status === 'draft') L.push('  - Publish each draft from the editor. Bulk actions → Edit → Published gives every draft today\'s date (WordPress\'s own behavior).');
	L.push('  - Re-assign featured images where WP couldn\'t fetch them from the archive.');
	L.push('  - Set real email addresses / passwords on any author accounts the importer created.');
	L.push('  - Set Settings → Permalinks to the source structure (e.g. /%year%/%monthnum%/%day%/%postname%/).');
	const front = builtPages.find((e) => e.front);
	const postsPage = builtPages.find((e) => e.postsPage);
	if (front || postsPage) L.push(`  - Settings → Reading → "A static page": homepage = ${front ? `"${front.title}"` : '(the blog)'}${postsPage ? `, posts page = "${postsPage.title}"` : ''}.`);
	if (forms.some((e) => !e.forms.with)) L.push('  - Contact forms need Jetpack (set up with a free WordPress.com account) with the Forms module on. Send a test message from each one.');
	else if (forms.length) L.push('  - Check each contact form and send a test message from it.');
	if (menu.length && nPages) {
		L.push('  - Rebuild the site menu (Appearance → Menus, or the Navigation block in the Site Editor) in the original order:');
		for (const it of menu) L.push(`      ${'  '.repeat(it.depth)}- ${it.title}  ${it.url}`);
	}
	L.push('');
	L.push('Nothing here was written or reworded: missing posts and images stay missing, and this summary lists them.');

	const attention = by((e) => ['empty', 'partial', 'error'].includes(e.status)).length + blockBad.length + imgs.missing.length + imgs.unknown.length;
	return { text: L.join('\n') + '\n', attention };
}

async function main() {
	const args = parseArgs(process.argv);
	if (args.version) {
		process.stdout.write(`wayback2wxr ${require(path.join(TOOL, 'package.json')).version}\n`);
		process.exit(0);
	}
	if (args.gui) {
		if (!(args.port > 0 && args.port < 65536)) throw new Error('--port must be a port number');
		require('../lib/gui').startGui({ port: args.port, open: args.open });
		return;
	}
	if (args.help || !args.root) {
		process.stdout.write(usage() + '\n');
		process.exit(args.help ? 0 : 1);
	}
	if (args.yes && args.select) throw new Error('use --yes or --select, not both');
	if (!['draft', 'publish'].includes(args.status)) throw new Error(`--status must be draft or publish, got "${args.status}"`);
	if (args.to && !/^\d{4,14}$/.test(args.to)) throw new Error(`--to must look like YYYYMMDD, got "${args.to}"`);
	if (args.forms === '') throw new Error('--forms needs jetpack or the path to a module');
	const formRenderer = loadFormRenderer(args.forms); // fails here, before discovery, if the module is broken

	const snap = parseSnapshotLink(args.root);
	if (snap) {
		args.root = snap.root;
		if (!args.at) args.at = snap.at;
		log(`Snapshot link: site ${snap.root}, snapshot date ${dayLabel(snap.at)}.`);
		if (!args.within) log(`  Captures closest to that date are used first. Add --within to use only captures within ${DEFAULT_WITHIN} days of it (--within <days> for another window).`);
	}
	if (args.at && !/^\d{4,14}$/.test(args.at)) throw new Error(`--at must look like YYYYMMDD, got "${args.at}"`);
	if (args.within && !args.at) throw new Error('--within needs a snapshot date: give a snapshot link, or --at YYYYMMDD');
	const withinDays = args.within ? parseInt(args.within, 10) : null;
	let newUrl = null;
	if (args.newUrl !== null) {
		try { newUrl = new URL(/^https?:\/\//i.test(args.newUrl) ? args.newUrl : 'https://' + args.newUrl); } catch {}
		if (!newUrl || !newUrl.hostname.includes('.') || /web\.archive\.org$/i.test(newUrl.hostname)) throw new Error(`--new-url must be the new site address, like https://example.com, got "${args.newUrl}"`);
	}
	if (args.within && !(withinDays > 0)) throw new Error(`--within must be a number of days above 0, got "${args.within}"`);
	const rootUrl = new URL(/^https?:\/\//.test(args.root) ? args.root : 'https://' + args.root);
	const host = rootUrl.host.replace(/^www\./, '');
	const fileHost = host.replace(/:/g, '_'); // a port's colon isn't allowed in Windows file names
	const workDir = args.workDir || path.join('output', `wayback-${fileHost}`);
	const out = args.out || path.join('output', `wayback-${fileHost}.wxr`);
	fs.mkdirSync(workDir, { recursive: true });

	// 1. Discover (or reuse a matching discovery.json).
	const discoveryPath = path.join(workDir, 'discovery.json');
	let discovery = readJson(discoveryPath, null);
	const atFull = args.at ? fullTimestamp(args.at) : '';
	const reusable = discovery && discovery.root === rootUrl.origin + '/' && (discovery.to || '') === args.to
		&& (discovery.at || '') === atFull && (discovery.within || null) === withinDays
		&& (!withinDays || discovery.lateLeftOut)
		&& !args.rediscover && !args.allFeeds && !args.extraUrls && !args.postname
		&& (!args.listings || fs.existsSync(path.join(workDir, 'listings.json')))
		&& (!args.pages || Array.isArray(discovery.pages));
	if (reusable) {
		log(`Reusing ${discoveryPath} (pass --rediscover for a fresh one).`);
	} else {
		log(`Discovering posts on ${host} in the Internet Archive (this can take a minute)…`);
		const dArgs = [rootUrl.href, '--work-dir', workDir];
		if (args.to) dArgs.push('--to', args.to);
		if (args.at) dArgs.push('--at', args.at);
		if (withinDays) dArgs.push('--within', String(withinDays));
		if (args.allFeeds) dArgs.push('--all-feeds');
		if (args.extraUrls) dArgs.push('--extra-urls', args.extraUrls);
		if (args.postname) dArgs.push('--postname');
		if (!args.listings) dArgs.push('--no-listings');
		if (!args.pages) dArgs.push('--no-pages');
		run(path.join(TOOL, 'discover.js'), dArgs, { quiet: true });
		discovery = readJson(discoveryPath, null);
		if (!discovery) throw new Error('discover.js wrote no discovery.json');
	}
	if (!args.pages) discovery.pages = [];
	printList(discovery);
	if (!discovery.posts.length && !discovery.pages.length) {
		log('');
		log('No posts found. The archive may not have this blog under this domain: try the www. host, another domain or a subdirectory.');
		log('If the blog used /%postname%/ permalinks, try --all-feeds and --extra-urls.');
		process.exit(1);
	}

	// 2. Confirm.
	const selected = await confirm(args, discovery);
	if (!selected) {
		log('');
		log('Stopped before building. Re-run with --yes to build every post, or --select <file> to pick some.');
		process.exit(0);
	}
	const urls = selected.map((p) => p.url);
	fs.writeFileSync(path.join(workDir, 'posts.txt'), urls.join('\n') + '\n');
	log('');
	log(`Building ${urls.length} post${urls.length === 1 ? '' : 's'}${(discovery.pages || []).length ? ' and pages' : ''}. The archive is slow: expect 10–60 s each.`);

	// 3. Extract (--resume: only posts not yet extracted cleanly).
	let todo = urls;
	if (args.resume) {
		const prev = readJson(path.join(workDir, 'report.json'), { posts: [] });
		// Items with contact forms built by another --forms renderer than this run's are redone.
		const sameForms = (e) => !(e.forms && e.forms.found) || (e.forms.renderer || '') === formRenderer.file;
		const done = (e) => e && (e.status === 'skipped' || e.status === 'duplicate'
			|| (e.status === 'ok' && e.file && fs.existsSync(e.file) && sameForms(e) && !(e.images && (e.images.missing.length || e.images.unknown.length))));
		todo = urls.filter((u) => !done(prev.posts.find((p) => p.url === u)));
		log(`--resume: ${urls.length - todo.length} already extracted, ${todo.length} to (re)do.`);
	}
	if (todo.length) {
		const listFile = path.join(workDir, args.resume ? 'todo.txt' : 'posts.txt');
		if (args.resume) fs.writeFileSync(listFile, todo.join('\n') + '\n');
		const eArgs = ['--list', listFile, '--work-dir', workDir];
		if (args.to) eArgs.push('--to', args.to);
		if (args.at) eArgs.push('--at', args.at);
		if (withinDays) eArgs.push('--within', String(withinDays));
		if (args.maxCaptures) eArgs.push('--max-captures', args.maxCaptures);
		if (!args.checkImages) eArgs.push('--no-check-images');
		if (formRenderer.file) eArgs.push('--forms', formRenderer.file);
		run(path.join(TOOL, 'extract-post.js'), eArgs);
	}

	const report = readJson(path.join(workDir, 'report.json'), { posts: [] });
	const urlSet = new Set(urls);
	const setAside = setAsideUnselected(workDir, report, urlSet);

	// 4. Categories and tags.
	const cArgs = ['--work-dir', workDir];
	if (args.includeUnconfirmed) cArgs.push('--include-unconfirmed');
	run(path.join(TOOL, 'build-categories.js'), cArgs);
	const cats = readJson(path.join(workDir, 'categories.json'), null);

	// 5. WXR.
	const feed = readJson(path.join(workDir, 'feed.json'), {});
	const siteTitle = args.siteTitle || (feed.channel && feed.channel.title) || host;
	const wArgs = ['--posts', path.join(workDir, 'posts'), '--categories', path.join(workDir, 'categories.json'),
		'--site-title', siteTitle, '--site-url', discovery.root, '--status', args.status, '--out', out];
	if (args.pages) wArgs.push('--pages', path.join(workDir, 'pages'));
	if (args.description) wArgs.push('--description', args.description);
	fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
	run(BUILD_WXR, wArgs);
	let relink = null;
	if (newUrl) {
		const r = relinkSite(fs.readFileSync(out, 'utf8'), discovery.host, newUrl.href);
		fs.writeFileSync(out, r.text);
		relink = { to: newUrl.origin, count: r.count, oldFiles: r.oldFiles };
	}

	// 6. Summary.
	const entries = urls.map((u) => report.posts.find((p) => p.url === u) || { url: u, slug: '', status: 'error', notes: ['no report entry'] });
	const { text, attention } = summarize({ args, discovery, entries, cats, wxrPath: out, wxr: fs.readFileSync(out, 'utf8'), setAside, relink });
	fs.writeFileSync(path.join(workDir, 'summary.md'), text);
	process.stdout.write('\n' + text);
	log(`Summary saved to ${path.join(workDir, 'summary.md')}`);
	process.exit(attention ? 2 : 0);
}

main().catch((e) => {
	log('Error: ' + e.message);
	process.exit(1);
});
