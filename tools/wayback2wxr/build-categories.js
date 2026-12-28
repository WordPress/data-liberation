#!/usr/bin/env node
'use strict';

// Sort each post's terms into categories and tags, for lib/build-wxr.js.
// No network, no category-page crawling.
//
// Usage: node build-categories.js [--work-dir output/wayback-blog] [--posts dir] [--root url]
//                                 [--out file] [--include-unconfirmed]
//
// Categories:
//   1. a[rel~="category"] links on the archived post page (post.categories).
//   2. For posts with no category links (page never archived, or theme hides them): feed
//      <category> terms that match a category name seen on some archived page.
// Tags:
//   1. rel="tag" links on the archived post page (_wayback.pageTags).
//   2. Every feed term that never appears as a category on an archived page. RSS mixes
//      categories and tags; a term that no archived page shows as a category is treated as
//      a tag. --include-unconfirmed makes those terms categories instead (only for posts
//      that had no category links of their own; on posts that did, leftover terms are tags).
//
// Writes <out> (default <work-dir>/categories.json):
//   { root, categories: [{ slug, name, url, posts }], tags: [{ slug, name, posts }], unconfirmed: [name] }
// and sets `tags` ([{ slug, name }]) in every post JSON, overwriting earlier runs.

const fs = require('fs');
const path = require('path');
const { slugifyTitle } = require('./lib/wp');

function parseArgs(argv) {
	const args = { workDir: 'output/wayback-blog', posts: null, root: null, out: null, includeUnconfirmed: false };
	const rest = argv.slice(2);
	for (let i = 0; i < rest.length; i++) {
		const a = rest[i];
		if (a === '--work-dir') { args.workDir = rest[++i]; continue; }
		if (a === '--posts') { args.posts = rest[++i]; continue; }
		if (a === '--root') { args.root = rest[++i]; continue; }
		if (a === '--out') { args.out = rest[++i]; continue; }
		if (a === '--include-unconfirmed') { args.includeUnconfirmed = true; continue; }
		if (a === '-h' || a === '--help') { args.help = true; continue; }
	}
	return args;
}

function main() {
	const args = parseArgs(process.argv);
	if (args.help) {
		process.stderr.write('Usage: node build-categories.js [--work-dir dir] [--posts dir] [--root url] [--out file] [--include-unconfirmed]\n');
		process.exit(0);
	}
	const postsDir = args.posts || path.join(args.workDir, 'posts');
	const out = args.out || path.join(args.workDir, 'categories.json');
	let root = args.root;
	if (!root) {
		try { root = JSON.parse(fs.readFileSync(path.join(args.workDir, 'discovery.json'), 'utf8')).root; } catch {}
	}

	const files = fs.readdirSync(postsDir).filter((f) => f.endsWith('.json') && f !== 'categories.json').sort();
	const posts = files.map((f) => ({ file: path.join(postsDir, f), post: JSON.parse(fs.readFileSync(path.join(postsDir, f), 'utf8')) }));

	const cats = new Map(); // slug → { slug, name, url, posts: Set }
	const addCat = (c, postSlug) => {
		if (!cats.has(c.slug)) cats.set(c.slug, { slug: c.slug, name: c.name, url: c.url || '', posts: new Set() });
		cats.get(c.slug).posts.add(postSlug);
	};
	for (const { post } of posts) for (const c of post.categories || []) addCat(c, post.slug);
	const knownByName = new Map([...cats.values()].map((c) => [c.name.toLowerCase(), c]));

	const tagIndex = new Map(); // slug → { slug, name, posts: Set }
	const unconfirmed = new Set();
	let catsFromFeed = 0;
	for (const { post } of posts) {
		const w = post._wayback || {};
		const hasPageCats = (post.categories || []).length > 0;
		const tags = new Map();
		for (const t of w.pageTags || []) tags.set(t.slug, t);
		for (const term of w.feedTerms || []) {
			const known = knownByName.get(term.toLowerCase());
			if (known) {
				if (!hasPageCats) { addCat(known, post.slug); catsFromFeed++; }
				continue;
			}
			if (!hasPageCats) {
				unconfirmed.add(term);
				if (args.includeUnconfirmed) { addCat({ slug: slugifyTitle(term), name: term, url: '' }, post.slug); continue; }
			}
			const slug = slugifyTitle(term);
			if (slug && ![...tags.values()].some((t) => t.name.toLowerCase() === term.toLowerCase())) tags.set(slug, { slug, name: term });
		}
		post.tags = [...tags.values()];
		for (const t of post.tags) {
			if (!tagIndex.has(t.slug)) tagIndex.set(t.slug, { slug: t.slug, name: t.name, posts: new Set() });
			tagIndex.get(t.slug).posts.add(post.slug);
		}
	}

	for (const { file, post } of posts) fs.writeFileSync(file, JSON.stringify(post, null, 2) + '\n');

	const byName = (a, b) => a.name.localeCompare(b.name);
	const result = {
		root: root || '',
		categories: [...cats.values()].sort(byName).map((c) => ({ slug: c.slug, name: c.name, url: c.url, posts: [...c.posts].sort() })),
		tags: [...tagIndex.values()].sort(byName).map((t) => ({ slug: t.slug, name: t.name, posts: [...t.posts].sort() })),
		unconfirmed: [...unconfirmed].sort((a, b) => a.localeCompare(b)),
	};
	fs.writeFileSync(out, JSON.stringify(result, null, 2) + '\n');

	const uncategorized = posts.filter(({ post }) => !result.categories.some((c) => c.posts.includes(post.slug))).length;
	process.stderr.write(`Wrote ${out} and set tags on ${posts.length} post file(s)\n`);
	process.stderr.write(`  ${result.categories.length} categories (${catsFromFeed} assignments from feed terms), ${result.tags.length} tags\n`);
	if (uncategorized) process.stderr.write(`  ${uncategorized} post(s) with no category — WordPress will file them under Uncategorized\n`);
	if (result.unconfirmed.length) {
		const as = args.includeUnconfirmed ? 'imported as categories (--include-unconfirmed)' : 'imported as tags';
		process.stderr.write(`  ${result.unconfirmed.length} feed term(s) never seen as a category on an archived page, ${as}:\n`);
		process.stderr.write(`    ${result.unconfirmed.join(', ')}\n`);
		if (!args.includeUnconfirmed) process.stderr.write('  Re-run with --include-unconfirmed if the site used these as categories.\n');
	}
}

main();
