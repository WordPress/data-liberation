'use strict';

// WordPress-specific parsing: permalink classification, RSS feed parsing, post metadata,
// and body cleaning. No network access here — see lib/wayback.js for that.

const { parseHTML, DOMParser } = require('linkedom');
const { parseCaptureUrl } = require('./wayback');

// ---------------------------------------------------------------------------
// URLs

function bareHost(host) { return (host || '').toLowerCase().replace(/^www\./, ''); }

function normPathSegment(s) {
	try { return encodeURI(decodeURI(s)).toLowerCase(); } catch { return s.toLowerCase(); }
}

// Stable key for "same page" comparisons: bare host + normalized path with trailing slash.
function pageKey(u) {
	try {
		const url = new URL(u);
		const p = url.pathname.split('/').map(normPathSegment).join('/').replace(/\/?$/, '/');
		const q = url.searchParams.has('p') ? `?p=${url.searchParams.get('p')}` : '';
		return bareHost(url.host) + p + q;
	} catch { return u; }
}

const RESERVED_SLUGS = new Set(['page', 'feed', 'amp', 'embed', 'trackback', 'comment-page-1']);

// Classify a captured URL. Returns { keep: true, kind, slug, year, month, day, id } or
// { keep: false, reason }.
function classifyUrl(u, siteHost) {
	let url;
	try { url = new URL(u); } catch { return { keep: false, reason: 'unparseable' }; }
	if (bareHost(url.host) !== bareHost(siteHost)) return { keep: false, reason: 'other host' };

	const path = url.pathname.replace(/\/{2,}/g, '/');
	if (url.search) {
		const params = [...url.searchParams.keys()];
		if (params.length === 1 && params[0] === 'p' && /^\d+$/.test(url.searchParams.get('p'))
			&& (path === '/' || path === '/index.php')) {
			return { keep: true, kind: 'p', id: url.searchParams.get('p'), slug: '' };
		}
		return { keep: false, reason: 'query string' };
	}

	const m = /^\/(\d{4})\/(\d{2})\/(?:(\d{2})\/)?([^/]+)\/?$/.exec(path);
	if (!m) {
		if (/\/feed\/?$|\/(rss|atom|rdf)\/?$/.test(path)) return { keep: false, reason: 'feed' };
		if (/\/attachment\/|\/\d{4}\/\d{2}\/(\d{2}\/)?[^/]+\/[^/]+\/?$/.test(path)) return { keep: false, reason: 'attachment or sub-page' };
		if (/^\/(category|tag|author|page|\d{4})\//.test(path)) return { keep: false, reason: 'archive' };
		return { keep: false, reason: 'not a post permalink' };
	}
	const [, year, month, day, rawSlug] = m;
	const slug = normPathSegment(rawSlug);
	if (+year < 1995 || +year > 2100 || +month < 1 || +month > 12) return { keep: false, reason: 'not a post permalink' };
	if (/^\d{1,2}$/.test(slug)) return { keep: false, reason: 'archive' };
	if (RESERVED_SLUGS.has(slug) || /^comment-page-\d+$/.test(slug)) return { keep: false, reason: 'archive' };
	return { keep: true, kind: 'permalink', slug, year, month, day: day || '' };
}

// A captured URL whose path is one segment (/slug/), the shape of /%postname%/ permalinks
// — and of pages. Returns the raw segment, or '' (root, deeper paths, files, query strings).
const NOT_POST_SEGMENTS = new Set(['feed', 'page', 'comments', 'search', 'wp-admin', 'wp-content', 'wp-includes', 'wp-json', 'sitemap', 'amp', 'embed', 'trackback']);
function singleSegment(u, siteHost) {
	let url;
	try { url = new URL(u); } catch { return ''; }
	if (bareHost(url.host) !== bareHost(siteHost) || url.search) return '';
	const m = /^\/([^/]+)\/?$/.exec(url.pathname.replace(/\/{2,}/g, '/'));
	if (!m || m[1].includes('.') || NOT_POST_SEGMENTS.has(m[1].toLowerCase())) return '';
	return m[1];
}

// WordPress body classes: 'post' for a single post, 'page' for a static page, '' when the
// theme prints no body classes (callers then treat it as a post).
function pageType(doc) {
	const cls = doc.body ? (doc.body.getAttribute('class') || '') : '';
	if (/\bsingle-post\b|\bpostid-\d+\b/.test(cls)) return 'post';
	if (/\bpage-id-\d+\b/.test(cls)) return 'page';
	return '';
}

// The static page set as the blog's posts page (body class "blog" without "home").
function isPostsPage(doc) {
	const cls = doc.body ? (doc.body.getAttribute('class') || '') : '';
	return /\bblog\b/.test(cls) && !/\bhome\b/.test(cls);
}

// The site's main menu, in order: [{ url, title, depth }] (depth 0 = top level). Archived
// links are un-archived; skip links ("#content") are left out.
const MENU_SELECTORS = ['#access', '#site-navigation', '.main-navigation', '#primary-menu', '.primary-navigation', 'header nav', 'nav'];
function navMenu(doc, pageUrl) {
	for (const sel of MENU_SELECTORS) {
		const nav = doc.querySelector(sel);
		if (!nav) continue;
		const items = [];
		const seen = new Set();
		for (const a of nav.querySelectorAll('a[href]')) {
			const href = a.getAttribute('href') || '';
			if (!href || href.startsWith('#') || /^(mailto|tel|javascript):/i.test(href)) continue;
			const url = unarchive(href, pageUrl);
			const key = pageKey(url);
			if (seen.has(key)) continue;
			seen.add(key);
			let depth = 0;
			for (let el = a.parentElement; el && el !== nav; el = el.parentElement) if (el.tagName === 'UL' || el.tagName === 'OL') depth++;
			items.push({ url, title: cleanText(a.textContent), depth: Math.max(0, depth - 1) });
		}
		if (items.length) return items;
	}
	return [];
}

// A <form> → { fields: [{ type, label, required, options }], button } for a Jetpack form,
// or null for forms that aren't contact forms (search, login, comment, subscribe).
const EMAIL_HINT = /\b(e-?mail|courriel|correo)\b/i;
const PHONE_HINT = /\b(phone|telephone|tel|mobile|cell)\b/i;
const NAME_HINT = /\b(name|first|last|nombre|nom)\b/i;
const PAYMENT_HINT = /\b(card|cardholder|cvc|cvv|stripe|paypal|donat\w*|amount|payment|billing)\b|give-form|wpforms-payment|charitable/i;
function formSpec(form) {
	const doc = form.ownerDocument;
	// Payment and donation forms have no Jetpack contact-form equivalent: a placeholder instead.
	const formHints = `${form.getAttribute('class') || ''} ${form.getAttribute('id') || ''} ${[...form.querySelectorAll('input, select, label')].map((e) => `${e.getAttribute('name') || ''} ${e.textContent || ''}`).join(' ')}`;
	if (PAYMENT_HINT.test(formHints.replace(/_/g, ' '))) return { payment: true, fields: [], button: '' };
	const fields = [];
	const groups = new Map();
	let button = '';
	for (const b of form.querySelectorAll('button')) if (!button && /submit|^$/i.test(b.getAttribute('type') || '')) button = cleanText(b.textContent);
	for (const el of form.querySelectorAll('input, textarea, select')) {
		const tag = el.tagName.toLowerCase();
		const type = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : tag;
		const name = el.getAttribute('name') || '';
		if (['submit', 'image'].includes(type)) { button = button || el.getAttribute('value') || el.getAttribute('alt') || ''; continue; }
		if (['hidden', 'button', 'reset'].includes(type)) continue;
		// Anti-spam traps, hidden from people.
		if (/honey|\bhp\b|ak_hp|nospam/i.test(`${name} ${el.getAttribute('id') || ''}`) || el.closest('[style*="display:none"], [style*="display: none"], [aria-hidden="true"]')) continue;
		if (name === 's' || name === 'log' || name === 'pwd' || type === 'password' || name === 'comment') return null;
		const id = el.getAttribute('id');
		let raw = '';
		const forLabel = id ? doc.querySelector(`label[for="${id}"]`) : null;
		if (forLabel) raw = forLabel.textContent;
		else if (el.closest('label')) raw = el.closest('label').textContent;
		raw = cleanText(raw || el.getAttribute('aria-label') || '');
		let label = raw.replace(/\s*\*\s*/g, ' ').replace(/\s*\(?\brequired\b\)?\s*/gi, ' ').replace(/[:\s]+$/, '').trim() || cleanText(el.getAttribute('placeholder') || '');
		if (!label && name) {
			const word = name.replace(/\[\]$/, '').split(/[_\-\[\]]+/).filter(Boolean).pop() || '';
			label = word.charAt(0).toUpperCase() + word.slice(1);
		}
		const required = el.hasAttribute('required') || el.getAttribute('aria-required') === 'true' || /\*|\brequired\b/i.test(raw);
		if (type === 'radio' || type === 'checkbox') {
			const key = name || label;
			const opt = cleanText((el.closest('label') || {}).textContent || el.getAttribute('value') || label);
			if (!groups.has(key)) {
				const f = { type, label: name ? (name.split(/[_\-\[\]]+/).filter(Boolean).pop() || label) : label, required, options: [] };
				groups.set(key, f);
				fields.push(f);
			}
			groups.get(key).options.push(opt);
			continue;
		}
		const hint = `${label} ${name} ${el.getAttribute('placeholder') || ''}`;
		let t = 'text';
		if (type === 'email' || EMAIL_HINT.test(hint)) t = 'email';
		else if (type === 'tel' || PHONE_HINT.test(hint)) t = 'telephone';
		else if (type === 'url') t = 'url';
		else if (type === 'date') t = 'date';
		else if (type === 'textarea') t = 'textarea';
		else if (type === 'select') t = 'select';
		else if (type === 'file') t = 'file';
		else if (NAME_HINT.test(hint)) t = 'name';
		if (/honey/i.test(label)) continue;
		// Machine names (g7, field_3) say nothing: use the field type's usual label.
		if (!label || /^[a-z]{0,2}\d+$/i.test(label) || /^(field|input)\d*$/i.test(label)) {
			label = { textarea: 'Message', email: 'Email', name: 'Name', telephone: 'Phone', url: 'Website', date: 'Date' }[t] || 'Field';
		}
		const f = { type: t, label, required };
		if (t === 'select') f.options = [...el.querySelectorAll('option')].map((o) => cleanText(o.textContent)).filter(Boolean);
		fields.push(f);
	}
	// A lone checkbox is a checkbox, not a multi-choice group.
	for (const f of fields) {
		if (f.type === 'checkbox' && f.options.length === 1) { f.label = f.options[0]; delete f.options; }
		else if (f.type === 'checkbox') f.type = 'checkbox-multiple';
	}
	if (!fields.some((f) => f.type !== 'checkbox')) return null;
	return { fields, button: button || 'Submit' };
}

// Rough port of WordPress's sanitize_title for slugs we have to derive from a title.
function slugifyTitle(s) {
	return (s || '').toLowerCase()
		.normalize('NFKD').replace(/[̀-ͯ]/g, '')
		.replace(/&[a-z#0-9]+;/g, '')
		.replace(/[^a-z0-9\s-]/g, '')
		.trim().replace(/[\s-]+/g, '-');
}

// ---------------------------------------------------------------------------
// Feed

function rfc822ToIso(s) {
	const d = new Date(s);
	return isNaN(d.getTime()) ? '' : d.toISOString();
}

function textOf(el, tag) {
	const e = el.getElementsByTagName(tag)[0];
	return e ? e.textContent.trim() : '';
}

// RSS 2.0 (WordPress /feed/) → { title, link, items: [{ link, guid, title, date, author,
// terms, description, content }] }.
function parseFeed(xml) {
	const doc = new DOMParser().parseFromString(xml, 'text/xml');
	const channel = doc.getElementsByTagName('channel')[0];
	if (!channel) return null;
	const items = [...doc.getElementsByTagName('item')].map((it) => ({
		link: textOf(it, 'link'),
		guid: textOf(it, 'guid'),
		title: textOf(it, 'title'),
		date: rfc822ToIso(textOf(it, 'pubDate')),
		author: textOf(it, 'dc:creator'),
		terms: [...it.getElementsByTagName('category')].map((c) => c.textContent.trim()).filter(Boolean),
		description: textOf(it, 'description'),
		content: textOf(it, 'content:encoded'),
	}));
	return { title: textOf(channel, 'title'), link: textOf(channel, 'link'), items };
}

// ---------------------------------------------------------------------------
// HTML helpers

function parseDoc(html) {
	return parseHTML(html).document;
}

function attr(doc, selector, name) {
	const el = doc.querySelector(selector);
	const v = el && el.getAttribute(name);
	return v ? v.trim() : '';
}

function meta(doc, key) {
	return attr(doc, `meta[property="${key}"]`, 'content') || attr(doc, `meta[name="${key}"]`, 'content');
}

function cleanText(s) { return (s || '').replace(/\s+/g, ' ').trim(); }

// Images WordPress uses as a placeholder og:image when a post has no featured image, and the
// share card WordPress.com / Jetpack generates from the site's logo and name (s0.wp.com/_si/).
function isPlaceholderImage(u) {
	return !u || /s0\.wp\.com\/i\/|s0\.wp\.com\/_si\/|\/i\/blank\.jpg|gravatar\.com|s\.w\.org\/|\/wp-includes\/|\/wp-content\/(plugins|themes)\/|webclip\.png|blavatar/i.test(u);
}

// Is this image the site icon the page declares? Jetpack and SEO plugins fall back to the
// icon for og:image on posts with no featured image. Any size, on the site or through Photon.
function isSiteIcon(doc, image, pageUrl) {
	const icons = [
		...[...doc.querySelectorAll('link[rel~="icon"], link[rel="apple-touch-icon"], link[rel="apple-touch-icon-precomposed"]')].map((el) => el.getAttribute('href')),
		meta(doc, 'msapplication-TileImage'),
	];
	try {
		const target = image && unarchive(image, pageUrl);
		return !!target && icons.some((href) => href && sameUpload(unarchive(href, pageUrl), target));
	} catch { return false; }
}

// Metadata from a rendered single-post page. Every field may be '' — callers fill gaps
// from the feed / permalink.
function extractMeta(doc, pageUrl) {
	const article = doc.querySelector('article.post, article.type-post, article[id^="post-"], article') || doc;

	const title = cleanText((doc.querySelector('h1.entry-title') || article.querySelector('.entry-title') || {}).textContent)
		|| meta(doc, 'og:title');

	const date = attr(article, 'time.entry-date.published[datetime]', 'datetime')
		|| attr(article, 'time.entry-date[datetime]', 'datetime')
		|| attr(doc, 'time.entry-date[datetime]', 'datetime')
		|| meta(doc, 'article:published_time');
	const dateModified = attr(article, 'time.updated[datetime]', 'datetime') || meta(doc, 'article:modified_time');

	let author = '';
	for (const sel of ['.byline .author a', '.byline .fn', '.author.vcard a', '.author.vcard', '.byline a', '.author a', '.byline', '.author']) {
		const scopes = article === doc ? [doc] : [article, doc];
		for (const scope of scopes) {
			for (const el of scope.querySelectorAll(sel)) {
				if (el.closest('.comment, .comments-area, #comments, .comment-author')) continue;
				const t = cleanText(el.textContent).replace(/^(posted\s+)?by\s+/i, '');
				if (t && t.length < 80) { author = t; break; }
			}
			if (author) break;
		}
		if (author) break;
	}
	if (!author) author = meta(doc, 'author');

	let featuredImage = meta(doc, 'og:image');
	if (isPlaceholderImage(featuredImage) || isSiteIcon(doc, featuredImage, pageUrl)) featuredImage = '';

	const description = meta(doc, 'description') || meta(doc, 'og:description');
	const canonical = attr(doc, 'link[rel="canonical"]', 'href') || meta(doc, 'og:url');

	const cats = new Map();
	const catScope = article.querySelectorAll('a[rel~="category"]').length ? article : doc;
	for (const a of catScope.querySelectorAll('a[rel~="category"]')) {
		const name = cleanText(a.textContent);
		const href = unarchive(a.getAttribute('href') || '', pageUrl);
		if (!name) continue;
		let slug = '';
		try {
			const u = new URL(href);
			const m = /\/category\/(?:.+\/)?([^/]+)\/?$/.exec(u.pathname);
			slug = m ? normPathSegment(m[1]) : '';
		} catch {}
		if (!slug) slug = slugifyTitle(name);
		if (!cats.has(slug)) cats.set(slug, { slug, name, url: href });
	}

	// Tag links: rel="tag" without "category" (the_category() emits rel="category tag").
	const tags = new Map();
	const tagScope = article.querySelectorAll('a[rel~="tag"]').length ? article : doc;
	for (const a of tagScope.querySelectorAll('a[rel~="tag"]')) {
		if (/\bcategory\b/.test(a.getAttribute('rel') || '')) continue;
		const name = cleanText(a.textContent);
		if (!name) continue;
		let slug = '';
		try {
			const m = /\/tag\/([^/]+)\/?$/.exec(new URL(unarchive(a.getAttribute('href') || '', pageUrl)).pathname);
			slug = m ? normPathSegment(m[1]) : '';
		} catch {}
		if (!slug) slug = slugifyTitle(name);
		if (!tags.has(slug)) tags.set(slug, { slug, name });
	}

	return { title, date, dateModified, author, featuredImage, description, canonical, categories: [...cats.values()], tags: [...tags.values()] };
}

// ---------------------------------------------------------------------------
// Body

// Removed with their whole subtree: sharing, likes, related posts, ads, comments, post meta.
const JUNK_SELECTORS = [
	'script', 'style', 'noscript', 'template', 'form', 'button', 'input', 'select', 'textarea', 'svg', 'link', 'meta',
	'.sharedaddy', '.sd-sharing-enabled', '.sd-block', '.sd-like', '.sharing', '.share-buttons', '.social-share',
	'.addtoany_share_save_container', '.a2a_kit', '.shareaholic-canvas', '.heateor_sss_sharing_container', '.swp_social_panel',
	'#jp-post-flair', '.jp-post-flair', '.jp-relatedposts', '#jp-relatedposts', '.wp-block-jetpack-related-posts',
	'.post-likes-widget', '.post-likes-widget-placeholder', '.likes-widget-placeholder', '.wpl-likebox', '.jetpack-likes-widget-wrapper',
	'.wpcnt', '.wpa', '.wordads-ad-wrapper', '.wordads-tag', 'ins.adsbygoogle', '.adsbygoogle', '.code-block', '[id^="atatags-"]', '.advertisement',
	'.comments-area', '#comments', '#respond', '.comment-respond', '.comment-list',
	'.yarpp-related', '.yarpp', '.crp_related', '.related-posts', '.rp4wp-related-posts',
	'.entry-meta', '.entry-footer', '.post-navigation', '.nav-links', '.author-bio', '.author-info',
	'.wp-block-jetpack-subscriptions', '.jetpack_subscription_widget', '.screen-reader-text',
	// Jetpack's "thank you" message, in the page next to the form but only shown after a submission.
	'.contact-form-submission',
];

const KEEP_TAGS = new Set([
	'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'cite', 'ul', 'ol', 'li', 'dl', 'dt', 'dd',
	'figure', 'figcaption', 'img', 'hr', 'br', 'a', 'strong', 'em', 'b', 'i', 'u', 's', 'del', 'ins',
	'sub', 'sup', 'code', 'pre', 'mark', 'small', 'abbr',
	'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption',
	'iframe', 'video', 'audio', 'source',
]);

const KEEP_ATTRS = {
	a: ['href', 'title', 'target', 'rel'],
	img: ['src', 'alt', 'width', 'height', 'title'],
	iframe: ['src', 'width', 'height', 'title', 'allow', 'allowfullscreen', 'frameborder'],
	video: ['src', 'controls', 'poster', 'width', 'height'],
	audio: ['src', 'controls'],
	source: ['src', 'type'],
	td: ['colspan', 'rowspan'], th: ['colspan', 'rowspan'],
	ol: ['start', 'reversed'],
	blockquote: ['cite'],
	abbr: ['title'],
};

// Third-party embeds that need their class to render (WordPress turns these back into embeds).
const EMBED_CLASS = /\b(twitter-tweet|instagram-media|tiktok-embed)\b/;

function unarchive(u, base) {
	if (!u) return '';
	let abs;
	try { abs = new URL(u, base).href; } catch { return u; }
	const cap = parseCaptureUrl(abs);
	return cap ? cap.original : abs;
}

// Absolute + un-archived + same-site links pinned to the original site's origin.
function rewriteLink(href, base, siteOrigin) {
	if (!href || href.startsWith('#') || /^(mailto|tel|javascript|data):/i.test(href)) return href;
	const abs = unarchive(href, base);
	try {
		const u = new URL(abs);
		const site = new URL(siteOrigin);
		if (bareHost(u.host) === bareHost(site.host)) return site.origin + u.pathname + u.search + u.hash;
		return u.href;
	} catch { return abs; }
}

// The real image URL of an <img>, undoing lazy-load placeholders (Jetpack, a3, WP Rocket, …).
function realImgSrc(img) {
	const src = img.getAttribute('src') || '';
	if (src && !src.startsWith('data:')) return src;
	for (const a of ['data-lazy-src', 'data-src', 'data-orig-file', 'data-large-file']) {
		const v = img.getAttribute(a);
		if (v && !v.startsWith('data:')) return v.replace(/[?&]is-pending-load=1/, '').replace(/#038;/g, '&');
	}
	return src;
}

function hasBlockComments(html) { return /<!--\s*\/?wp:[a-z]/.test(html); }

// Clean a post body. Returns { html, images: [<absolute original URL>], links: n }.
// Image src attributes are set to the absolute original URL; the caller swaps in archive
// URLs with applyImageMap() once it has looked them up.
function cleanBody(rawHtml, { base, siteOrigin }) {
	const keepBlocks = hasBlockComments(rawHtml);
	const { document } = parseHTML(`<!DOCTYPE html><html><body><div id="__root">${rawHtml}</div></body></html>`);
	const root = document.getElementById('__root');

	// Contact forms become "WXRFORM<n>" paragraphs; lib/blocks.js swaps in a Jetpack form.
	const forms = [];
	if (!keepBlocks) {
		for (const f of Array.from(root.querySelectorAll('form'))) {
			if (f.closest('.wp-block-jetpack-subscriptions, .jetpack_subscription_widget, #respond, .comment-respond, .comments-area, .sharedaddy')) continue;
			const spec = formSpec(f);
			if (!spec) continue;
			const p = document.createElement('p');
			p.textContent = `WXRFORM${forms.length}`;
			forms.push(spec);
			f.replaceWith(p);
		}
	}

	for (const sel of JUNK_SELECTORS) {
		for (const el of Array.from(root.querySelectorAll(sel))) el.remove();
	}

	const images = new Set();
	for (const img of Array.from(root.querySelectorAll('img'))) {
		const src = unarchive(realImgSrc(img), base);
		if (!src || src.startsWith('data:')) { img.remove(); continue; }
		img.setAttribute('src', src);
		for (const a of Array.from(img.attributes)) {
			if (a.name === 'srcset' || a.name === 'sizes' || a.name.startsWith('data-')) img.removeAttribute(a.name);
		}
		images.add(src);
	}
	for (const el of Array.from(root.querySelectorAll('iframe, video, audio, source'))) {
		const src = el.getAttribute('src') || el.getAttribute('data-src') || '';
		if (src) el.setAttribute('src', unarchive(src, base));
	}
	let links = 0;
	for (const a of Array.from(root.querySelectorAll('a[href]'))) {
		const before = a.getAttribute('href');
		const after = rewriteLink(before, base, siteOrigin);
		if (after !== before) { a.setAttribute('href', after); links++; }
	}

	if (!keepBlocks) {
		transform(root);
		collapseEmpties(root);
	} else {
		// Block markup present: leave structure and attributes alone so blocks still validate.
		removeComments(root, (c) => !/^\s*\/?wp:[a-z]/.test(c.data));
	}

	const html = root.innerHTML.replace(/>\s+</g, '>\n<').trim();
	return { html, images: [...images], links, keptBlocks: keepBlocks, forms };
}

function removeComments(node, pred) {
	for (const child of Array.from(node.childNodes)) {
		if (child.nodeType === 8 && pred(child)) node.removeChild(child);
		else if (child.nodeType === 1) removeComments(child, pred);
	}
}

function transform(node) {
	for (const child of Array.from(node.childNodes)) {
		if (child.nodeType === 8) { node.removeChild(child); continue; }
		if (child.nodeType !== 1) continue;
		const tag = child.tagName.toLowerCase();
		transform(child);

		const keep = KEEP_ATTRS[tag] || [];
		const embedClass = tag === 'blockquote' && EMBED_CLASS.exec(child.getAttribute('class') || '');
		for (const a of Array.from(child.attributes || [])) {
			if (!keep.includes(a.name.toLowerCase())) child.removeAttribute(a.name);
		}
		if (embedClass) child.setAttribute('class', embedClass[1]);

		if (!KEEP_TAGS.has(tag)) {
			while (child.firstChild) node.insertBefore(child.firstChild, child);
			node.removeChild(child);
		}
	}
}

function collapseEmpties(root) {
	for (const el of Array.from(root.querySelectorAll('p, h1, h2, h3, h4, h5, h6, li, blockquote, figure, figcaption'))) {
		if (el.querySelector('img, hr, iframe, video, audio, table')) continue;
		if (el.textContent.replace(/ /g, ' ').trim() === '') el.remove();
	}
	for (const a of Array.from(root.querySelectorAll('a'))) {
		if (!a.querySelector('img') && a.textContent.trim() === '') a.remove();
	}
	// Loose <br>s stay: between two lines of loose text they are the line break. Ones at
	// the start or end of a paragraph are trimmed when lib/blocks.js builds it.
}

// Swap image URLs in cleaned HTML. map: original URL → replacement URL.
// WordPress keeps every upload at several sizes: name.jpg plus name-300x200.jpg etc.
// When the size a post used isn't archived, another size of the same upload will do.
function sizeFamily(u) {
	let url;
	try { url = new URL(u); } catch { return null; }
	let host = url.host;
	let pathname = url.pathname;
	if (/^i\d\.wp\.com$/i.test(host)) {
		const p = /^\/+([^/]+)(\/.*)$/.exec(pathname);
		if (!p) return null;
		[, host, pathname] = p;
	}
	// "-e1457296975760" marks an image edited (cropped, rotated) in WordPress: the original
	// upload of the same name is the closest archived copy.
	const m = /^(.*\/)([^/]+?)(?:-e\d{10,13})?(?:-(\d+)x(\d+))?(\.(?:jpe?g|png|gif|webp))$/i.exec(pathname);
	// Any uploads folder: sites can rename wp-content (/content/uploads/, /app/uploads/).
	if (!m || !/\/uploads\//.test(pathname)) return null;
	return { prefix: host + m[1] + m[2], stem: m[2], ext: m[5].toLowerCase() };
}

// Same uploaded file, at any size, on the site or through Photon (www. ignored)?
function sameUpload(a, b) {
	const fa = sizeFamily(a);
	const fb = sizeFamily(b);
	if (!fa || !fb) return false;
	const key = (f) => bareHost(f.prefix.split('/')[0]) + '/' + f.prefix.split('/').slice(1).join('/') + f.ext;
	return key(fa).toLowerCase() === key(fb).toLowerCase();
}

// Swap image URLs for their archive copies. An image linked to its own upload ("link to media
// file", often through Photon) gets the same archive URL on the link, so an image import can
// move both into the media library; the old link points at a dead file. stats
// (optional) counts those links in linksToArchive.
function applyImageMap(html, map, stats) {
	const { document } = parseHTML(`<!DOCTYPE html><html><body><div id="__root">${html}</div></body></html>`);
	const root = document.getElementById('__root');
	for (const img of root.querySelectorAll('img')) {
		const src = img.getAttribute('src');
		if (!map[src]) continue;
		img.setAttribute('src', map[src]);
		const a = img.parentNode;
		if (!a || a.nodeType !== 1 || a.tagName.toLowerCase() !== 'a' || !/^https?:\/\/web\.archive\.org\//.test(map[src])) continue;
		const href = unarchive(a.getAttribute('href') || '', src);
		if (href !== map[src] && sameUpload(href, src)) {
			a.setAttribute('href', map[src]);
			if (stats) stats.linksToArchive = (stats.linksToArchive || 0) + 1;
		}
	}
	// Block comment attrs (e.g. core/cover's "url") carry image URLs too.
	const swapInComments = (node) => {
		for (const child of Array.from(node.childNodes)) {
			if (child.nodeType === 8 && /^\s*wp:/.test(child.data)) {
				let d = child.data;
				for (const [from, to] of Object.entries(map)) d = d.split(from).join(to).split(from.replace(/\//g, '\\/')).join(to.replace(/\//g, '\\/'));
				child.data = d;
			} else if (child.nodeType === 1) swapInComments(child);
		}
	};
	swapInComments(root);
	return root.innerHTML;
}

// Point the site's own links at the new address (the site moved to another domain). Matches
// http(s), with or without www., on the old host and on the new one (to normalize those too).
// Left alone: URLs inside web.archive.org/web/<ts>/ URLs (images, captures) and file links
// (the files are fetched from the archive): /wp-content/, or a file under uploads, plugins or
// themes when wp-content is renamed. A page that is merely called /uploads/ still moves.
// Only URLs change, never text.
// Returns { text, count, oldFiles } (oldFiles: file links still on the old domain).
function relinkSite(text, oldHost, newUrl) {
	const target = new URL(newUrl);
	const esc = (h) => h.replace(/[.*+?^${}()|[\]\\]/g, (c) => '\\' + c);
	const hosts = [...new Set([bareHost(oldHost), bareHost(target.host)])].map(esc);
	const notArchived = /(?<!\/web\/\d+(?:[a-z]{2}_)?\/)/.source;
	const end = /(?=[\/"'<\]\s?#&]|$)/.source;
	const site = (list) => /https?:\/\/(?:www\.)?/.source + `(?:${list.join('|')})`;
	const seg = /[^\s"'<>?#\]&]*/.source;
	const fileLink = `\\/(?:wp-content\\/|(?:${seg}\\/)?(?:uploads|plugins|themes)\\/${seg}\\.[a-z0-9]{2,5}(?=[\\s"'<>?#\\]&]|$))`;
	const newOrigin = target.origin;
	let count = 0;
	const out = text.replace(new RegExp(notArchived + site(hosts) + end + `(?!${fileLink})`, 'gi'), (m) => {
		if (m === newOrigin) return m;
		count++;
		return newOrigin;
	});
	const oldFiles = (out.match(new RegExp(notArchived + site([hosts[0]]) + fileLink, 'gi')) || []).length;
	return { text: out, count, oldFiles };
}

function bodyText(html) {
	if (!html) return '';
	const { document } = parseHTML(`<!DOCTYPE html><html><body>${html}</body></html>`);
	return cleanText(document.body.textContent);
}

// Posts shown on a listing page (home, /page/N/, date / category / tag archives).
// Returns [{ url, title, date, full, html }]. full = the listing shows the whole post (an
// .entry-content with no "read more" link and no .entry-summary), so it can stand in for a
// post page that was never captured. html is the post's own <article> element.
function parseListing(html, pageUrl, siteHost) {
	const doc = parseDoc(html);
	let els = [...doc.querySelectorAll('article')];
	if (!els.length) els = [...doc.querySelectorAll('.hentry, .type-post')];
	const out = [];
	for (const el of els) {
		if (/\btype-(page|attachment)\b/.test(el.getAttribute('class') || '')) continue;
		// In priority order: a bookmark link in the meta line can come before the title link.
		const a = ['.entry-title a[href]', 'h1 a[rel~="bookmark"], h2 a[rel~="bookmark"]', 'a[rel~="bookmark"]']
			.reduce((found, sel) => found || el.querySelector(sel), null);
		if (!a) continue;
		let url;
		try { url = new URL(unarchive(a.getAttribute('href')), pageUrl); } catch { continue; }
		if (bareHost(url.host) !== bareHost(siteHost)) continue;
		const time = el.querySelector('time[datetime]');
		const full = !!el.querySelector('.entry-content') && !el.querySelector('.more-link, .entry-summary');
		out.push({ url: url.href, title: listingTitle(el, a), date: time ? time.getAttribute('datetime') : '', full, html: el.outerHTML });
	}
	return out;
}

// A listing entry's title. The bookmark link is often the date or the word "permalink", and
// the title heading may have no link at all. '' when unknown: callers have other sources.
function listingTitle(el, link) {
	const heading = cleanText((el.querySelector('.entry-title, .wp-block-post-title, .post-title') || {}).textContent);
	if (heading) return heading;
	if (link.closest('h1, h2, h3')) return cleanText(link.textContent);
	const hint = /^permalink to\s+(.+)$/i.exec(cleanText(link.getAttribute('title')));
	if (hint) return hint[1];
	const text = cleanText(link.textContent);
	const generic = /^(permalink|read more|continue reading)\b/i.test(text) || link.querySelector('time') || !Number.isNaN(Date.parse(text));
	return generic ? '' : text;
}

// Locate the post body in a rendered single-post page.
function findBodyHtml(doc) {
	const el = doc.querySelector('article .entry-content')
		|| doc.querySelector('.entry-content')
		|| doc.querySelector('.wp-block-post-content')
		|| doc.querySelector('.post-content, .single-content, .article-content')
		|| doc.querySelector('article');
	if (!el) return '';
	// A stray </div> in the content (pasted widget code) closes .entry-content early and the
	// rest of the content lands after it, still inside the <article>. Take that spill too.
	let html = el.innerHTML;
	if (el.matches('.entry-content') && el.parentElement && el.parentElement.matches('article, .hentry')) {
		for (let n = el.nextSibling; n; n = n.nextSibling) {
			if (n.nodeType === 3) { html += n.data; continue; }
			if (n.nodeType !== 1) continue;
			const tag = n.tagName.toLowerCase();
			const cls = (n.getAttribute('class') || '') + ' ' + (n.getAttribute('id') || '');
			if (/^(footer|header|nav|aside|section|script|style)$/.test(tag) || /meta|footer|utility|nav|comment|share|sharing|related|author|jp-|sd-|wpcnt/i.test(cls)) continue;
			html += n.outerHTML;
		}
	}
	return html;
}

module.exports = {
	bareHost, pageKey, classifyUrl, slugifyTitle, normPathSegment, singleSegment, pageType, isPostsPage, navMenu, formSpec, parseListing,
	parseFeed, parseDoc, extractMeta, findBodyHtml, cleanBody, applyImageMap, sizeFamily, sameUpload, relinkSite, bodyText,
	rewriteLink, unarchive, isPlaceholderImage, NOT_POST_SEGMENTS,
};
