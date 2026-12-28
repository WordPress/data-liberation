#!/usr/bin/env node
'use strict';

// Assemble a single WordPress eXtended RSS (WXR) file from per-post JSON + category map.
//
// Usage: node build-wxr.js --posts <dir> --categories <path.json> [--site-title "..."]
//                          [--site-url <root>] [--description "..."] [--status publish|draft]
//                          [--pages <dir>] [--out path.wxr]
//
// Imports cleanly via WP admin → Tools → Import → WordPress. Each post becomes a real
// post_type=post with publish date, author, categories, featured image, and body content.
//
// Authors: every distinct `author` string in the per-post JSON becomes a <wp:author> at the
// channel level, with a slug derived from the name. Importer will create the WP user account
// if it doesn't exist (or let the admin map to an existing one at import time).
//
// Featured images: each post's `featuredImage` URL becomes a <wp:attachment> item; the post
// references it via _thumbnail_id postmeta. WP's importer fetches and sideloads the URL
// during import (with the "Download and import file attachments" checkbox).
//
// Pages (--pages <dir>, optional): each JSON there becomes a post_type=page item in the same
// file, with menu_order from `menuOrder` and a parent from `parentPath` (the parent page's
// path, e.g. "/about/"), linked when the parent is in the same directory. Comments closed,
// no categories or tags. Without --pages the output is unchanged.
//
// Tags: a post may carry an optional `tags` array (strings, or { slug, name }). Each distinct
// tag becomes a channel-level <wp:tag> and a <category domain="post_tag"> on the post.

const fs = require('fs');
const path = require('path');

function parseArgs(argv) {
	const args = {
		posts: null, categories: null, out: 'blog.wxr',
		siteTitle: '', siteUrl: '', description: 'Imported blog', status: 'publish',
	};
	const rest = argv.slice(2);
	for (let i = 0; i < rest.length; i++) {
		const a = rest[i];
		if (a === '--posts') { args.posts = rest[++i]; continue; }
		if (a === '--categories') { args.categories = rest[++i]; continue; }
		if (a === '--pages') { args.pages = rest[++i]; continue; }
		if (a === '--site-title') { args.siteTitle = rest[++i]; continue; }
		if (a === '--site-url') { args.siteUrl = rest[++i]; continue; }
		if (a === '--description') { args.description = rest[++i]; continue; }
		if (a === '--status') { args.status = rest[++i]; continue; }
		if (a === '--out') { args.out = rest[++i]; continue; }
		if (a === '-h' || a === '--help') { args.help = true; continue; }
	}
	return args;
}

function slugify(s) {
	return (s || '').toLowerCase()
		.normalize('NFKD').replace(/[̀-ͯ]/g, '') // strip diacritics
		.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

function cdata(s) {
	const v = (s || '').toString();
	// CDATA can hold anything except a literal "]]>" — split that across two sections if it appears.
	return '<![CDATA[' + v.replace(/]]>/g, ']]]]><![CDATA[>') + ']]>';
}

function xmlEscape(s) {
	return (s || '').toString()
		.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function rfc822(iso) {
	const d = new Date(iso);
	if (isNaN(d.getTime())) return new Date(0).toUTCString().replace('GMT', '+0000');
	return d.toUTCString().replace('GMT', '+0000');
}

function wpDate(iso) {
	// WP wants 'YYYY-MM-DD HH:MM:SS'.
	const d = new Date(iso);
	if (isNaN(d.getTime())) return '1970-01-01 00:00:00';
	const pad = (n) => String(n).padStart(2, '0');
	return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

function buildAuthor(name, idx) {
	const login = slugify(name);
	const parts = name.split(/\s+/);
	const first = parts[0] || '';
	const last = parts.slice(1).join(' ');
	return `
		<wp:author>
			<wp:author_id>${idx + 1}</wp:author_id>
			<wp:author_login>${cdata(login)}</wp:author_login>
			<wp:author_email>${cdata('')}</wp:author_email>
			<wp:author_display_name>${cdata(name)}</wp:author_display_name>
			<wp:author_first_name>${cdata(first)}</wp:author_first_name>
			<wp:author_last_name>${cdata(last)}</wp:author_last_name>
		</wp:author>`;
}

function buildCategory(cat, idx) {
	return `
		<wp:category>
			<wp:term_id>${idx + 2}</wp:term_id>
			<wp:category_nicename>${cdata(cat.slug)}</wp:category_nicename>
			<wp:category_parent>${cdata('')}</wp:category_parent>
			<wp:cat_name>${cdata(cat.name)}</wp:cat_name>
		</wp:category>`;
}

function buildTag(tag, idx) {
	return `
		<wp:tag>
			<wp:term_id>${idx}</wp:term_id>
			<wp:tag_slug>${cdata(tag.slug)}</wp:tag_slug>
			<wp:tag_name>${cdata(tag.name)}</wp:tag_name>
		</wp:tag>`;
}

// Post `tags` entries → [{ slug, name }]; accepts strings or objects.
function normalizeTags(tags) {
	return (Array.isArray(tags) ? tags : [])
		.map((t) => (typeof t === 'string' ? { name: t } : t || {}))
		.filter((t) => t.name)
		.map((t) => ({ slug: t.slug || slugify(t.name), name: t.name }))
		.filter((t) => t.slug);
}

function buildAttachment(post, postId, attId, siteUrl) {
	if (!post.featuredImage) return '';
	const filename = (post.featuredImage.split('/').pop() || 'image').split('?')[0];
	return `
	<item>
		<title>${xmlEscape(filename)}</title>
		<link>${xmlEscape(post.featuredImage)}</link>
		<pubDate>${xmlEscape(rfc822(post.date))}</pubDate>
		<dc:creator>${cdata(slugify(post.author))}</dc:creator>
		<guid isPermaLink="false">${xmlEscape(post.featuredImage)}</guid>
		<description></description>
		<content:encoded>${cdata('')}</content:encoded>
		<excerpt:encoded>${cdata('')}</excerpt:encoded>
		<wp:post_id>${attId}</wp:post_id>
		<wp:post_date>${cdata(wpDate(post.date))}</wp:post_date>
		<wp:post_date_gmt>${cdata(wpDate(post.date))}</wp:post_date_gmt>
		<wp:post_modified>${cdata(wpDate(post.dateModified || post.date))}</wp:post_modified>
		<wp:post_modified_gmt>${cdata(wpDate(post.dateModified || post.date))}</wp:post_modified_gmt>
		<wp:comment_status>${cdata('closed')}</wp:comment_status>
		<wp:ping_status>${cdata('closed')}</wp:ping_status>
		<wp:post_name>${cdata(slugify(filename.replace(/\.[a-z]+$/i, '')))}</wp:post_name>
		<wp:status>${cdata('inherit')}</wp:status>
		<wp:post_parent>${postId}</wp:post_parent>
		<wp:menu_order>0</wp:menu_order>
		<wp:post_type>${cdata('attachment')}</wp:post_type>
		<wp:post_password>${cdata('')}</wp:post_password>
		<wp:is_sticky>0</wp:is_sticky>
		<wp:attachment_url>${cdata(post.featuredImage)}</wp:attachment_url>
	</item>`;
}

function buildPost(post, postId, attId, postCategories, status, page = null) {
	const catTags = postCategories.map((c) =>
		`\n\t\t<category domain="category" nicename="${xmlEscape(c.slug)}">${cdata(c.name)}</category>`
	).join('') + normalizeTags(post.tags).map((t) =>
		`\n\t\t<category domain="post_tag" nicename="${xmlEscape(t.slug)}">${cdata(t.name)}</category>`
	).join('');

	const postmeta = attId
		? `\n\t\t<wp:postmeta>\n\t\t\t<wp:meta_key>${cdata('_thumbnail_id')}</wp:meta_key>\n\t\t\t<wp:meta_value>${cdata(String(attId))}</wp:meta_value>\n\t\t</wp:postmeta>`
		: '';

	return `
	<item>
		<title>${xmlEscape(post.title)}</title>
		<link>${xmlEscape(post.url)}</link>
		<pubDate>${xmlEscape(rfc822(post.date))}</pubDate>
		<dc:creator>${cdata(slugify(post.author))}</dc:creator>
		<guid isPermaLink="false">${xmlEscape(post.url)}</guid>
		<description>${cdata(post.description || '')}</description>
		<content:encoded>${cdata(post.body)}</content:encoded>
		<excerpt:encoded>${cdata(post.description || '')}</excerpt:encoded>
		<wp:post_id>${postId}</wp:post_id>
		<wp:post_date>${cdata(wpDate(post.date))}</wp:post_date>
		<wp:post_date_gmt>${cdata(wpDate(post.date))}</wp:post_date_gmt>
		<wp:post_modified>${cdata(wpDate(post.dateModified || post.date))}</wp:post_modified>
		<wp:post_modified_gmt>${cdata(wpDate(post.dateModified || post.date))}</wp:post_modified_gmt>
		<wp:comment_status>${cdata(page ? 'closed' : 'open')}</wp:comment_status>
		<wp:ping_status>${cdata(page ? 'closed' : 'open')}</wp:ping_status>
		<wp:post_name>${cdata(post.slug)}</wp:post_name>
		<wp:status>${cdata(status)}</wp:status>
		<wp:post_parent>${page ? page.parentId : 0}</wp:post_parent>
		<wp:menu_order>${page ? page.menuOrder : 0}</wp:menu_order>
		<wp:post_type>${cdata(page ? 'page' : 'post')}</wp:post_type>
		<wp:post_password>${cdata('')}</wp:post_password>
		<wp:is_sticky>0</wp:is_sticky>${catTags}${postmeta}
	</item>`;
}

function main() {
	const args = parseArgs(process.argv);
	if (!args.posts || !args.categories || args.help) {
		process.stderr.write('Usage: node build-wxr.js --posts <dir> --categories <path.json> [--pages <dir>] [--site-title "..."] [--site-url <root>] [--description "..."] [--status publish|draft] [--out path.wxr]\n');
		process.exit(args.help ? 0 : 2);
	}
	if (!['publish', 'draft'].includes(args.status)) {
		process.stderr.write(`--status must be "publish" or "draft", got "${args.status}"\n`);
		process.exit(2);
	}

	// Load category map.
	const catMap = JSON.parse(fs.readFileSync(args.categories, 'utf8'));
	const categories = catMap.categories || [];
	const siteUrl = args.siteUrl || catMap.root || '';
	const siteTitle = args.siteTitle || 'Imported blog';

	// post-slug → [category, ...]
	const postCats = {};
	for (const c of categories) {
		for (const slug of c.posts) {
			if (!postCats[slug]) postCats[slug] = [];
			postCats[slug].push({ slug: c.slug, name: c.name });
		}
	}

	// Load all post JSON files.
	const postFiles = fs.readdirSync(args.posts)
		.filter((f) => f.endsWith('.json') && f !== 'categories.json')
		.sort();
	const posts = postFiles.map((f) => JSON.parse(fs.readFileSync(path.join(args.posts, f), 'utf8')));
	const pages = args.pages && fs.existsSync(args.pages)
		? fs.readdirSync(args.pages).filter((f) => f.endsWith('.json')).sort().map((f) => JSON.parse(fs.readFileSync(path.join(args.pages, f), 'utf8')))
		: [];

	// Distinct authors.
	const authorSet = new Set([...posts, ...pages].map((p) => p.author).filter(Boolean));
	const authors = [...authorSet];
	// Items with no author (pages rarely show a byline) go to the only author when there is
	// exactly one; a blank dc:creator can stall importers' author-mapping step.
	if (authors.length === 1) for (const p of [...posts, ...pages]) if (!p.author) p.author = authors[0];

	// Distinct tags (by slug, first name wins). Term ids continue after the categories'.
	const tagMap = new Map();
	for (const p of posts) for (const t of normalizeTags(p.tags)) if (!tagMap.has(t.slug)) tagMap.set(t.slug, t);
	const tags = [...tagMap.values()];

	// Build items.
	let nextPostId = 1000;
	let nextAttId = 5000;
	const items = [];
	let attachments = 0;
	for (const p of posts) {
		const postId = nextPostId++;
		const attId = p.featuredImage ? nextAttId++ : 0;
		if (attId) { items.push(buildAttachment(p, postId, attId, siteUrl)); attachments++; }
		items.push(buildPost(p, postId, attId, postCats[p.slug] || [], args.status));
	}

	// Pages: ids first, so children can point at parents listed after them.
	const pageId = new Map();
	const pagePath = (p) => (p.front ? '/' : (p.parentPath || '/') + p.slug + '/');
	let nextPageId = 3000;
	for (const p of pages) pageId.set(pagePath(p), nextPageId++);
	let orphans = 0;
	for (const p of pages) {
		const postId = pageId.get(pagePath(p));
		const parentId = p.parentPath ? pageId.get(p.parentPath) || 0 : 0;
		if (p.parentPath && !parentId) orphans++;
		const attId = p.featuredImage ? nextAttId++ : 0;
		if (attId) { items.push(buildAttachment(p, postId, attId, siteUrl)); attachments++; }
		items.push(buildPost(p, postId, attId, [], args.status, { parentId, menuOrder: p.menuOrder || 0 }));
	}

	const wxr = `<?xml version="1.0" encoding="UTF-8" ?>
<rss version="2.0"
	xmlns:excerpt="http://wordpress.org/export/1.2/excerpt/"
	xmlns:content="http://purl.org/rss/1.0/modules/content/"
	xmlns:wfw="http://wellformedweb.org/CommentAPI/"
	xmlns:dc="http://purl.org/dc/elements/1.1/"
	xmlns:wp="http://wordpress.org/export/1.2/">
	<channel>
		<title>${xmlEscape(siteTitle)}</title>
		<link>${xmlEscape(siteUrl)}</link>
		<description>${xmlEscape(args.description)}</description>
		<pubDate>${xmlEscape(new Date().toUTCString().replace('GMT', '+0000'))}</pubDate>
		<language>en-US</language>
		<wp:wxr_version>1.2</wp:wxr_version>
		<wp:base_site_url>${xmlEscape(siteUrl)}</wp:base_site_url>
		<wp:base_blog_url>${xmlEscape(siteUrl)}</wp:base_blog_url>
${authors.map(buildAuthor).join('')}
${categories.map(buildCategory).join('')}${tags.map((t, i) => buildTag(t, categories.length + 2 + i)).join('')}
${items.join('')}
	</channel>
</rss>
`;

	fs.writeFileSync(args.out, wxr);
	process.stderr.write(`Wrote ${args.out}\n`);
	process.stderr.write(`  ${posts.length} ${args.status} posts, ${authors.length} author${authors.length === 1 ? '' : 's'}, ${categories.length} categor${categories.length === 1 ? 'y' : 'ies'}, ${tags.length} tag${tags.length === 1 ? '' : 's'}\n`);
	if (pages.length) process.stderr.write(`  ${pages.length} ${args.status} page${pages.length === 1 ? '' : 's'}${orphans ? ` (${orphans} whose parent page isn't in the file: imported at the top level)` : ''}\n`);
	process.stderr.write(`  ${attachments} attachment${attachments === 1 ? '' : 's'} (one per ${pages.length ? 'post or page' : 'post'} with a featured image)\n`);
}

main();
