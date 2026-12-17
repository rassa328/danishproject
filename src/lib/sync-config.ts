// Cloud sync configuration (ADR-004). Both values are public by design — the
// publishable key only works within the database's row-level security — so
// they are committed, like the hardcoded `base`, and deploy needs no secrets.
// Empty = feature off everywhere: no footer link, no network, /konto says so.
// No imports: the boot script on every page pulls this module in.

/** Supabase project URL, e.g. 'https://<project-ref>.supabase.co'. */
const PROJECT_URL = '';
/** Supabase publishable key ('sb_publishable_…'), never the secret key. */
const PUBLISHABLE_KEY = '';

// Local testing only: PUBLIC_* env vars override the committed constants.
export const SUPABASE_URL: string = import.meta.env.PUBLIC_SUPABASE_URL || PROJECT_URL;
export const SUPABASE_KEY: string = import.meta.env.PUBLIC_SUPABASE_KEY || PUBLISHABLE_KEY;

export const SYNC_ENABLED: boolean = SUPABASE_URL !== '' && SUPABASE_KEY !== '';
