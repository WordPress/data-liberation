# wayback2wxr: recover a lost WordPress blog from the Wayback Machine

`wayback2wxr` rebuilds a WordPress blog's posts and pages from Internet Archive captures and writes a WordPress import file (WXR). Use it when the old site is gone and there is no export, backup or database left.

It runs on your computer (macOS, Linux or Windows) and needs no account or API key. You give it the old site's address; it lists what the archive has, asks which items to build, and writes one `.wxr` file plus a summary of anything that needs a manual fix.

What comes back:
- **Posts** with their dates, categories, tags and featured images, as editable blocks.
- **Pages** from the old site menu, in menu order and with their parent pages.
- **Contact forms** as Jetpack forms, sent to the email address shown on the page.
- **Images**, from the archive's copies.

What doesn't: comments, the menu itself (the summary lists it for you to rebuild), widgets, theme layout, and anything the archive never saved.

## Install

You need [Node.js](https://nodejs.org/) 18 or newer (`node --version`) and git. On Windows, run the commands below in PowerShell.

```sh
git clone https://github.com/WordPress/data-liberation.git
cd data-liberation/tools/wayback2wxr && npm install --omit=dev
node bin/wayback2wxr.js --version
```

In the steps below, type `node /path/to/wayback2wxr/bin/wayback2wxr.js` wherever they say `wayback2wxr`, or add a shell alias for it.

Update with `git pull && npm install --omit=dev` in that folder. To remove it, delete the `data-liberation` folder.

## Run it

Work in a folder of your own; the tool writes its files under `output/` in the folder you run it from.

```sh
mkdir -p ~/wayback-jobs && cd ~/wayback-jobs
wayback2wxr https://example.org/
```

You can give the old site's address (`https://example.org/`) or a snapshot link copied from the Wayback Machine (`https://web.archive.org/web/20220301000000/https://example.org/`). With a snapshot link, the tool uses each post's copy closest to that date first.

1. It searches the archive (a minute or two) and prints the posts and pages it found, numbered.
2. It asks which ones to build: `y` for all, or numbers and ranges such as `1-40, 52`.
3. It builds them. **The archive is slow: expect 10–60 seconds per item**, so a 100-post blog can take an hour or more. Leave the terminal open.
4. It prints a summary and saves it next to the import file.

You get:
- `output/wayback-example.org.wxr`: the file to import.
- `output/wayback-example.org/summary.md`: what to check and finish by hand.

### Or use it in the browser

```sh
mkdir -p ~/wayback-jobs && cd ~/wayback-jobs
wayback2wxr --gui
```

Your browser opens a page where you paste the address or snapshot link, tick the posts to keep, watch the progress, and download the import file and summary. The page is served on your own computer only (127.0.0.1). Leave the terminal window open while you use it; close it (or press Ctrl+C) when you're done. If posts are held back because the capture window was too narrow, the page offers a button to widen it and rebuild only those; if some failed because the archive was busy, it offers to try again. Files are saved in the same `output/` folder as a terminal run, so you can switch between the two.

### Useful options

| Option | When |
|---|---|
| `--to 20230501` | The domain was later parked, sold, hacked or rebuilt: ignore captures after that day. |
| `--within` | With a snapshot link: use only copies from within 90 days of its date (before or after), for the site as it was around then. Posts with no copy in that window are held back and listed in the summary, with their closest copy; posts first archived later are left out. |
| `--within 200` | The same with another window, in days either side. If the summary says many posts were held, re-run with the number it suggests and `--resume`. |
| `--resume` | The run stopped (closed laptop, network, Ctrl-C). Re-run the same command with `--resume`; finished items are kept. |
| `--yes` | Build everything without asking. |
| `--no-pages` | Posts only. |
| `--new-url https://new.example` | The site is coming back at another domain: links between posts and pages point there. |

`wayback2wxr --help` lists every option; [docs/reference.md](docs/reference.md) explains them and how the tool works. If the archive returns errors for a while, the tool waits and retries on its own; that's normal.

## After the import file is ready

1. **If the site comes back at a new domain**, build with `--new-url https://new.example` (or re-run with it and `--resume`), so links between posts and pages point at the new site. The summary says how many links changed, and lists any links to files (PDFs and the like) that still point at the old domain.
2. **Import** on the new site: **Tools → Import → WordPress** (install the WordPress Importer if asked), upload the `.wxr`, tick "Download and import file attachments", and assign the posts to an existing user or a new one.
3. **Everything arrives as drafts.** Nothing is published or emailed to subscribers yet.
4. **Move images off the archive.** Images in post bodies still load from `web.archive.org`. Copy them into your Media Library with a plugin that imports external images, so the site doesn't depend on the archive.
5. **Contact forms** arrive as [Jetpack](https://jetpack.com/) forms and need its Forms module on. Jetpack's setup connects the site to a free WordPress.com account; until then, the editor shows each form as an unavailable block with a **Connect Jetpack** button. Send a test message from each one. Developers can write the forms for another plugin instead: see `--forms` in [docs/reference.md](docs/reference.md#contact-forms-with-another-plugin---forms).
6. **Finish what the summary lists**: images the archive never saved, any item marked for attention, **Settings → Permalinks** (usually "Post name"), **Settings → Reading** for a static front page, and the menu.
7. **Publish** each post from the editor, after checking whether publishing will email subscribers. Don't use **Bulk actions → Edit → Published**: WordPress gives every draft published that way today's date, losing the original one.

## Help and problems

- `command not found: wayback2wxr`: use the full `node …/bin/wayback2wxr.js` command or add an alias.
- Few or no posts found: the archive may not have the site, or the address differs (`www.` or not, `http` vs `https`). Try the variant the site actually used.

## Being polite to the Internet Archive

The tool waits at least a second between requests, backs off when the archive is busy, and caches image lookups so re-runs don't repeat them. Please keep it that way: the Wayback Machine is a free public service.

## Development

You need Node.js 18 or newer and git. There is no build step: the code runs as it is.

```sh
git clone https://github.com/WordPress/data-liberation.git
cd data-liberation/tools/wayback2wxr && npm install
npm test
node bin/wayback2wxr.js --help
```

[docs/reference.md](docs/reference.md) explains how the tool works: the step scripts that `bin/wayback2wxr.js` runs one after another (`discover.js`, `extract-post.js`, `build-categories.js`, `lib/build-wxr.js`), what each file does, and the files a run leaves in its work directory. Each step script also runs on its own, which helps when debugging one stage.

### Testing

- `npm test` runs offline smoke tests (`test/smoke.test.js`, Node's built-in test runner): every script loads, HTML turns into valid block markup and a WXR file, and the `--gui` server starts. CI runs them on Linux, macOS and Windows.
- For a change to discovery, extraction, block conversion or the WXR, also run the tool against a small archived blog before and after the change (`--yes` builds without asking) and compare the two `.wxr` files. Only the channel's `<pubDate>`, the build time, should differ unless you meant to change the output. A run takes 10–60 seconds per post.

### Guidelines

- Plain Node.js (CommonJS, `'use strict'`, tabs) with a single dependency, `linkedom`. It is pinned to 0.18.12 because later versions need Node 20.19 or newer; prefer Node's built-in modules to adding another dependency.
- Keep it working on Linux, macOS and Windows: build paths with `path`, start other scripts with `process.execPath`, never through a shell.
- Every request to the archive goes through `politeFetch()` in `lib/wayback.js`. Don't bypass it, run requests in parallel or shorten the wait between them.
- Never invent or reword content. What the archive doesn't have stays missing and is listed in the summary.
- Block markup must be what WordPress itself would save for each block; `lib/validate-blocks.js` checks every post at run time.

## License

Copyright (C) 2026 Automattic Inc.

wayback2wxr is free software: you can redistribute it and/or modify it under the terms of the GNU General Public License as published by the Free Software Foundation, either version 2 of the License, or (at your option) any later version. See [LICENSE](LICENSE) for the full text.
