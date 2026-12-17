<script lang="ts">
  // Account island on /konto (ADR-004): log in with Google, see when this
  // device last synced, log out, delete the account. Calm by design: one
  // quiet status line, no dialogs. Loads the Supabase SDK only when someone
  // may be logged in (or on the login click), via sync-boot.
  import { onMount, tick } from 'svelte';
  import { UI } from '../lib/strings.ts';
  import type { SyncStatus } from '../lib/sync.ts';
  import {
    accountNeedsSdk,
    initAccount,
    signIn,
    signOut,
    deleteAccount,
    syncNow,
    syncStatus,
    onSyncStatus,
  } from '../lib/sync-boot.ts';

  const T = UI.account;

  type View = 'checking' | 'out' | 'in';
  type Notice = 'signedOut' | 'deleted' | 'loginFailed' | 'actionFailed' | null;

  let view = $state<View>('checking');
  let email = $state<string | null>(null);
  let status = $state<SyncStatus | null>(null);
  let notice = $state<Notice>(null);
  let busy = $state<'signin' | 'signout' | 'delete' | null>(null);
  let confirming = $state(false);

  let noticeEl = $state<HTMLElement>();
  let deleteEl = $state<HTMLButtonElement>();
  let cancelEl = $state<HTMLButtonElement>();

  const noticeText = $derived(
    notice === 'signedOut'
      ? T.signedOutNotice
      : notice === 'deleted'
        ? T.deletedNotice
        : notice === 'loginFailed'
          ? T.loginFailed
          : notice === 'actionFailed'
            ? T.actionFailed
            : '',
  );

  const stateLine = $derived(
    status?.state === 'syncing'
      ? T.syncing
      : status?.state === 'error'
        ? T.syncError
        : status?.state === 'outdated'
          ? T.outdated
          : '',
  );

  function when(ms: number): string {
    const d = new Date(ms);
    const time = d.toLocaleTimeString('sv-SE', { hour: '2-digit', minute: '2-digit' });
    const day = (x: Date) => x.toDateString();
    const now = new Date();
    if (day(d) === day(now)) return T.today(time);
    const y = new Date(now);
    y.setDate(now.getDate() - 1);
    if (day(d) === day(y)) return T.yesterday(time);
    const date = d.toLocaleDateString('sv-SE', { day: 'numeric', month: 'long' });
    return `${date} ${time}`;
  }

  const syncedLine = $derived(
    status?.lastSyncedAt ? T.lastSynced(when(status.lastSyncedAt)) : T.neverSynced,
  );

  async function focusNotice() {
    await tick();
    noticeEl?.focus();
  }

  onMount(() => {
    status = syncStatus();
    const off = onSyncStatus((s) => {
      status = s;
      // The session ended underneath us (e.g. revoked elsewhere).
      if (s.state === 'signed-out' && view === 'in' && busy === null) view = 'out';
    });
    if (!accountNeedsSdk()) {
      view = 'out';
    } else {
      void initAccount().then((r) => {
        email = r.email;
        view = r.signedIn ? 'in' : 'out';
        if (r.loginFailed) notice = 'loginFailed';
      });
    }
    return off;
  });

  async function onSignIn() {
    busy = 'signin';
    notice = null;
    try {
      await signIn();
      // The page is navigating away; keep the busy label until it does.
    } catch {
      busy = null;
      notice = 'actionFailed';
    }
  }

  async function onSignOut() {
    busy = 'signout';
    try {
      await signOut();
      view = 'out';
      email = null;
      confirming = false;
      notice = 'signedOut';
      void focusNotice();
    } catch {
      notice = 'actionFailed';
    } finally {
      busy = null;
    }
  }

  async function askDelete() {
    confirming = true;
    await tick();
    // The safe choice gets focus; deleting takes a deliberate second step.
    cancelEl?.focus();
  }

  async function cancelDelete() {
    confirming = false;
    await tick();
    deleteEl?.focus();
  }

  async function onDelete() {
    busy = 'delete';
    try {
      await deleteAccount();
      view = 'out';
      email = null;
      confirming = false;
      notice = 'deleted';
      void focusNotice();
    } catch {
      notice = 'actionFailed';
    } finally {
      busy = null;
    }
  }

  function onSyncNow() {
    notice = null;
    void syncNow();
  }
</script>

<section class="account">
  {#if view === 'checking'}
    <p class="quiet">{T.checking}</p>
  {:else if view === 'out'}
    {#if notice}
      <p class="notice" bind:this={noticeEl} tabindex="-1">{noticeText}</p>
    {/if}
    <p class="text">{T.signedOutText}</p>
    <button type="button" class="cta signin" onclick={onSignIn} disabled={busy !== null}>
      {busy === 'signin' ? T.signingIn : T.signIn}
    </button>
  {:else}
    {#if email}
      <p class="label">{T.signedInAs}</p>
      <p class="email">{email}</p>
    {/if}
    <p class="synced">{syncedLine}</p>
    <p class="quiet state" role="status">{stateLine}</p>
    {#if notice}
      <p class="notice" bind:this={noticeEl} tabindex="-1">{noticeText}</p>
    {/if}

    <div class="actions">
      <button type="button" onclick={onSyncNow} disabled={busy !== null || status?.state === 'syncing'}>
        {T.syncNow}
      </button>
      <button type="button" onclick={onSignOut} disabled={busy !== null}>{T.signOut}</button>
    </div>

    <div class="danger">
      {#if !confirming}
        <button type="button" class="textbtn" bind:this={deleteEl} onclick={askDelete} disabled={busy !== null}>
          {T.deleteAccount}
        </button>
      {:else}
        <div class="confirm" role="group" aria-labelledby="delete-q">
          <p id="delete-q" class="confirm-text">{T.deleteConfirm}</p>
          <div class="actions">
            <button type="button" class="destroy" onclick={onDelete} disabled={busy !== null}>
              {T.deleteYes}
            </button>
            <button type="button" bind:this={cancelEl} onclick={cancelDelete} disabled={busy !== null}>
              {T.deleteCancel}
            </button>
          </div>
        </div>
      {/if}
    </div>
  {/if}
</section>

<style>
  .account {
    margin-top: 40px;
    padding: 28px 0 32px;
    border-top: 1px solid var(--bd2);
    border-bottom: 1px solid var(--bd2);
  }
  p {
    margin: 0;
  }
  .text {
    max-width: 56ch;
    font-size: 15px;
    line-height: 1.65;
    color: var(--soft);
  }
  .quiet {
    font-size: 13.5px;
    color: var(--mut3);
  }
  .notice {
    margin-bottom: 18px;
    font-size: 13.5px;
    color: var(--mut1);
  }
  .notice:focus {
    outline: none;
  }
  .signin {
    margin-top: 22px;
    border: 1px solid transparent;
  }
  .signin:hover {
    border-color: transparent;
  }

  .label {
    font-family: var(--font-mono);
    font-size: 10px;
    letter-spacing: 0.2em;
    text-transform: uppercase;
    color: var(--mut3);
  }
  .email {
    margin-top: 6px;
    font-family: var(--font-serif);
    font-size: 23px;
    font-weight: 500;
    line-height: 1.25;
    color: var(--ink);
    overflow-wrap: anywhere;
  }
  .synced {
    margin-top: 10px;
    font-size: 13.5px;
    color: var(--mut2);
  }
  /* Reserved line: "Synkar…" coming and going must not shift the buttons. */
  .state {
    min-height: 1.6em;
    margin-top: 2px;
  }

  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    margin-top: 18px;
  }
  .actions button {
    min-height: var(--min-tap);
    font-size: 14px;
  }

  .danger {
    margin-top: 32px;
    padding-top: 20px;
    border-top: 1px solid var(--bd2);
  }
  .textbtn {
    border: none;
    background: transparent;
    padding: 6px 0;
    min-height: var(--min-tap);
    font-size: 13px;
    color: var(--mut2);
    text-decoration: underline;
    text-decoration-color: var(--bd4);
    text-underline-offset: 3px;
  }
  .textbtn:hover {
    color: var(--ink);
  }
  .confirm-text {
    max-width: 56ch;
    font-size: 14px;
    line-height: 1.6;
    color: var(--soft);
  }
  .confirm .actions {
    margin-top: 14px;
  }
  .destroy {
    color: var(--red);
    border-color: var(--red);
  }
</style>
