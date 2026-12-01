'use strict';

// Offline smoke tests: every script loads on this Node and OS, the HTML → blocks → WXR path
// works on a synthetic post, and the --gui server starts. No network.
//
// Run: npm test

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'wayback2wxr.js');
const VALIDATOR = path.join(ROOT, 'lib', 'validate-blocks.js');
const { version } = require('../package.json');

const node = (args, opts = {}) => spawnSync(process.execPath, args, { encoding: 'utf8', ...opts });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wayback2wxr-test-'));

test('every script passes node --check', () => {
	const files = ['bin', 'lib', '.'].flatMap((d) => fs.readdirSync(path.join(ROOT, d))
		.filter((f) => f.endsWith('.js')).map((f) => path.join(ROOT, d, f)));
	assert.ok(files.length >= 10);
	for (const f of files) assert.strictEqual(node(['--check', f]).status, 0, f);
});

test('--version and --help', () => {
	const v = node([BIN, '--version']);
	assert.strictEqual(v.status, 0, v.stderr);
	assert.strictEqual(v.stdout.trim(), `wayback2wxr ${version}`);
	const h = node([BIN, '--help']);
	assert.strictEqual(h.status, 0, h.stderr);
	assert.match(h.stdout + h.stderr, /wayback2wxr/);
});

test('validate-blocks flags content between blocks', () => {
	const p = (t) => `<!-- wp:paragraph -->\n<p>${t}</p>\n<!-- /wp:paragraph -->\n`;
	assert.strictEqual(node([VALIDATOR], { input: p('a') + '\n' + p('b') }).status, 0);
	assert.strictEqual(node([VALIDATOR], { input: p('a') + 'stray\n' + p('b') }).status, 1);
});

test('archived HTML → clean block markup, contact form included', () => {
	const wp = require('../lib/wp.js');
	const { toBlocks, swapForms } = require('../lib/blocks.js');
	const base = 'https://example.org/2020/01/hello/';
	const raw = `<h2>Hello</h2><p>First <em>line</em>.</p><ul><li>one</li><li>two</li></ul>
		<p><img src="https://example.org/wp-content/uploads/2020/01/a.jpg" alt="A"></p>
		<form><label for="n">Name</label><input id="n" name="your-name" required>
		<label for="m">Message</label><textarea id="m" name="message"></textarea><button>Send</button></form>`;
	const cleaned = wp.cleanBody(raw, { base, siteOrigin: 'https://example.org' });
	assert.strictEqual(cleaned.forms.length, 1);
	const b = toBlocks(cleaned.html);
	const r = swapForms(b.markup, cleaned.forms, { to: 'you@example.org', subject: 'Contact' });
	assert.strictEqual(r.placed, 1);
	for (const block of ['heading', 'paragraph', 'list', 'image', 'jetpack/contact-form']) assert.match(r.markup, new RegExp(`<!-- wp:${block}[ \\n]`), block);
	assert.strictEqual(node([VALIDATOR], { input: r.markup }).status, 0, r.markup);
});

test('--forms: a module of your own writes the contact forms instead of Jetpack', () => {
	const wp = require('../lib/wp.js');
	const { toBlocks, swapForms, loadFormRenderer } = require('../lib/blocks.js');
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w2x-forms-'));
	const mod = path.join(dir, 'shortcode-forms.js');
	fs.writeFileSync(mod, `module.exports = {
		name: 'Shortcode forms',
		render(form, { to }) {
			const fields = form.fields.map((f) => f.type + ':' + f.label + (f.required ? '*' : '')).join(' ');
			return '<!-- wp:shortcode -->\\n[contact to="' + to + '" fields="' + fields + '"]\\n<!-- /wp:shortcode -->';
		},
	};\n`);
	const fr = loadFormRenderer(mod);
	assert.strictEqual(fr.name, 'Shortcode forms');
	assert.strictEqual(fr.file, mod);
	const raw = `<p>Write to us.</p><form><label for="n">Name</label><input id="n" name="your-name" required>
		<label for="m">Message</label><textarea id="m" name="message"></textarea><button>Send</button></form>
		<form class="donation"><input name="amount"><button>Donate</button></form>`;
	const cleaned = wp.cleanBody(raw, { base: 'https://example.org/contact/', siteOrigin: 'https://example.org' });
	const r = swapForms(toBlocks(cleaned.html).markup, cleaned.forms, { to: 'you@example.org', subject: 'Contact', render: fr.render });
	assert.strictEqual(r.placed, 2);
	assert.match(r.markup, /\[contact to="you@example\.org" fields="name:Name\* textarea:Message"\]/);
	assert.doesNotMatch(r.markup, /jetpack/);
	assert.match(r.markup, /Payment or donation form/, 'payment forms keep their placeholder');
	assert.strictEqual(node([VALIDATOR], { input: r.markup }).status, 0, r.markup);
	assert.strictEqual(loadFormRenderer('jetpack').name, 'Jetpack');
	fs.writeFileSync(path.join(dir, 'broken.js'), 'module.exports = { name: "x" };\n');
	assert.throws(() => loadFormRenderer(path.join(dir, 'broken.js')), /must export render/);
	fs.rmSync(dir, { recursive: true, force: true });
});

test('build-wxr turns post JSON into a WXR file', () => {
	const dir = tmp();
	fs.mkdirSync(path.join(dir, 'posts'));
	fs.writeFileSync(path.join(dir, 'posts', 'hello.json'), JSON.stringify({
		url: 'https://example.org/2020/01/hello/', slug: 'hello', title: 'Hello & welcome', description: '',
		date: '2020-01-02T03:04:05Z', author: 'Sam Example', featuredImage: '', categories: ['news'], tags: [],
		body: '<!-- wp:paragraph -->\n<p>Hi.</p>\n<!-- /wp:paragraph -->',
	}));
	fs.writeFileSync(path.join(dir, 'categories.json'), JSON.stringify({ root: 'https://example.org/', categories: [{ slug: 'news', name: 'News', posts: ['hello'] }] }));
	const out = path.join(dir, 'out.wxr');
	const r = node([path.join(ROOT, 'lib', 'build-wxr.js'), '--posts', path.join(dir, 'posts'), '--categories', path.join(dir, 'categories.json'), '--status', 'draft', '--out', out]);
	assert.strictEqual(r.status, 0, r.stderr);
	const wxr = fs.readFileSync(out, 'utf8');
	assert.match(wxr, /<wp:wxr_version>/);
	assert.match(wxr, /Hello &amp; welcome|<!\[CDATA\[Hello & welcome\]\]>/);
	assert.match(wxr, /<wp:status><!\[CDATA\[draft\]\]><\/wp:status>/);
	assert.match(wxr, /domain="category" nicename="news"/);
	fs.rmSync(dir, { recursive: true, force: true });
});

test('--gui serves its page on 127.0.0.1', async () => {
	const cwd = tmp();
	const child = spawn(process.execPath, [BIN, '--gui', '--no-open', '--port', '47170'], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
	try {
		const url = await new Promise((resolve, reject) => {
			let log = '';
			const timer = setTimeout(() => reject(new Error('no start line:\n' + log)), 15000);
			const onData = (d) => {
				log += d;
				const m = /running at (http:\/\/127\.0\.0\.1:\d+\/)/.exec(log);
				if (m) { clearTimeout(timer); resolve(m[1]); }
			};
			child.stdout.on('data', onData);
			child.stderr.on('data', onData);
			child.on('exit', (code) => reject(new Error(`exited ${code}:\n${log}`)));
		});
		const { status, body } = await new Promise((resolve, reject) => {
			http.get(url, (res) => { let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, body: b })); }).on('error', reject);
		});
		assert.strictEqual(status, 200);
		assert.match(body, new RegExp(`version ${version.replace(/\./g, '\\.')}`));
		assert.doesNotMatch(body, /__TOKEN__/);
	} finally {
		// Wait for the exit before removing its folder: Windows won't delete a process's working directory.
		if (child.exitCode === null) await new Promise((resolve) => { child.on('exit', resolve); child.kill('SIGTERM'); });
		fs.rmSync(cwd, { recursive: true, force: true });
	}
});

test('a site icon used as og:image is not a featured image', () => {
	const { parseDoc, extractMeta } = require('../lib/wp.js');
	const up = 'https://example.org/content/uploads/2015/03/mark.png';
	const photon = (fit) => `https://i1.wp.com/example.org/content/uploads/2015/03/mark.png?fit=${fit}&ssl=1`;
	const page = (og, icon) => parseDoc(`<html><head><meta property="og:image" content="${og}"><link rel="icon" href="${icon}"></head><body><article></article></body></html>`);
	const url = 'https://example.org/2010/a-post/';
	assert.strictEqual(extractMeta(page(photon('512,512'), photon('32,32')), url).featuredImage, '');
	assert.strictEqual(extractMeta(page(up, 'https://example.org/content/uploads/2015/03/mark-32x32.png'), url).featuredImage, '');
	const photo = 'https://example.org/content/uploads/2015/03/photo.jpg';
	assert.strictEqual(extractMeta(page(photo, photon('32,32')), url).featuredImage, photo);
});

test('the share card WordPress.com generates for og:image is not a featured image', () => {
	const { parseDoc, extractMeta } = require('../lib/wp.js');
	const card = 'https://s0.wp.com/_si/?t=eyJpbWciOiIifQ.abc';
	const doc = parseDoc(`<html><head><meta property="og:image" content="${card}"></head><body><article></article></body></html>`);
	assert.strictEqual(extractMeta(doc, 'https://example.org/2010/a-post/').featuredImage, '');
});

test("a Jetpack form's hidden thank-you message is not body text", () => {
	const wp = require('../lib/wp.js');
	const raw = `<p>Get in touch:</p><div class="jetpack-contact-form-container">
		<div class="contact-form-submission contact-form-ajax-submission"><p><a href="https://example.org/contact/">← Back</a></p><h4>Thank you for your response.</h4></div>
		<form class="contact-form"><label for="n">Name</label><input id="n" name="g1-name" required><label for="m">Message</label><textarea id="m" name="g1-message"></textarea><button type="submit">Submit</button></form></div>`;
	const cleaned = wp.cleanBody(raw, { base: 'https://example.org/contact/', siteOrigin: 'https://example.org' });
	assert.strictEqual(cleaned.forms.length, 1);
	assert.doesNotMatch(cleaned.html, /Thank you|Back/);
	assert.match(cleaned.html, /Get in touch/);
});

test('listing titles come from the heading, not a date or "permalink" link', () => {
	const { parseListing } = require('../lib/wp.js');
	const u = 'https://example.org/2010/a-post/';
	const titleOf = (inner) => parseListing(`<html><body><article class="post">${inner}</article></body></html>`, 'https://example.org/', 'example.org')[0].title;
	assert.strictEqual(titleOf(`<h1 class="entry-title">A Post</h1><a href="${u}" rel="bookmark">permalink</a>`), 'A Post');
	assert.strictEqual(titleOf(`<a href="${u}" rel="bookmark"><time datetime="2010-01-02">January 2, 2010</time></a><h2 class="entry-title"><a href="${u}">A Post</a></h2>`), 'A Post');
	assert.strictEqual(titleOf(`<a href="${u}" title="Permalink to A Post" rel="bookmark">permalink</a>`), 'A Post');
	assert.strictEqual(titleOf(`<a href="${u}" rel="bookmark">May 23, 2013</a>`), '');
});

test('listing pages skip attachment entries', () => {
	const { parseListing } = require('../lib/wp.js');
	const entry = (cls, slug) => `<article class="${cls}"><h2 class="entry-title"><a href="https://example.org/2017/a-post/${slug}">T</a></h2></article>`;
	const found = parseListing(`<html><body>${entry('post type-post', '')}${entry('attachment type-attachment', 'img_1/')}</body></html>`, 'https://example.org/', 'example.org');
	assert.deepStrictEqual(found.map((p) => p.url), ['https://example.org/2017/a-post/']);
});

test('image sizes are matched in a renamed uploads folder', () => {
	const { sameUpload, sizeFamily } = require('../lib/wp.js');
	const full = 'https://example.org/content/uploads/2015/03/a.png';
	assert.ok(sameUpload(full, 'https://i1.wp.com/example.org/content/uploads/2015/03/a-300x200.png?ssl=1'));
	assert.ok(sameUpload('https://example.org/wp-content/uploads/a.png', 'https://example.org/wp-content/uploads/a-32x32.png'));
	assert.ok(!sameUpload(full, 'https://example.org/content/uploads/2015/03/b.png'));
	assert.strictEqual(sizeFamily('https://example.org/content/themes/x/a.png'), null);
});

test('--new-url leaves file links alone, in a renamed content folder too', () => {
	const { relinkSite } = require('../lib/wp.js');
	const move = (u) => relinkSite(`<a href="${u}">x</a>`, 'old.example', 'https://new.example/');
	for (const file of [
		'https://old.example/wp-content/uploads/2020/01/a.pdf',
		'https://old.example/content/uploads/2020/01/a.pdf',
		'http://www.old.example/app/uploads/a.PDF?v=1',
		'https://old.example/content/plugins/x/guide.pdf',
	]) {
		const r = move(file);
		assert.ok(r.text.includes(file), file);
		assert.deepStrictEqual([r.count, r.oldFiles], [0, 1], file);
	}
	for (const page of ['https://old.example/uploads/', 'https://old.example/themes/dark-mode/', 'https://old.example/2010/a-post/']) {
		const r = move(page);
		assert.ok(r.text.includes(page.replace(/^https:\/\/old\.example/, 'https://new.example')), page);
		assert.deepStrictEqual([r.count, r.oldFiles], [1, 0], page);
	}
	const archived = 'https://web.archive.org/web/20200101000000im_/https://old.example/content/uploads/a.png';
	assert.deepStrictEqual([move(archived).count, move(archived).oldFiles], [0, 0]);
});

test('cdxPaged counts pages without fl and drops a URL repeated across pages', async () => {
	const { cdxPaged } = require('../lib/wayback.js');
	const pages = {
		0: [['original', 'timestamp', 'urlkey'], ['https://example.org/a/', '20200101000000', 'org,example)/a'], ['https://example.org/b/', '20200102000000', 'org,example)/b']],
		1: [['original', 'timestamp', 'urlkey'], ['https://example.org/b/', '20210101000000', 'org,example)/b'], ['https://example.org/c/', '20200103000000', 'org,example)/c']],
	};
	const seen = [];
	const realFetch = global.fetch;
	global.fetch = async (url) => {
		const q = new URL(url).searchParams;
		seen.push(q);
		const body = q.get('showNumPages') ? [['numpages'], ['2']] : pages[q.get('page')];
		return new Response(JSON.stringify(body), { status: 200 });
	};
	try {
		const rows = await cdxPaged({ url: 'example.org/*', filter: ['statuscode:200'], collapse: 'urlkey', fl: 'original,timestamp' });
		assert.deepStrictEqual(rows, [
			{ original: 'https://example.org/a/', timestamp: '20200101000000' },
			{ original: 'https://example.org/b/', timestamp: '20200102000000' },
			{ original: 'https://example.org/c/', timestamp: '20200103000000' },
		]);
		assert.strictEqual(seen[0].get('fl'), null);
		assert.strictEqual(seen[1].get('fl'), 'original,timestamp,urlkey');
	} finally {
		global.fetch = realFetch;
	}
});
