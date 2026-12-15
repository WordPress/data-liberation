'use strict';

// wayback2wxr --gui: a local web page for the same command. It runs bin/wayback2wxr.js in the
// background exactly as a terminal user would (--discover-only, then --select <file>), reads the
// files that run writes (discovery.json, report.json, summary.md) and shows them in the browser.
// The command's own code and output are untouched; the GUI is only a way to drive it.
//
// Listens on 127.0.0.1 only. API calls need the per-run token embedded in the page and a
// localhost Host header, so other web pages can't drive it.

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { parseSnapshotLink, dayLabel } = require('./wayback');

const TOOL = path.resolve(__dirname, '..');
const BIN = path.join(TOOL, 'bin', 'wayback2wxr.js');
const PAGE = path.join(TOOL, 'gui', 'index.html');
const VERSION = require(path.join(TOOL, 'package.json')).version;
const DEFAULT_WITHIN = 90;
const LOG_LINES = 400;
const WINDOWS = process.platform === 'win32';

// A host as part of a file name: "example.org:8080" has a colon, which Windows doesn't allow.
const fileHost = (host) => host.replace(/:/g, '_');

// Stops a run and the step scripts it started: its process group on macOS / Linux, its process
// tree (taskkill /T) on Windows, which has no process groups. sync: when the server is quitting.
function killTree(proc, { sync = false } = {}) {
	if (WINDOWS) {
		const args = ['/pid', String(proc.pid), '/T', '/F'];
		if (sync) spawnSync('taskkill', args, { stdio: 'ignore', windowsHide: true });
		else spawn('taskkill', args, { stdio: 'ignore', windowsHide: true }).on('error', () => proc.kill());
		return;
	}
	try { process.kill(-proc.pid, 'SIGTERM'); } catch { proc.kill('SIGTERM'); }
}

const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };

// The site the form names: an address, or a Wayback snapshot link (site + date).
function siteOf(input) {
	const raw = String(input || '').trim();
	if (!raw) throw new Error('Enter the old site\'s address or a Wayback Machine snapshot link.');
	const snap = parseSnapshotLink(raw);
	let url;
	try { url = new URL(snap ? snap.root : (/^https?:\/\//i.test(raw) ? raw : 'https://' + raw)); } catch { throw new Error(`"${raw}" isn't a web address.`); }
	if (!url.hostname.includes('.')) throw new Error(`"${raw}" isn't a web address.`);
	const host = url.host.replace(/^www\./, '');
	return { input: raw, root: url.origin + '/', host, at: snap ? snap.at : '' };
}

const digits = (v) => String(v || '').replace(/\D/g, '');

// Command-line arguments shared by the discovery and build runs. They must be the same for both,
// or the build run doesn't reuse the discovery and starts over.
function commonArgs(o, site, files) {
	const a = [site.input, '--work-dir', files.workDir, '--out', files.out];
	if (o.to) a.push('--to', digits(o.to));
	if (o.at && !site.at) a.push('--at', digits(o.at));
	if (o.within) a.push('--within', String(o.withinDays || DEFAULT_WITHIN));
	if (o.listings === false) a.push('--no-listings');
	if (o.pages === false) a.push('--no-pages');
	return a;
}

function filesFor(site, base) {
	return {
		workDir: path.join(base, `wayback-${fileHost(site.host)}`),
		out: path.join(base, `wayback-${fileHost(site.host)}.wxr`),
	};
}

function validate(o, site) {
	if (o.to && !/^\d{8}$/.test(digits(o.to))) throw new Error('"Ignore captures after" must be a date.');
	if (o.at && !site.at && !/^\d{8}$/.test(digits(o.at))) throw new Error('"Snapshot date" must be a date.');
	if (o.within && !(site.at || o.at)) throw new Error('A capture window needs a snapshot date: paste a snapshot link, or set the snapshot date under More options.');
	if (o.within && !(parseInt(o.withinDays, 10) > 0)) throw new Error('The window must be a number of days above 0.');
}

function createServer({ cwd = process.cwd() } = {}) {
	const base = path.join(cwd, 'output');
	const token = crypto.randomBytes(16).toString('hex');
	const state = {
		job: null,          // { kind: 'discover'|'build', running, startedAt, log: [], progress, exitCode, error }
		discovery: null,    // what the list screen needs
		result: null,       // what the result screen needs
		form: null,         // the last discovery options, for rebuilds
		build: null,        // the last build options, for continue / widen
	};
	let child = null;

	function pushLog(line) {
		const job = state.job;
		if (!job) return;
		job.log.push(line);
		if (job.log.length > LOG_LINES) job.log.splice(0, job.log.length - LOG_LINES);
		const m = /^\[(\d+)\/(\d+)\]\s+(.*)$/.exec(line);
		if (m) job.progress = { done: +m[1], total: +m[2], last: m[3] };
		// The count is known before the first item finishes: "Building 12 posts …", or with
		// --resume "--resume: 8 already extracted, 4 to (re)do."
		const start = /^Building (\d+) post/.exec(line) || /^--resume: \d+ already extracted, (\d+) to/.exec(line);
		if (start) job.progress = { done: 0, total: +start[1], last: 'starting' };
	}

	function run(kind, args, workDir, onExit) {
		if (child) throw new Error('A run is already going. Wait for it, or cancel it.');
		fs.mkdirSync(workDir, { recursive: true });
		state.job = { kind, running: true, startedAt: Date.now(), log: [], progress: null, exitCode: null, error: '' };
		pushLog(`$ wayback2wxr ${args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')}`);
		// detached (macOS / Linux): its own process group, so cancelling also stops the step scripts
		// it starts. Not on Windows, where it would open a console window; killTree() covers it there.
		child = spawn(process.execPath, [BIN, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: !WINDOWS, windowsHide: true });
		for (const stream of [child.stdout, child.stderr]) {
			let buf = '';
			stream.setEncoding('utf8');
			stream.on('data', (s) => {
				buf += s;
				const lines = buf.split('\n');
				buf = lines.pop();
				lines.forEach(pushLog);
			});
			stream.on('end', () => { if (buf) pushLog(buf); });
		}
		child.on('close', (code, signal) => {
			child = null;
			const job = state.job;
			job.running = false;
			job.exitCode = signal ? null : code;
			if (job.cancelled) job.error = 'Cancelled.';
			else if (code === 1 || signal) job.error = [...job.log].reverse().find((l) => /^Error:/.test(l)) || 'The run stopped with an error; see the log.';
			try { onExit(job); } catch (e) { job.error = e.message; }
		});
	}

	function startDiscover(o, then) {
		const site = siteOf(o.site);
		validate(o, site);
		const files = filesFor(site, base);
		const args = commonArgs(o, site, files);
		args.push('--discover-only');
		if (o.rediscover) args.push('--rediscover');
		if (o.allFeeds) args.push('--all-feeds');
		if (o.postname) args.push('--postname');
		if (String(o.extraUrls || '').trim()) {
			fs.mkdirSync(files.workDir, { recursive: true });
			const f = path.join(files.workDir, 'gui-extra-urls.txt');
			fs.writeFileSync(f, String(o.extraUrls).trim() + '\n');
			args.push('--extra-urls', f);
		}
		// Another site: the last build's choices (selection, new address) don't apply to it.
		if (state.form && siteOf(state.form.site).root !== site.root) state.build = null;
		state.form = { ...o };
		state.result = null;
		run('discover', args, files.workDir, (job) => {
			if (job.error) return;
			const d = readJson(path.join(files.workDir, 'discovery.json'), null);
			if (!d) { job.error = 'Discovery wrote no list.'; return; }
			const win = d.within ? d.snapshotWindow : null;
			const pages = o.pages === false ? [] : (d.pages || []);
			state.discovery = {
				site: site.input, root: d.root, host: d.host, workDir: files.workDir, out: files.out,
				at: d.at ? dayLabel(d.at) : '', within: d.within || null,
				window: win ? { from: dayLabel(win.from), to: dayLabel(win.to) } : null,
				lateLeftOut: d.lateLeftOut ? d.lateLeftOut.urls + d.lateLeftOut.feed : 0,
				feedCaptures: ((d.feed && d.feed.captures) || []).length,
				menu: (d.menu || []).length,
				posts: d.posts.map((p) => ({
					url: p.url, slug: p.slug || p.url, title: p.title || '', date: (p.date || '').slice(0, 10), kind: p.kind,
					captured: !!p.captured, inFeed: !!p.inFeed, inListing: !!p.inListing,
					held: !!(win && (!p.captured || p.firstCapture > win.to)),
				})),
				pages: pages.map((p) => ({ url: p.url, slug: p.home ? '/' : p.path, title: p.title || '', home: !!p.home })),
			};
			if (then) then();
		});
	}

	function startBuild(b) {
		const o = state.form;
		if (!o || !state.discovery) throw new Error('Find the posts first.');
		const site = siteOf(o.site);
		const files = filesFor(site, base);
		const known = new Set([...state.discovery.posts, ...state.discovery.pages].map((p) => p.url));
		const urls = (b.urls || []).filter((u) => known.has(u));
		if (!urls.length) throw new Error('Select at least one post or page.');
		let newUrl = String(b.newUrl || '').trim();
		if (newUrl) {
			let u = null;
			try { u = new URL(/^https?:\/\//i.test(newUrl) ? newUrl : 'https://' + newUrl); } catch {}
			if (!u || !u.hostname.includes('.') || /web\.archive\.org$/i.test(u.hostname)) throw new Error('"New address" must be the site\'s new address, like https://example.com.');
			newUrl = u.origin;
		}
		if (b.maxCaptures && !(parseInt(b.maxCaptures, 10) > 0)) throw new Error('"Captures to try per post" must be a number above 0.');
		const selectFile = path.join(files.workDir, 'gui-selection.txt');
		fs.mkdirSync(files.workDir, { recursive: true });
		fs.writeFileSync(selectFile, urls.join('\n') + '\n');
		const args = commonArgs(o, site, files);
		args.push('--select', selectFile, '--status', b.status === 'publish' ? 'publish' : 'draft');
		if (newUrl) args.push('--new-url', newUrl);
		if (String(b.siteTitle || '').trim()) args.push('--site-title', String(b.siteTitle).trim());
		if (b.includeUnconfirmed) args.push('--include-unconfirmed');
		if (b.checkImages === false) args.push('--no-check-images');
		if (b.maxCaptures) args.push('--max-captures', String(parseInt(b.maxCaptures, 10)));
		if (b.resume) args.push('--resume');
		state.build = { ...b, urls, newUrl };
		state.result = null;
		run('build', args, files.workDir, (job) => {
			if (job.exitCode !== 0 && job.exitCode !== 2) return;
			const report = readJson(path.join(files.workDir, 'report.json'), { posts: [] });
			const entries = urls.map((u) => report.posts.find((p) => p.url === u)).filter(Boolean);
			const by = (s) => entries.filter((e) => e.status === s);
			const held = by('empty');
			const days = held.map((e) => e.nearestDays).filter((n) => typeof n === 'number').sort((x, y) => x - y);
			const missing = entries.reduce((n, e) => n + ((e.images && e.images.missing.length) || 0), 0);
			const unknown = entries.reduce((n, e) => n + ((e.images && e.images.unknown.length) || 0), 0);
			const summary = fs.existsSync(path.join(files.workDir, 'summary.md')) ? fs.readFileSync(path.join(files.workDir, 'summary.md'), 'utf8') : '';
			state.result = {
				clean: job.exitCode === 0,
				headline: summary.split('\n')[0] || '',
				out: files.out, summaryPath: path.join(files.workDir, 'summary.md'), summary,
				built: entries.filter((e) => !['empty', 'error', 'duplicate', 'not-post', 'skipped'].includes(e.status)).length,
				selected: urls.length,
				held: held.map((e) => ({ slug: e.slug || e.url, days: e.nearestDays })),
				heldOutsideWindow: days.length,
				widenTo: days.length ? days[days.length - 1] : null,
				partial: by('partial').map((e) => e.slug || e.url),
				failed: by('error').map((e) => e.slug || e.url),
				images: { missing, unknown },
				within: state.discovery.within,
			};
		});
	}

	const routes = {
		'GET /api/state': () => ({ version: VERSION, cwd, base, job: state.job, discovery: state.discovery, result: state.result, form: state.form, build: state.build }),
		'POST /api/discover': (body) => { startDiscover(body); return { ok: true }; },
		'POST /api/build': (body) => { startBuild(body); return { ok: true }; },
		// Held items have captures outside the window: widen it, rediscover, then rebuild only
		// what isn't done yet (--resume), with the same selection.
		'POST /api/widen': (body) => {
			const days = parseInt(body.days, 10);
			if (!(days > 0)) throw new Error('The window must be a number of days above 0.');
			if (!state.form || !state.build) throw new Error('Nothing to rebuild yet.');
			const b = { ...state.build, resume: true };
			startDiscover({ ...state.form, within: true, withinDays: days, rediscover: false }, () => {
				if (state.job && !state.job.error) startBuild(b);
			});
			return { ok: true };
		},
		'POST /api/cancel': () => {
			if (!child) return { ok: true };
			state.job.cancelled = true;
			killTree(child);
			return { ok: true };
		},
		'POST /api/reveal': (body) => {
			const file = body.which === 'summary' ? state.result && state.result.summaryPath : state.result && state.result.out;
			if (!file || !fs.existsSync(file)) throw new Error('No file to show yet.');
			// Finder / Explorer select the file; Linux file managers only open its folder. With no
			// desktop (no xdg-open) nothing happens: the page already shows the path.
			const [cmd, args] = process.platform === 'darwin' ? ['open', ['-R', file]]
				: WINDOWS ? ['explorer', [`/select,"${file}"`]]
				: ['xdg-open', [path.dirname(file)]];
			// windowsVerbatimArguments: explorer wants /select,"<path>" exactly, not Node's quoting.
			spawn(cmd, args, { stdio: 'ignore', detached: true, windowsVerbatimArguments: WINDOWS }).on('error', () => {}).unref();
			return { ok: true };
		},
	};

	const server = http.createServer((req, res) => {
		const send = (status, type, body, extra = {}) => {
			res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...extra });
			res.end(body);
		};
		const json = (status, obj) => send(status, 'application/json; charset=utf-8', JSON.stringify(obj));
		const port = server.address().port;
		const host = (req.headers.host || '').toLowerCase();
		if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return send(403, 'text/plain', 'Forbidden');
		const url = new URL(req.url, `http://${host}`);

		if (req.method === 'GET' && url.pathname === '/') {
			const html = fs.readFileSync(PAGE, 'utf8').replace('__TOKEN__', token).replace(/__VERSION__/g, VERSION);
			return send(200, 'text/html; charset=utf-8', html, { 'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; frame-ancestors 'none'" });
		}
		if (req.headers['x-token'] !== token && url.searchParams.get('t') !== token) return json(403, { error: 'Reload the page: this one belongs to an earlier run of wayback2wxr --gui.' });

		if (req.method === 'GET' && url.pathname.startsWith('/download/')) {
			const which = url.pathname.slice('/download/'.length);
			const file = which === 'summary' ? state.result && state.result.summaryPath : which === 'wxr' ? state.result && state.result.out : null;
			if (!file || !fs.existsSync(file)) return send(404, 'text/plain', 'Not found');
			const name = path.basename(file === (state.result && state.result.summaryPath) ? `${fileHost(state.discovery.host)}-summary.md` : file);
			return send(200, which === 'summary' ? 'text/markdown; charset=utf-8' : 'application/xml', fs.readFileSync(file), { 'content-disposition': `attachment; filename="${name}"` });
		}

		const route = routes[`${req.method} ${url.pathname}`];
		if (!route) return json(404, { error: 'Not found' });
		let raw = '';
		req.setEncoding('utf8');
		req.on('data', (s) => { raw += s; if (raw.length > 1e6) req.destroy(); });
		req.on('end', () => {
			let body = {};
			try { body = raw ? JSON.parse(raw) : {}; } catch { return json(400, { error: 'Bad request' }); }
			try { json(200, route(body)); } catch (e) { json(400, { error: e.message }); }
		});
	});

	const stop = () => { if (child) killTree(child, { sync: true }); };
	return { server, token, stop };
}

function openBrowser(url) {
	const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
	try { spawn(cmd, [url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch {}
}

// Starts the server on the first free port from `port` and opens the page.
function startGui({ port = 4717, open = true, log = (s) => process.stderr.write(s + '\n') } = {}) {
	const { server, stop } = createServer();
	let tries = 0;
	server.on('error', (e) => {
		if (e.code === 'EADDRINUSE' && tries++ < 20) return server.listen(port + tries, '127.0.0.1');
		log('Error: ' + e.message);
		process.exit(1);
	});
	server.on('listening', () => {
		const url = `http://127.0.0.1:${server.address().port}/`;
		log(`wayback2wxr ${VERSION} is running at ${url}`);
		log(`Files go to ${path.join(process.cwd(), 'output')}`);
		log('Keep this window open while you use the page. Press Ctrl+C to quit.');
		if (open) openBrowser(url);
	});
	const quit = () => { stop(); process.exit(0); };
	process.on('SIGINT', quit);
	process.on('SIGTERM', quit);
	server.listen(port, '127.0.0.1');
	return server;
}

module.exports = { startGui, createServer, siteOf };
