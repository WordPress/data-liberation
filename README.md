# Data Liberation

The Data Liberation project envisions a web where your data is truly yours, not locked in closed platforms. Moving to and within WordPress should be an easy, one-click process—whether moving from social networks, from a page builder to core blocks, or shifting from the classic editor to the block editor. 

WordPress will give you powerful tools through 5 development phases to reclaim, manage, and move your content anywhere on the web—no hosting accounts are needed.

Rather than each person or organization needing to figure out a migration pathway, the WordPress community is coming together to provide the tools and guides for *all*. Everyone is welcome to share their knowledge and creations to facilitate others' transitions to WordPress and within WordPress. 

## Move your site

Start with what you have today.

| You have | Start here |
|---|---|
| A live site on Wix, Squarespace, Webflow, or another website builder | [Copy a live site](#copy-a-live-site), or follow a [platform guide](guides/README.md#platforms) to move the content without the design |
| A WordPress site you can log in to | [WordPress to WordPress](guides/wordpress-to-wordpress.md) |
| A WordPress site you can't log in to | Ask your host for access or a backup first, because only those contain the whole site. Otherwise, [copy the public pages](#copy-a-live-site) |
| A WordPress blog that is gone, with no backup | [wayback2wxr](tools/wayback2wxr), which rebuilds posts and pages from the Internet Archive |
| A static HTML site, as files or a ZIP | [Static Site Importer](https://github.com/Automattic/static-site-importer), which has a demo that runs in your browser |
| A WordPress site built with Elementor, Divi, or another page builder | [Page builder guides](guides/README.md#page-builders) |
| An export file from another platform | [Platform guides](guides/README.md#platforms) |

### Copy a live site

This turns the public pages of a website into a WordPress site on your own computer, with the design and editable blocks. It is in beta.

1. Install [WordPress Studio](https://wordpress.studio/), which is free.
2. Choose **Add site**, then **Import**.
3. Enter your site's address under **Import from a website URL** and choose **Import**.
4. Check the site's name and choose **Add site**. The import can take a few minutes.
5. Compare each page with the original.

It copies only what a visitor can see. Orders, customer accounts, drafts, and private pages stay behind, and complex layouts may need fixing by hand. Copy only sites you own or have permission to move.

[Data Liberation Agent](https://github.com/Automattic/data-liberation-agent) copies the site and [Static Site Importer](https://github.com/Automattic/static-site-importer) turns the copy into WordPress. If a page comes across badly, open an issue in the Static Site Importer repository with its address.

## 5 development phases

* [Phase 1: Migration Guides and Community Tools](https://github.com/WordPress/data-liberation/discussions/77)
* [Phase 2: Importing and Exporting Structured Data](https://github.com/WordPress/data-liberation/discussions/78)
* [Phase 3: Liberating Data From Closed Platforms](https://github.com/WordPress/data-liberation/discussions/79)
* [Phase 4: Direct WordPress-to-WordPress Synchronization](https://github.com/WordPress/data-liberation/discussions/80)
* [Phase 5: Content Creation Powerhouse](https://github.com/WordPress/data-liberation/discussions/81)

## Get Involved

Whether you're a WordPress user, designer, or developer, your help makes the web more open. Ideas, feedback, expertise, testing, design, and code are all powerful ways to contribute. Explore the five development phases above for specific ways of contributing to each and participate in [the discussions in this repository](https://github.com/WordPress/data-liberation/discussions). 

Join others working on this effort in [#data-liberation](https://wordpress.slack.com/archives/C069AKUBPHB). Ask questions, share how you'd like to help and help others get started.

Web hosts, agencies, and individual contributors - we can work together to make Data Liberation a reality.
