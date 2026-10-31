import * as v from 'valibot';
import { Navidrome } from './navidrome.js';
import { addLyrics, createLibraryPlan } from './library-plan.js';
import { createDestinationPlan, scanDestination } from './destination-plan.js';
import { runSync } from './sync.js';
import {
  grantAccess,
  rememberDestination,
  restoreDestination,
  storageSupported,
} from './destination.js';
import type { DestinationPlan, Skipped, SyncProgress } from './types.js';

type State = SyncProgress & {
  step: 1 | 2;
  phase:
    | 'scanning'
    | 'ready'
    | 'syncing'
    | 'done'
    | 'paused'
    | 'cancelled'
    | 'error';
  error: string;
  handle: FileSystemDirectoryHandle | null;
  client: Navidrome | null;
  // The checked plan, synced only while ready. A fresh check is required for
  // each sync, with removals shown to the user first.
  plan: DestinationPlan | null;
  skipped: Skipped[];
  busy: boolean;
  // The latest operation, kept while Cancel is visible to preserve the label.
  task: { kind: 'check' | 'sync'; controller: AbortController } | null;
  cancelShownAt: number | null;
};

function element<K extends keyof HTMLElementTagNameMap>(tag: K, id: string) {
  const result = document.querySelector<HTMLElementTagNameMap[K]>(
    `${tag}#${id}`
  );

  if (!result) {
    throw new Error(`Missing element: ${id}`);
  }

  return result;
}

const form = element('form', 'connection-form');
const server = element('input', 'server');
const username = element('input', 'username');
const musicFolder = element('input', 'music-folder');
const password = element('input', 'password');
const showPassword = element('input', 'show-password');
const fields = element('fieldset', 'connection-fields');
const connectionError = element('p', 'connection-error');
const currentFolderOption = element('option', 'current-folder');
const otherFolderOption = element('option', 'other-folder');
const destinationPicker = element('select', 'destination');
const footer = element('footer', 'buttons');
const primary = element('button', 'primary');
const back = element('button', 'back');
const cancel = element('button', 'cancel');
const connectionPage = element('section', 'connection-page');
const previewPage = element('section', 'preview-page');
const destinationName = element('strong', 'destination-name');
const requiredSpace = element('strong', 'required-space');
const statusMessage = element('p', 'status-message');
const phaseStatus = element('p', 'phase-status');
const progressPercent = element('span', 'progress-percent');
const meter = element('progress', 'sync-meter');
const progressDetail = element('p', 'progress-detail');
const showSkipped = element('button', 'show-skipped');
const previewError = element('p', 'preview-error');
const skippedSheet = {
  dialog: element('dialog', 'skipped-sheet'),
  title: element('h2', 'skipped-title'),
  rows: element('tbody', 'skipped-rows'),
};
const removalSheet = {
  dialog: element('dialog', 'removal-sheet'),
  title: element('h2', 'removal-title'),
  rows: element('tbody', 'removal-rows'),
};
const counts = [
  [element('strong', 'track-count'), 'track'],
  [element('strong', 'playlist-count'), 'playlist'],
  [element('strong', 'lyrics-count'), 'lyrics'],
  [element('strong', 'conversion-count'), 'conversion'],
  [element('strong', 'removal-count'), 'removal'],
] as const;

const settingsKey = 'echo-sync.connection';
const settingsSchema = v.object({
  url: v.string(),
  username: v.string(),
  musicFolder: v.fallback(
    v.pipe(v.string(), v.trim(), v.nonEmpty()),
    musicFolder.defaultValue
  ),
});

const initialProgress = {
  phase: 'scanning',
  message: 'Reading library…',
  pending: { track: 0, playlist: 0, lyrics: 0, conversion: 0, removal: 0 },
  completedBytes: 0,
  currentBytes: 0,
  currentSize: 0,
  converted: null,
  plan: null,
} as const satisfies Partial<State>;

const state: State = {
  ...initialProgress,
  pending: { ...initialProgress.pending },
  step: 1,
  error: '',
  handle: null,
  client: null,
  skipped: [],
  busy: false,
  task: null,
  cancelShownAt: null,
};

// We use decimal units, like the Finder, including for size limits in messages.
function formatBytes(value: number) {
  const unit =
    value < 1000 ? 0 : Math.min(Math.floor(Math.log10(value) / 3), 4);

  return `${(value / 1000 ** unit).toLocaleString(undefined, { maximumFractionDigits: 1 })} ${String(['B', 'KB', 'MB', 'GB', 'TB'][unit])}`;
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function openSheet(
  sheet: typeof skippedSheet,
  title: string,
  rows: string[][]
) {
  sheet.title.textContent = title;
  sheet.rows.replaceChildren(
    ...rows.map((cells) => {
      const row = document.createElement('tr');

      for (const cell of cells) {
        row.insertCell().textContent = cell;
      }

      return row;
    })
  );
  // Pressing Escape closes a sheet without setting a value. We clear the value
  // first to avoid reusing an earlier answer, like approval for removals the
  // user didn't confirm this time.
  sheet.dialog.returnValue = '';
  sheet.dialog.showModal();
}

// Before syncing, we list the planned skips so the user can fix the causes.
// After syncing, we list what wasn't synced.
function skippedItems({ phase, skipped, plan }: State) {
  return phase === 'done'
    ? skipped
    : phase === 'ready'
      ? (plan?.skipped ?? [])
      : [];
}

function openSkipped() {
  const items = skippedItems(state);
  const done = state.phase === 'done';

  openSheet(
    skippedSheet,
    items.length === 1
      ? `1 item ${done ? 'wasn’t' : 'won’t be'} synced`
      : `${items.length.toLocaleString()} items ${done ? 'weren’t' : 'won’t be'} synced`,
    items.map(({ name, reason }) => [name, reason])
  );
}

// When a button is hidden or disabled, keyboard focus is lost. We move focus to
// the replacement button to keep keyboard users in place.
function keepFocus() {
  const focused = document.activeElement;

  if (
    document.querySelector(':modal') === null &&
    (focused === null ||
      focused === document.body ||
      focused.matches(':disabled, [hidden]'))
  ) {
    (state.busy ? cancel : primary).focus();
  }
}

let renderTimer: ReturnType<typeof setTimeout> | undefined;

// Scan and sync progress changes for every file. We render at most once every
// 100ms.
function reportProgress() {
  renderTimer ??= setTimeout(render, 100);
}

function update(changes: Partial<State>) {
  Object.assign(state, changes);
  render();
}

let cancelTimer: ReturnType<typeof setTimeout> | undefined;

function showCancel(shown: boolean) {
  clearTimeout(cancelTimer);
  update({ cancelShownAt: shown ? performance.now() : null });
  keepFocus();
}

// On the first step, we wait 500ms before showing Cancel beside Continue to
// avoid a flash during quick checks. On the second step, we replace the primary
// button with Cancel right away because there's no use for the primary button
// during an operation. Once Cancel is visible, we keep it up for at least 300ms
// to avoid a flash there too.
function setOperation(task: State['task']) {
  clearTimeout(cancelTimer);
  update(task ? { task, busy: true } : { busy: false });

  if (task && state.cancelShownAt === null && state.step === 2) {
    showCancel(true);
  } else if (task && state.cancelShownAt === null) {
    cancelTimer = setTimeout(showCancel, 500, true);
  } else if (!task && state.cancelShownAt !== null) {
    const hold = state.cancelShownAt + 300 - performance.now();

    if (hold > 0) {
      cancelTimer = setTimeout(showCancel, hold, false);
    } else {
      showCancel(false);
    }
  }

  keepFocus();
}

// We sync from the primary button only if a checked plan has work to do. For
// Continue, Check Again, Resume or Retry, we check again from the connection
// form to show the user what changed before syncing.
function canSync({ step, busy, phase, plan }: State) {
  return (
    step === 2 &&
    !busy &&
    phase === 'ready' &&
    plan !== null &&
    !plan.summary.upToDate
  );
}

// We measure progress in bytes written to show progress while copying a long
// track. Each removal counts as 1 MB to show progress during removals too, even
// when there's nothing to copy.
function percentDone({ phase, plan, pending, completedBytes }: State) {
  const removalBytes = 1_000_000;
  const summary = plan?.summary;
  const total = summary
    ? summary.requiredBytes + summary.totals.removal * removalBytes
    : 0;
  const done =
    summary && total > 0
      ? (completedBytes +
          (summary.totals.removal - pending.removal) * removalBytes) /
        total
      : 0;

  return phase === 'done' ? 100 : Math.min(99, Math.floor(done * 100));
}

function bind<T extends object>(
  target: T,
  properties: Partial<T>
): [T, Partial<T>] {
  return [target, properties];
}

// Here we list the elements that depend on state and the properties to apply.
// Labels and button states are set only here to keep them in sync.
function bindings(state: State) {
  const { step, phase, busy, task, plan, handle, error } = state;
  const summary = plan?.summary;
  const cancelShown = state.cancelShownAt !== null;
  // We keep the status line filled. For an error, we show Stopped there and the
  // error itself below the progress bar.
  const status = phase === 'error' ? 'Stopped' : state.message;
  let detail = '';

  if (phase === 'syncing' && state.converted !== null) {
    detail = `${String(Math.round(state.converted * 100))}% converted`;
  } else if (phase === 'syncing' && state.currentBytes > 0) {
    detail = formatBytes(state.currentBytes);

    if (state.currentSize > 0) {
      detail += ` of ${formatBytes(state.currentSize)}`;
    }
  } else if (phase === 'ready' && plan && plan.skipped.length > 0) {
    detail =
      plan.skipped.length === 1
        ? '1 item to skip'
        : `${plan.skipped.length.toLocaleString()} items to skip`;
  }

  return [
    bind(connectionPage, { hidden: step !== 1 }),
    bind(previewPage, { hidden: step !== 2 }),
    bind(fields, { disabled: busy }),
    bind(destinationPicker, { disabled: !storageSupported }),
    // With no folder selected, we show that state and one Choose item. Two
    // items would open the same folder picker.
    bind(currentFolderOption, { textContent: handle?.name ?? 'None' }),
    bind(otherFolderOption, { textContent: handle ? 'Other…' : 'Choose…' }),
    bind(connectionError, { textContent: step === 1 ? error : '' }),
    bind(footer.dataset, { step: String(step), cancel: String(cancelShown) }),
    // While Cancel is visible, we keep Back disabled until we can restore it
    // together with the primary button.
    bind(back, { hidden: step === 1, disabled: busy || cancelShown }),
    bind(showSkipped, {
      hidden: step !== 2 || skippedItems(state).length === 0,
    }),
    // After an operation ends, we disable Cancel while it's still visible and
    // keep the label to avoid changing it just before hiding it. During a sync,
    // we use Pause because we resume from the saved sync record. When hidden,
    // we use Cancel because its width still counts in the cell shared with the
    // primary button.
    bind(cancel, {
      disabled: !busy || task?.controller.signal.aborted === true,
      textContent: !cancelShown
        ? 'Cancel'
        : task?.controller.signal.aborted === true
          ? 'Stopping…'
          : task?.kind === 'sync'
            ? 'Pause'
            : 'Cancel',
    }),
    bind(primary, {
      disabled: busy || (step === 1 && !handle),
      textContent:
        step === 1
          ? 'Continue'
          : canSync(state)
            ? 'Sync'
            : phase === 'paused'
              ? 'Resume'
              : phase === 'error' || phase === 'cancelled'
                ? 'Retry'
                : 'Check Again',
    }),
    bind(destinationName, { textContent: handle?.name ?? 'Destination' }),
    ...counts.map(([element, key]) =>
      bind(element, {
        textContent: summary
          ? `${(summary.totals[key] - state.pending[key]).toLocaleString()} / ${summary.totals[key].toLocaleString()}`
          : '— / —',
      })
    ),
    // As files are written, we count Required down. For converted tracks, we
    // use the progress bar's estimates to reach zero at the end.
    bind(requiredSpace, {
      textContent: summary
        ? formatBytes(Math.max(0, summary.requiredBytes - state.completedBytes))
        : '—',
      title:
        (summary?.pending.conversion ?? 0) > 0
          ? 'Includes estimated FLAC sizes'
          : '',
    }),
    bind(statusMessage, { textContent: status }),
    // We announce only phase changes to screen readers. Announcing the status
    // line on every file would flood them. Until the page is shown, we leave
    // the announcement empty to include the first phase too.
    bind(phaseStatus, {
      textContent:
        step !== 2
          ? ''
          : phase === 'scanning'
            ? 'Scanning'
            : phase === 'syncing'
              ? 'Syncing'
              : status,
    }),
    bind(progressPercent, {
      textContent:
        summary && phase !== 'ready' && phase !== 'done'
          ? `${String(percentDone(state))}%`
          : '',
    }),
    bind(progressDetail, { textContent: detail, hidden: error !== '' }),
    bind(previewError, {
      textContent: step === 2 ? error : '',
      hidden: error === '',
    }),
  ];
}

function render() {
  clearTimeout(renderTimer);

  renderTimer = undefined;

  // Even rewriting unchanged text would reset selections and live region
  // announcements. We write only values that changed.
  for (const [target, properties] of bindings(state)) {
    for (const [key, value] of Object.entries(properties)) {
      if (Reflect.get(target, key) !== value) {
        Reflect.set(target, key, value);
      }
    }
  }

  // With no value set, the progress bar is drawn with scanning stripes.
  if (state.phase === 'scanning') {
    meter.removeAttribute('value');
  } else {
    meter.value = percentDone(state);
  }
}

async function exclusive(
  selected: FileSystemDirectoryHandle,
  callback: () => Promise<void>
) {
  await grantAccess(selected);
  await navigator.locks.request(
    'echo-sync',
    { ifAvailable: true },
    async (lock) => {
      if (!lock) {
        throw new Error('Echo Sync is busy in another tab.');
      }

      await callback();
    }
  );
}

async function preview() {
  const selected = state.handle;

  if (!selected || state.busy) {
    return;
  }

  const active = new AbortController();
  const report = (message: string) => {
    state.message = message;

    reportProgress();
  };

  // Before a new check, we clear the page to keep earlier results from
  // appearing beside the new check or its error.
  Object.assign(state, {
    ...initialProgress,
    pending: { ...initialProgress.pending },
    error: '',
    skipped: [],
  });

  setOperation({ kind: 'check', controller: active });

  try {
    await exclusive(selected, async () => {
      const client = new Navidrome({
        url: server.value.trim(),
        username: username.value.trim(),
        password: password.value,
      });

      await client.api('ping', {}, active.signal);

      update({ step: 2 });
      showCancel(true);

      const library = await createLibraryPlan(
        client,
        musicFolder.value,
        active.signal,
        report
      );

      const [withLyrics, scan] = await Promise.all([
        addLyrics(client, library, active.signal, report),
        scanDestination(library, selected, active.signal),
      ]);

      update({ message: 'Checking files…' });

      const plan = await createDestinationPlan(
        withLyrics,
        scan,
        active.signal,
        report
      );

      update({
        pending: plan.summary.pending,
        phase: 'ready',
        message: plan.summary.upToDate
          ? 'Everything is up to date'
          : 'Ready to sync',
        client,
        plan,
      });
    });
  } catch (error) {
    if (!active.signal.aborted) {
      update({
        error: errorText(error),
        ...(state.step === 2 ? { phase: 'error' } : {}),
      });
    } else if (state.step === 2) {
      update({ phase: 'cancelled', message: 'Cancelled' });
    }
  } finally {
    setOperation(null);

    // After an error, the other requests of the check may still be running. We
    // stop them so they don't keep reporting progress.
    active.abort();
  }
}

async function sync(removalsConfirmed = false) {
  const { plan, client } = state;

  if (!plan || !client || !canSync(state)) {
    return;
  }

  // Without a valid sync record for this server and account, there may be user
  // files on the destination. We ask before removing anything and make Cancel
  // the default button.
  if (
    !removalsConfirmed &&
    plan.summary.firstSync &&
    plan.removals.length > 0
  ) {
    openSheet(
      removalSheet,
      plan.removals.length === 1
        ? '1 item will be removed'
        : `${plan.removals.length.toLocaleString()} items will be removed`,
      plan.removals.map((path) => [path])
    );

    return;
  }

  const active = new AbortController();

  Object.assign(state, {
    phase: 'syncing',
    message: 'Preparing the destination…',
    skipped: [],
  });

  setOperation({ kind: 'sync', controller: active });

  try {
    await exclusive(plan.handle, async () => {
      const skipped = await runSync(plan, client, active.signal, (progress) => {
        Object.assign(state, progress);
        reportProgress();
      });

      update({ phase: 'done', message: 'Complete', skipped });

      if (skipped.length > 0) {
        openSkipped();
      }
    });
  } catch (error) {
    update(
      active.signal.aborted
        ? { phase: 'paused', message: 'Paused' }
        : { phase: 'error', error: errorText(error) }
    );
  } finally {
    setOperation(null);
  }
}

async function selectDestination() {
  update({ error: '' });

  try {
    const selected = await window.showDirectoryPicker({
      id: 'echo-sync-destination',
      mode: 'readwrite',
      ...(state.handle ? { startIn: state.handle } : {}),
    });

    Object.assign(state, { handle: selected });

    await rememberDestination(selected);
  } catch (error) {
    if (!(error instanceof DOMException && error.name === 'AbortError')) {
      Object.assign(state, { error: errorText(error) });
    }
  } finally {
    render();
  }
}

form.addEventListener('input', () => {
  try {
    localStorage.setItem(
      settingsKey,
      JSON.stringify({
        url: server.value,
        username: username.value,
        musicFolder: musicFolder.value,
      })
    );
  } catch {
    update({ error: 'Settings cannot be saved in this browser.' });
  }
});

showPassword.addEventListener('change', () => {
  password.type = showPassword.checked ? 'text' : 'password';
});

destinationPicker.addEventListener('change', () => {
  if (destinationPicker.value === 'other') {
    destinationPicker.value = 'current';

    void selectDestination();
  }
});

// On both steps, we submit the form with the primary button. The connection
// fields can't change on the second step and remain valid.
form.addEventListener('submit', (event) => {
  event.preventDefault();
  void (canSync(state) ? sync() : preview());
});

back.addEventListener('click', () => {
  update({ step: 1, error: '' });
  server.focus();
});

cancel.addEventListener('click', () => {
  // On the second step, we immediately replace Sync or Check Again with Cancel.
  // We ignore clicks at first to avoid cancelling the operation with the second
  // click of a double-click.
  if (
    state.step === 2 &&
    state.cancelShownAt !== null &&
    performance.now() - state.cancelShownAt < 300
  ) {
    return;
  }

  state.task?.controller.abort();
  render();
});

showSkipped.addEventListener('click', openSkipped);
skippedSheet.dialog.addEventListener('close', keepFocus);
removalSheet.dialog.addEventListener('close', () => {
  if (removalSheet.dialog.returnValue === 'remove') {
    void sync(true);
  } else {
    keepFocus();
  }
});

window.addEventListener('beforeunload', (event) => {
  if (state.busy) {
    event.preventDefault();
  }
});

try {
  const settings = v.parse(
    settingsSchema,
    JSON.parse(localStorage.getItem(settingsKey) ?? 'null')
  );

  server.value = settings.url;
  username.value = settings.username;
  musicFolder.value = settings.musicFolder;
} catch {
  // Saved settings are optional. If they're missing or damaged, we keep the
  // defaults and replace the saved settings on the next edit.
}

try {
  state.handle = await restoreDestination();
} catch {
  // If we can't restore the saved folder, we leave the popup at None. The user
  // can choose a folder there.
}

if (!storageSupported) {
  state.error =
    'Open this page in Chrome or Edge using HTTPS or localhost to choose a folder.';
}

render();
