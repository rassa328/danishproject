// @ts-check
import { defineConfig } from 'astro/config';

import svelte from '@astrojs/svelte';
import mdx from '@astrojs/mdx';
import sitemap from '@astrojs/sitemap';

// GitHub Pages project site: https://rassa328.github.io/danishproject/
// All internal links, assets and island fetches must go through withBase() in
// src/lib/url.ts.
// `base` is the live path unless SITE_BASE is set. Only the preview build sets
// it (docs/preview.md): the same site, built from an unmerged branch, served
// under /danishproject/preview/.
const base = process.env.SITE_BASE || '/danishproject';
const isPreview = process.env.PUBLIC_PREVIEW === '1';

// https://astro.build/config
export default defineConfig({
  site: 'https://rassa328.github.io',
  base,
  trailingSlash: 'ignore',
  output: 'static',
  // The word drill was briefly /skriv before becoming /zen (static
  // meta-refresh page). Astro prefixes `base` on the SOURCE route only —
  // the destination is emitted verbatim, so it must carry the base itself.
  // /tal was the number dictation page; it now lives in the flashcards deck
  // picker ("Sifferdiktat").
  redirects: { '/skriv': `${base}/zen`, '/tal': `${base}/flashcards/?group=tal` },
  // A preview is never listed for search engines: no sitemap (and SiteHead
  // adds noindex).
  integrations: [svelte(), mdx(), ...(isPreview ? [] : [sitemap()])],
});
