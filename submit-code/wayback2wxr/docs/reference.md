# wayback2wxr reference

How the command and its step scripts work, for contributors and anyone who wants to run the steps one at a time. For installing and everyday use, see the [README](../README.md).

## All options

`wayback2wxr <root>` discovers the posts and pages, prints the list and asks which ones to build (`y` for all, or numbers, ranges and slugs such as `1-4, 7`). It then extracts them, sorts categories and tags, writes `output/wayback-<host>.wxr` and prints a summary, also saved as `summary.md` in the work directory. Without a terminal (CI, scripts) it stops after the list unless you pass `--yes` or `--select <file>`.

| Option | Effect |
|---|---|
| `--to YYYYMMDD` | Ignore captures after this day (domain parked, sold, hacked or rebuilt). |
| Snapshot link as `<root>` | `https://web.archive.org/web/<date>/<site>`: the site comes from the link and its date becomes `--at`. |
| `--at YYYYMMDD[hhmmss]` | Snapshot date: each item's capture closest to it is tried first (before or after), then the others by distance; the feed, listing pages and home page are read from the capture closest to it. Default: newest first. |
| `--within [days]` | Only captures within that many days of the snapshot date, before or after (default 90), and no feed text. Posts that existed by the window's end (first captured by then, or dated by then in the permalink or feed) but have no capture in it are held and listed with their closest capture; the summary suggests a `--within` that would include them. Later ones are left out. |
| `--yes` / `--select <file>` | Build every post / only the listed ones (numbers, ranges, slugs or URLs; one per line or comma-separated; `#` comments). |
| `--discover-only` | Print the list and stop. |
| `--no-listings` | Don't read listing pages (home, `/page/N/`, date / category / tag archives) during discovery. By default every captured one is read once: posts they show are added, and a full copy there is the body of last resort for posts whose own page was never captured. |
| `--new-url <url>` | The site comes back at another address: its own links in the WXR (http/https, `www.` or not, on the old and the new domain) are pointed there, after every build. Links inside archive URLs and file links (`/wp-content/`, or a file under `uploads`, `plugins` or `themes` when that folder is renamed) are left alone; the summary counts both. |
| `--no-pages` | Leave pages out. By default captured page addresses (`/about/`, `/parent/child/`, a static front page) are listed after the posts and built into the same WXR as pages. |
| `--gui` (`--port n`, `--no-open`) | Open a local page in the browser instead: form, list to tick, progress, result, downloads. It runs this same command in the background (`--discover-only`, then `--select`) and reads `discovery.json`, `report.json` and `summary.md`; code in `lib/gui.js` and `gui/index.html`. Listens on 127.0.0.1 only, with a per-run token. |
| `--resume` | Reuse posts already extracted cleanly in the work dir; redo only new, failed, held or partial posts, ones with missing or unchecked images, and ones whose contact forms another `--forms` choice built. Use it after an interrupted run, or to retry images. |
| `--forms <module.js>` | Write contact forms with a module of your own instead of as Jetpack forms: see [Contact forms with another plugin](#contact-forms-with-another-plugin---forms). `--forms jetpack` is the default. |
| `--all-feeds`, `--extra-urls <file>`, `--postname` | Discovery options, as for `discover.js` below. `--postname` treats every captured `/slug/` URL as a possible post (on by itself when most feed links look like that). |
| `--rediscover` | Ignore `discovery.json` in the work directory. By default it's reused when the root, `--to` and the snapshot options match. |
| `--work-dir <dir>`, `--out <file>` | Defaults: `output/wayback-<host>/`, `output/wayback-<host>.wxr`. |
| `--status draft\|publish` | Default `draft`. |
| `--site-title`, `--description` | Channel title (default: the feed's title) and description. |
| `--include-unconfirmed`, `--max-captures n`, `--no-check-images` | Passed to the step scripts. |

Exit code: `0` built clean (or stopped after the list), `2` built but some posts need attention (held, partial, failed, block issues, missing or unchecked images; see the summary), `1` failed or found nothing.

Posts and pages in the work directory from an earlier run that aren't in the current selection are moved to `posts/_unselected/` or `pages/_unselected/`, so they don't end up in the WXR.

The command only runs the step scripts below, unchanged. To run them one at a time:

```sh
W=output/wayback-example.org
node discover.js https://example.org/ --work-dir $W [--to 20230501] [--all-feeds]
# edit $W/posts.txt and $W/pages.txt down to the ones you want
cat $W/posts.txt $W/pages.txt > $W/build.txt
node extract-post.js --list $W/build.txt --work-dir $W [--to 20230501]
node build-categories.js --work-dir $W [--include-unconfirmed]
node lib/build-wxr.js --posts $W/posts --pages $W/pages --categories $W/categories.json \
  --site-title "Example Blog" --site-url https://example.org/ --status draft --out output/wayback-example.org.wxr
```

## Contact forms with another plugin (`--forms`)

Contact forms become Jetpack Form blocks by default. To write them as something else, such as another form plugin's block or shortcode, pass `--forms` the path to a CommonJS module of your own. Both `wayback2wxr` and `extract-post.js` take it.

```js
// my-forms.js
'use strict';
module.exports = {
	name: 'My form plugin', // shown in the summary: "1 contact form(s) rebuilt with My form plugin"
	render(form, { to, subject }) {
		// form.fields: [{ type, label, required, options }]; form.button: the button text
		const list = form.fields.map((f) => `${f.label}${f.required ? ' (required)' : ''}`).join(', ');
		return `<!-- wp:shortcode -->\n[my-form to="${to}" fields="${list}"]\n<!-- /wp:shortcode -->`;
	},
};
```

```sh
wayback2wxr https://example.org/ --forms ./my-forms.js
```

- `render` is called once per contact form, in the place the form was, and returns block markup. An empty string leaves the form out. The markup goes through the same block validation as the rest of the body, and problems are listed in the summary.
- `form.fields[].type` is one of `name`, `email`, `text`, `textarea`, `url`, `telephone`, `date`, `select`, `radio`, `checkbox` or `file`. `label` is cleaned (no `*` or "(required)"), `required` is a boolean, and `options` lists the choices of a `select`, `radio` or `checkbox` field.
- `to` is the first `mailto:` address on the page (`''` when there is none). `subject` is `<site>: contact form`.
- Payment and donation forms aren't passed to the module: they always become a placeholder paragraph.
- If the module can't be loaded or has no `render` function, the run stops before discovery.
- `--resume` redoes the items whose forms another `--forms` choice built.

## Files

| File | Role |
|---|---|
| `lib/build-wxr.js` | Per-post and per-page JSON + `categories.json` → one WXR file (authors, categories, tags, featured images as attachments, pages with parents and menu order). |
| `lib/validate-blocks.js` | Block-markup linter: flags content between block delimiters, which WordPress would parse as stray `core/html` blocks. Reads stdin or a file. |
| `lib/gui.js`, `gui/index.html` | `--gui`: the local web page and the small server that runs this command in the background. |
| `lib/wayback.js` | Polite fetch (1 s gap; back-off on 429 / 5xx / network errors / the archive's "Temporarily Offline" page), CDX queries, `id_` / `im_` capture URLs, double-gzip handling. |
| `lib/wp.js` | Permalink filter, RSS parsing, post metadata (incl. `rel="tag"` links), body cleaning, link and image URL rewriting. No network. |
| `lib/blocks.js` | Cleaned HTML → core block markup (paragraph, heading, list/list-item, quote, image, separator, embed; contact forms → `jetpack/contact-form`). Emits what each block's `save()` produces. Elements with no clean mapping become a `core/html` block of their own and are reported. |
| `bin/wayback2wxr.js` | One-command run: discover → confirm → extract → categories → `build-wxr.js` → summary. Spawns the scripts below; has no extraction logic of its own. |
| `discover.js` | CDX listing + permalink filter + archived feed(s) + listing pages + page candidates and the site menu → `discovery.json`, `feed.json`, `listings.json`, `posts.txt`, `pages.txt`. |
| `extract-post.js` | One URL or `--list`. Newest good capture ≤ cutoff, falling back to older captures, then the feed body. Converts the body to blocks and checks it with `lib/validate-blocks.js`. Writes `posts/<slug>.json`, `pages/<slug>.json`, `posts/_held/` and `pages/_held/` (no usable body), `report.json`, `image-cache.json`. |
| `build-categories.js` | `categories.json` plus each post's `tags`. Feed terms count as categories only when they match a category seen on an archived page; every other feed term (and page `rel="tag"` links) becomes a tag. `--include-unconfirmed` turns feed-only posts' unmatched terms into categories instead. |

## Work directory

```
output/wayback-example.org/
  discovery.json     every discovered post, with capture / feed flags and drop counts
  feed.json          merged feed items (title, link, guid, date, author, terms, content)
  posts.txt          URLs to extract, one per line (# comments allowed)
  posts/<slug>.json  build-wxr.js input
  posts/_held/       posts with no usable body; skipped by build-wxr.js
  pages.txt          page candidates
  pages/<slug>.json  build-wxr.js --pages input (child pages: <parent>--<slug>.json); pages/_held/ as for posts
  report.json        per-post status, source, image counts, notes
  image-cache.json   image URL → archive lookup result (reused on reruns)
  categories.json    build-wxr.js input (categories; tags listed for reference — build-wxr reads them from each post)
```

Each post JSON has `url`, `slug`, `title`, `description`, `date`, `dateModified`, `author`, `featuredImage`, `categories`, `body`, a `tags` array (`[{ slug, name }]`, set by `build-categories.js`) and `_wayback`. That object records the source (`archive` / `feed`), status (`ok` / `partial` / `empty`), capture URL, where the date came from, the feed's raw terms, text lengths (archive vs feed), image results (`archived`, `live`, `missing`, `unknown`), `htmlBlocks` (elements kept as `core/html`, with reasons), `blockIssues` (`validate-blocks.js` output) and free-text notes. `build-wxr.js` ignores it.

## Behavior notes

- **Captures.** CDX is queried with `filter=statuscode:200&filter=mimetype:text/html&to=<cutoff>&collapse=digest`, newest first. A capture is rejected and the next older one tried when it's an HTTP error, truncated (no `</html>`), not a single-post page (body class `home` / `archive` / … without `single`), empty, or under 60% of the feed's text for that post. A capture with body class `page-id-N` (and no `single-post`) is a static page and is built as a page.
- **Listing pages.** Discovery reads each captured listing page once (`listings.json`: the pages and, per post, the copy shown there). Posts found only there are `[listing only]`. Extraction's body order is: own capture → feed `content:encoded` → full listing copy → best partial capture. A listing copy with a `.more-link` or `.entry-summary` is an excerpt and is never used.
- **`/%postname%/` blogs.** Posts and pages share the `/slug/` shape. When at least half the feed links look like that, or with `--postname`, discovery keeps every captured `/slug/` URL (kind `candidate`; files, `feed`, `page`, `wp-*` and the like excluded) and extraction sorts out the pages by body class. Candidates linked from the site menu are listed as page candidates.
- **Pages.** Discovery lists captured URLs shaped like page paths (up to 3 levels, not a post permalink, archive, feed, file or `wp-*` path) as page candidates, and reads the newest home-page capture for the site menu (`discovery.json` → `menu`, with depth) and whether the front page is a static page (`home`). Extraction builds a page from any capture with body class `page-id-N`: same body pipeline as posts, slug = last path segment, `parentPath` = the rest, `menuOrder` = position in the menu on that capture (0 = not in it), date = `article:published_time` or the first capture, no categories or tags. The posts page (body class `blog` without `home`) becomes an empty page. A page candidate whose capture is neither post nor page is `skipped` after one fetch. `build-wxr.js --pages` adds them as `post_type=page` with parent ids and `menu_order`; a parent missing from the file leaves the child at the top level (reported).
- **Contact forms.** Before cleaning, each `<form>` that isn't search, login, comment or subscribe is replaced by a placeholder and, after block conversion, by a `jetpack/contact-form` with `jetpack/field-*` children (labels from `<label>`, placeholder or the field name; `*` / `required` → required). Labels drop "(required)" and `*` (both mark the field required); machine names like `g7` fall back to the type's usual label ("Message"). Honeypot fields are skipped, and so is Jetpack's thank-you message, which sits in the page next to the form until someone submits it. Recipient = the first `mailto:` on the page. File uploads have no Jetpack equivalent and are reported. `--forms` writes the forms with a module of your own instead (above). Payment and donation forms (card / Stripe / PayPal / amount fields) become a placeholder paragraph and are reported.
- **Content spill.** When a stray `</div>` (pasted widget code) closes `.entry-content` early, the content that follows it inside the `<article>` is taken too, minus footers, meta, navigation, sharing and comments.
- **Edited images.** `name-e<timestamp>.jpg` (edited in WordPress) falls back to the original `name.jpg` and its sizes when not archived.
- **Line breaks.** A `<br>` between two lines of loose text (outside any `<p>`) is kept; `<br>`s at the start or end of a paragraph are trimmed.
- **Images.** For each image, the archive is searched for the exact URL, then the same path with any query, then the Photon (`iN.wp.com/<host>/<path>`) or un-Photon'd variant. The exact URL is preferred, then no query, then the largest `w=` / `resize=`. When none of those is archived, other sizes of the same upload are tried (`name.jpg`, `name-300x200.jpg`…; the full-size original first, then the largest), and the summary lists each swap so you can check it. Found images become `https://web.archive.org/web/<capture-ts>im_/<archived-url>`. Images not in the archive keep their original URL, marked `live` if it still serves an image and `missing` otherwise. If the archive kept erroring, the image is marked `unknown` and not cached, so a rerun retries it.
- **Links.** Relative and `web.archive.org/web/…` links are resolved to the original URL. Links to the site's own host (with or without `www.`) use the root's scheme and host.
- **Block conversion.** Paragraphs → `core/paragraph`; `h1`–`h6` → `core/heading`; `ul`/`ol` (nested, `start`, `reversed`) → `core/list` + `core/list-item`; `blockquote` (with a trailing `<cite>` as the citation) → `core/quote`; `img`, `<a><img></a>` and `figure` + `figcaption` → `core/image`; `hr` → `core/separator`; YouTube / Vimeo / Spotify iframes and tweet / Instagram blockquotes → `core/embed`. A paragraph that holds a standalone image or iframe is split around it; text is never changed. Empty lists are dropped. Everything else is wrapped by itself in `core/html`: tables, `<pre>`, `dl`, `video`/`audio`, unknown iframes, list items holding paragraphs, and images inside formatted text. The output was checked against WordPress's own block parser (the WordPress 7.0 `@wordpress/blocks` packages) during development; at run time `lib/validate-blocks.js` checks each body.
- **Existing block markup.** If a body already contains `<!-- wp:… -->` comments, attributes and wrappers are kept as-is so the blocks validate. Only junk elements are removed, and image URLs are swapped in both `src` and the comment JSON. It is not converted again.
