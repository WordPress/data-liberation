'use strict';

// Cleaned post HTML (the output of wp.cleanBody) → Gutenberg block markup.
//
// Maps to core/paragraph, core/heading, core/list (+ core/list-item), core/quote,
// core/image, core/separator and core/embed, emitting exactly what each block's save()
// produces so the editor loads them without "Attempt recovery". Anything without a clean
// mapping (tables, <pre>, unknown iframes, mixed text + image inside formatting, …) is
// wrapped on its own in core/html and reported. Text is never changed; the only structural
// edit is splitting a paragraph around a standalone image or iframe it contains.

const path = require('path');
const { parseHTML } = require('linkedom');

const INLINE = new Set(['a', 'strong', 'em', 'b', 'i', 'u', 's', 'del', 'ins', 'sub', 'sup', 'code', 'mark', 'small', 'abbr', 'cite', 'br', 'span']);

// WordPress's serializeAttributes(): JSON with characters that could end the comment escaped.
// Built from char codes so the backslash sequences survive any tooling that decodes them.
const U = (hex) => '\\' + 'u' + hex;
function blockAttrs(attrs) {
	if (!attrs || !Object.keys(attrs).length) return '';
	const json = JSON.stringify(attrs)
		.replace(/--/g, U('002d') + U('002d'))
		.replace(/</g, U('003c'))
		.replace(/>/g, U('003e'))
		.replace(/&/g, U('0026'))
		.replace(/\\"/g, U('0022'));
	return ' ' + json;
}

function block(name, attrs, html) {
	return `<!-- wp:${name}${blockAttrs(attrs)} -->\n${html}\n<!-- /wp:${name} -->`;
}

function escAttr(v) {
	return String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function isBlank(node) {
	if (node.nodeType === 3) return node.data.replace(/ /g, ' ').trim() === '';
	if (node.nodeType === 8) return true;
	if (node.nodeType === 1) {
		const tag = node.tagName.toLowerCase();
		if (tag === 'br') return true;
		if (INLINE.has(tag)) return Array.from(node.childNodes).every(isBlank);
	}
	return false;
}

function outer(node) {
	return node.nodeType === 1 ? node.outerHTML : node.nodeType === 3 ? escText(node.data) : '';
}

function escText(s) { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

function htmlOf(nodes) { return nodes.map(outer).join('').trim(); }

// ---------------------------------------------------------------------------
// Embeds

const EMBEDS = [
	{ re: /^https?:\/\/(?:www\.)?youtube(?:-nocookie)?\.com\/embed\/([\w-]{11})/i, url: (m) => `https://www.youtube.com/watch?v=${m[1]}`, type: 'video', provider: 'youtube' },
	{ re: /^https?:\/\/player\.vimeo\.com\/video\/(\d+)/i, url: (m) => `https://vimeo.com/${m[1]}`, type: 'video', provider: 'vimeo' },
	{ re: /^https?:\/\/open\.spotify\.com\/embed\/(track|album|playlist|episode|show|artist)\/(\w+)/i, url: (m) => `https://open.spotify.com/${m[1]}/${m[2]}`, type: 'rich', provider: 'spotify' },
];

function embedForIframe(iframe) {
	const src = iframe.getAttribute('src') || '';
	for (const e of EMBEDS) {
		const m = e.re.exec(src);
		if (m) return { url: e.url(m), type: e.type, provider: e.provider };
	}
	return null;
}

function embedForBlockquote(bq) {
	const cls = bq.getAttribute('class') || '';
	const links = Array.from(bq.querySelectorAll('a[href]')).map((a) => a.getAttribute('href'));
	if (/twitter-tweet/.test(cls)) {
		const u = links.reverse().find((h) => /^https?:\/\/(www\.)?(twitter|x)\.com\/[^/]+\/status\/\d+/i.test(h));
		if (u) return { url: u.split('?')[0], type: 'rich', provider: 'twitter' };
	}
	if (/instagram-media/.test(cls)) {
		const u = links.find((h) => /^https?:\/\/(www\.)?instagram\.com\/(p|reel|tv)\/[\w-]+/i.test(h));
		if (u) return { url: u.split('?')[0], type: 'rich', provider: 'instagram' };
	}
	return null;
}

function embedBlock(e, captionHtml) {
	const cls = `wp-block-embed is-type-${e.type} is-provider-${e.provider} wp-block-embed-${e.provider}`;
	const cap = captionHtml ? `<figcaption class="wp-element-caption">${captionHtml}</figcaption>` : '';
	return block('embed', { url: e.url, type: e.type, providerNameSlug: e.provider },
		`<figure class="${cls}"><div class="wp-block-embed__wrapper">\n${e.url}\n</div>${cap}</figure>`);
}

// ---------------------------------------------------------------------------
// Images

// <img> or <a><img></a> (link with nothing else in it) → { img, link } or null.
function imageUnit(node) {
	if (node.nodeType !== 1) return null;
	const tag = node.tagName.toLowerCase();
	if (tag === 'img') return { img: node, link: null };
	if (tag === 'a') {
		const kids = Array.from(node.childNodes).filter((n) => !isBlank(n));
		if (kids.length === 1 && kids[0].nodeType === 1 && kids[0].tagName.toLowerCase() === 'img') return { img: kids[0], link: node };
	}
	return null;
}

function imageBlock({ img, link }, captionHtml) {
	const attrs = {};
	let tag = `<img src="${escAttr(img.getAttribute('src') || '')}" alt="${escAttr(img.getAttribute('alt') || '')}"/>`;
	if (link) {
		const target = link.getAttribute('target');
		const rel = link.getAttribute('rel');
		if (target) attrs.linkTarget = target;
		if (rel) attrs.rel = rel;
		tag = `<a href="${escAttr(link.getAttribute('href') || '')}"${target ? ` target="${escAttr(target)}"` : ''}${rel ? ` rel="${escAttr(rel)}"` : ''}>${tag}</a>`;
	}
	const cap = captionHtml ? `<figcaption class="wp-element-caption">${captionHtml}</figcaption>` : '';
	return block('image', attrs, `<figure class="wp-block-image">${tag}${cap}</figure>`);
}

// ---------------------------------------------------------------------------

class Converter {
	constructor() { this.htmlBlocks = []; this.splits = 0; }

	raw(node, reason) {
		const html = outer(node).trim();
		this.htmlBlocks.push({ tag: node.nodeType === 1 ? node.tagName.toLowerCase() : '#text', reason, snippet: html.replace(/\s+/g, ' ').slice(0, 100) });
		return block('html', null, html);
	}

	paragraph(nodes) {
		let a = 0;
		let b = nodes.length;
		while (a < b && isBlank(nodes[a])) a++;
		while (b > a && isBlank(nodes[b - 1])) b--;
		const html = htmlOf(nodes.slice(a, b));
		return html ? block('paragraph', null, `<p>${html}</p>`) : '';
	}

	// Inline content (a <p>'s children, or a run of loose top-level nodes). Splits around
	// standalone images / iframes; falls back to core/html if an image hides inside formatting.
	inline(nodes, container) {
		const hasMedia = nodes.some((n) => n.nodeType === 1 && (n.matches('img, iframe') || n.querySelector('img, iframe')));
		if (!hasMedia) return nodes.every(isBlank) ? [] : [this.paragraph(nodes)];

		const out = [];
		let run = [];
		const flush = () => { if (!run.every(isBlank)) out.push(this.paragraph(run)); run = []; };
		for (const n of nodes) {
			const unit = imageUnit(n);
			const isIframe = n.nodeType === 1 && n.tagName.toLowerCase() === 'iframe';
			if (unit) { flush(); out.push(imageBlock(unit)); continue; }
			if (isIframe) { flush(); out.push(this.iframe(n)); continue; }
			if (n.nodeType === 1 && n.querySelector('img, iframe')) return [this.raw(container, 'image or embed mixed into formatted text')];
			run.push(n);
		}
		flush();
		if (out.length > 1) this.splits++;
		return out;
	}

	iframe(node, captionHtml) {
		const e = embedForIframe(node);
		return e ? embedBlock(e, captionHtml) : this.raw(node, `iframe with no core/embed provider (${(node.getAttribute('src') || '').slice(0, 60)})`);
	}

	heading(el) {
		if (el.querySelector('img, iframe')) return this.raw(el, 'image inside a heading');
		const level = Number(el.tagName[1]);
		const html = el.innerHTML.trim();
		if (!html) return '';
		return block('heading', level === 2 ? null : { level }, `<h${level} class="wp-block-heading">${html}</h${level}>`);
	}

	list(el) {
		const ordered = el.tagName.toLowerCase() === 'ol';
		const items = [];
		for (const li of Array.from(el.childNodes)) {
			if (isBlank(li)) continue;
			if (li.nodeType !== 1 || li.tagName.toLowerCase() !== 'li') return this.raw(el, 'list with non-<li> children');
			const inline = [];
			const nested = [];
			for (const n of Array.from(li.childNodes)) {
				const tag = n.nodeType === 1 ? n.tagName.toLowerCase() : '';
				if (tag === 'ul' || tag === 'ol') nested.push(n);
				else if (n.nodeType === 1 && !INLINE.has(tag)) return this.raw(el, `list item containing <${tag}>`);
				else if (nested.length && !isBlank(n)) return this.raw(el, 'list item with text after a nested list');
				else inline.push(n);
			}
			const inner = [];
			for (const sub of nested) {
				const b = this.list(sub);
				if (b.startsWith('<!-- wp:html')) return this.raw(el, 'nested list that could not be mapped');
				inner.push(b);
			}
			items.push(block('list-item', null, `<li>${htmlOf(inline)}${inner.join('\n\n')}</li>`));
		}
		if (!items.length) return ''; // empty <ul>/<ol> left by an editor: nothing to keep
		const attrs = {};
		let open = ordered ? '<ol' : '<ul';
		if (ordered) {
			attrs.ordered = true;
			if (el.hasAttribute('reversed')) { attrs.reversed = true; open += ' reversed'; }
			const start = parseInt(el.getAttribute('start'), 10);
			if (!isNaN(start) && start !== 1) { attrs.start = start; open += ` start="${start}"`; }
		}
		const close = ordered ? '</ol>' : '</ul>';
		return block('list', Object.keys(attrs).length ? attrs : null, `${open} class="wp-block-list">${items.join('\n\n')}${close}`);
	}

	quote(el) {
		const e = embedForBlockquote(el);
		if (e) return embedBlock(e);
		if (/twitter-tweet|instagram-media|tiktok-embed/.test(el.getAttribute('class') || '')) return this.raw(el, 'social embed with no recognizable post URL');

		const kids = Array.from(el.childNodes).filter((n) => !isBlank(n));
		let citation = '';
		const last = kids[kids.length - 1];
		if (last && last.nodeType === 1 && last.tagName.toLowerCase() === 'cite') {
			citation = last.innerHTML.trim();
			kids.pop();
		}
		const inner = this.children(kids);
		if (inner.some((b) => b.startsWith('<!-- wp:html'))) {
			// Keep the quote whole rather than mixing raw HTML into it.
			this.htmlBlocks.splice(this.htmlBlocks.length - inner.filter((b) => b.startsWith('<!-- wp:html')).length);
			return this.raw(el, 'blockquote containing content with no block mapping');
		}
		const cite = citation ? `<cite>${citation}</cite>` : '';
		return block('quote', null, `<blockquote class="wp-block-quote">${inner.join('\n\n')}${cite}</blockquote>`);
	}

	figure(el) {
		const kids = Array.from(el.childNodes).filter((n) => !isBlank(n));
		const caps = kids.filter((n) => n.nodeType === 1 && n.tagName.toLowerCase() === 'figcaption');
		const rest = kids.filter((n) => !caps.includes(n));
		const caption = caps.length === 1 ? caps[0].innerHTML.trim() : '';
		if (caps.length > 1 || rest.length !== 1) return this.raw(el, 'figure with several items');
		const unit = imageUnit(rest[0]);
		if (unit) return imageBlock(unit, caption);
		if (rest[0].nodeType === 1 && rest[0].tagName.toLowerCase() === 'iframe') {
			const e = embedForIframe(rest[0]);
			if (e) return embedBlock(e, caption);
		}
		return this.raw(el, `figure containing <${rest[0].nodeType === 1 ? rest[0].tagName.toLowerCase() : 'text'}>`);
	}

	// A list of sibling nodes → array of block markup strings.
	children(nodes) {
		const out = [];
		let run = [];
		const flush = () => { if (run.length) out.push(...this.inline(run, wrapNodes(run))); run = []; };
		for (const n of nodes) {
			if (n.nodeType === 8) continue;
			const tag = n.nodeType === 1 ? n.tagName.toLowerCase() : '';
			if (n.nodeType === 3 || INLINE.has(tag) || tag === 'img') { run.push(n); continue; }
			flush();
			if (tag === 'p') out.push(...this.inline(Array.from(n.childNodes), n));
			else if (/^h[1-6]$/.test(tag)) out.push(this.heading(n));
			else if (tag === 'ul' || tag === 'ol') out.push(this.list(n));
			else if (tag === 'blockquote') out.push(this.quote(n));
			else if (tag === 'figure') out.push(this.figure(n));
			else if (tag === 'hr') out.push(block('separator', null, '<hr class="wp-block-separator has-alpha-channel-opacity"/>'));
			else if (tag === 'iframe') out.push(this.iframe(n));
			else out.push(this.raw(n, `<${tag}> has no core block mapping here`));
		}
		flush();
		return out.filter(Boolean);
	}
}

// For core/html fallbacks of a loose inline run: a detached <p> holding copies of the nodes.
function wrapNodes(nodes) {
	const doc = nodes[0].ownerDocument;
	const p = doc.createElement('p');
	for (const n of nodes) p.appendChild(n.cloneNode(true));
	return p;
}

// html → { markup, htmlBlocks: [{ tag, reason, snippet }], splits }
function toBlocks(html) {
	if (!html || !html.trim()) return { markup: '', htmlBlocks: [], splits: 0 };
	const { document } = parseHTML(`<!DOCTYPE html><html><body><div id="__root">${html}</div></body></html>`);
	const root = document.getElementById('__root');
	const c = new Converter();
	const blocks = c.children(Array.from(root.childNodes));
	return { markup: blocks.join('\n\n'), htmlBlocks: c.htmlBlocks, splits: c.splits };
}

// ---------------------------------------------------------------------------
// Contact forms (wp.cleanBody leaves a "WXRFORM<n>" paragraph where each form was)

// A form spec from wp.formSpec → a jetpack/contact-form block (fields save nothing but
// their comment). Needs Jetpack with the Forms module on the target site.
function jetpackForm(spec, { to, subject }) {
	const fields = [];
	for (const f of spec.fields) {
		if (f.type === 'file') continue; // no Jetpack equivalent: reported by the caller
		const attrs = {};
		if (f.required) attrs.required = true;
		attrs.label = f.label;
		if (f.options && f.options.length) attrs.options = f.options;
		fields.push(`<!-- wp:jetpack/field-${f.type}${blockAttrs(attrs)} /-->`);
	}
	fields.push(`<!-- wp:jetpack/button${blockAttrs({ element: 'button', text: spec.button })} /-->`);
	const attrs = {};
	if (subject) attrs.subject = subject;
	if (to) attrs.to = to;
	return `<!-- wp:jetpack/contact-form${blockAttrs(attrs)} -->\n${fields.join('\n\n')}\n<!-- /wp:jetpack/contact-form -->`;
}

// The renderer for --forms: Jetpack by default, or a module of your own that writes the forms
// as something else (another plugin's block or shortcode). The module exports
//   { name: 'Contact Form 7', render(form, { to, subject }) { return '<!-- wp:… -->'; } }
// where form is wp.formSpec's { fields: [{ type, label, required, options }], button } and the
// return value is block markup ('' leaves the form out). docs/reference.md has the details.
const JETPACK_FORMS = { name: 'Jetpack', render: jetpackForm, file: '' };
function loadFormRenderer(choice) {
	if (!choice || choice === 'jetpack') return JETPACK_FORMS;
	const file = path.resolve(choice);
	let mod;
	try { mod = require(file); } catch (e) { throw new Error(`--forms ${choice}: can't load it (${e.message.split('\n')[0]})`); }
	if (!mod || typeof mod.render !== 'function') throw new Error(`--forms ${choice}: the module must export render(form, { to, subject })`);
	return { name: typeof mod.name === 'string' && mod.name.trim() ? mod.name.trim() : path.basename(file), render: mod.render, file };
}

// Swap each placeholder paragraph for its form (opts.render: a renderer's render, Jetpack by
// default). Returns { markup, placed, lost }: lost = forms whose placeholder ended up inside
// another block (left out, reported).
function swapForms(markup, forms, opts) {
	const render = opts.render || jetpackForm;
	let placed = 0;
	let out = markup.replace(/<!-- wp:paragraph -->\n<p>WXRFORM(\d+)<\/p>\n<!-- \/wp:paragraph -->/g, (m, n) => {
		const spec = forms[+n];
		if (!spec) return m;
		placed++;
		if (spec.payment) return block('paragraph', null, '<p>[Payment or donation form on the original site: add a payment block here.]</p>');
		const html = render(spec, { to: opts.to, subject: opts.subject });
		return typeof html === 'string' ? html : '';
	});
	let lost = 0;
	out = out.replace(/WXRFORM\d+/g, () => { lost++; return ''; });
	return { markup: out, placed, lost };
}

module.exports = { toBlocks, jetpackForm, swapForms, loadFormRenderer };
