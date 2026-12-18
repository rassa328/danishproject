// Preview builds (docs/preview.md).
//
// A preview is this same site built from an unmerged branch and served under
// <base>/preview/ on the SAME origin as the live site. Same origin means the
// two would share localStorage, so a preview build prefixes every key it
// stores. It keeps its own progress and can never touch the real one.
//
// Imported by the tiny boot script in SiteHead.astro: keep this file free of
// imports.

export const IS_PREVIEW: boolean = import.meta.env.PUBLIC_PREVIEW === '1';

/** Prepended to every storage key. Empty on the live site and in tests. */
export const STORAGE_PREFIX: string = IS_PREVIEW ? 'preview:' : '';

/** Branch and short commit the preview was built from (empty otherwise). */
export const PREVIEW_REF: string = IS_PREVIEW ? String(import.meta.env.PUBLIC_PREVIEW_REF ?? '') : '';
export const PREVIEW_SHA: string = IS_PREVIEW ? String(import.meta.env.PUBLIC_PREVIEW_SHA ?? '') : '';
