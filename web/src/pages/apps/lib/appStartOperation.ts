import type { InstallProgress } from '@/hooks/useApps';

/** How often the start task is read while an application is starting. */
export const START_PROGRESS_POLL_MS = 250;

/**
 * How often the application state is re-read while the task still shows the
 * unchanged result of an earlier start.
 */
export const START_STATE_POLL_MS = 1000;

/**
 * The UI polling budget allows queued starts and image recovery to publish
 * their result before the operation is reported as timed out.
 */
export const START_TIMEOUT_MS = 11 * 60_000;

const TERMINAL_PHASES: ReadonlySet<string> = new Set(['complete', 'error']);

export type AppStartFailure =
  /** The start task reported an error. */
  | 'error'
  /** The start did not finish within the time budget. */
  | 'timeout';

export class AppStartError extends Error {
  readonly reason: AppStartFailure;

  constructor(reason: AppStartFailure, message: string) {
    super(message);
    this.name = 'AppStartError';
    this.reason = reason;
  }
}

export interface AppStartOperationOptions {
  /** Sends the start request. Resolves once the backend has accepted it. */
  send: () => Promise<unknown>;
  /** Reads the start task. Null means missing; a rejection means unreadable. */
  fetchProgress: () => Promise<InstallProgress | null>;
  /** Reads the application state. Resolves undefined when it cannot be read. */
  fetchState: () => Promise<string | undefined>;
  /** Receives the running phases of this start, in order. */
  onProgress?: (progress: InstallProgress) => void;
  pollMs?: number;
  statePollMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** What has been learned about the task since the request was sent. */
interface StartWatch {
  /** Set once the task differed from the snapshot taken before the request. */
  sawChange: boolean;
  appState: string | undefined;
  checkedStateAt: number;
}

export function isTerminalStartPhase(phase: string | undefined): boolean {
  return phase !== undefined && TERMINAL_PHASES.has(phase);
}

async function readSafely<T>(read: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await read();
  } catch {
    return fallback;
  }
}

function isSameProgress(
  progress: InstallProgress,
  earlier: InstallProgress | null
): boolean {
  if (!earlier) return false;
  return (
    progress.phase === earlier.phase
    && progress.percent === earlier.percent
    && progress.message === earlier.message
    && (progress.error ?? '') === (earlier.error ?? '')
  );
}

function startFailure(progress: InstallProgress): AppStartError {
  return new AppStartError(
    'error',
    progress.error || progress.message || 'Application start failed'
  );
}

function sleepReal(ms: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, ms);
  });
}

/** The resolved settings for judging an unchanged earlier result. */
interface EarlierResultRules {
  fetchState: AppStartOperationOptions['fetchState'];
  statePollMs: number;
  forceStateRead: boolean;
}

/**
 * Judges a result that is identical to the one recorded before the request.
 *
 * An unchanged completion can be accepted once the application is running.
 * Missing progress and unchanged failures can still belong to a queued
 * start, so they must wait for a new result or the full operation deadline.
 */
async function acceptEarlierResult(
  progress: InstallProgress,
  elapsed: number,
  watch: StartWatch,
  rules: EarlierResultRules
): Promise<boolean> {
  if (progress.phase === 'complete') {
    if (rules.forceStateRead || elapsed - watch.checkedStateAt >= rules.statePollMs) {
      watch.appState = await readSafely(rules.fetchState, undefined);
      watch.checkedStateAt = elapsed;
    }
    if (watch.appState === 'running') return true;
  }
  return false;
}

/**
 * Runs one application start to its end.
 *
 * The start request returns as soon as the start is accepted. The work
 * continues in the backend and reports through the `start-<app-id>` task.
 * This resolves when that task completes, and rejects with an
 * `AppStartError` when it fails or does not finish in time.
 *
 * The task ID is fixed per application, so right after the request it still
 * holds the result of the previous start. A result counts as this start's
 * once the task differs from the snapshot read before the request, or, for
 * an unchanged "complete", once the application is running. A start may
 * wait behind another application operation before publishing its task.
 * Missing or stale progress therefore remains pending until the full
 * deadline. If the initial read fails, a terminal result needs the same
 * checks: it may still belong to an earlier start.
 */
export async function runAppStart(
  options: AppStartOperationOptions
): Promise<InstallProgress> {
  const { send, fetchProgress, fetchState, onProgress } = options;
  const pollMs = options.pollMs ?? START_PROGRESS_POLL_MS;
  const statePollMs = options.statePollMs ?? START_STATE_POLL_MS;
  const timeoutMs = options.timeoutMs ?? START_TIMEOUT_MS;
  const sleep = options.sleep ?? sleepReal;
  const now = options.now ?? Date.now;

  // Undefined preserves an unreadable snapshot; null confirms no old task.
  let earlier = await readSafely(fetchProgress, undefined);
  const startedAt = now();
  await send();

  const watch: StartWatch = {
    sawChange: earlier !== undefined
      && (earlier === null || !isTerminalStartPhase(earlier.phase)),
    appState: undefined,
    // Counted from the request like `elapsed`, so the first check is not
    // postponed.
    checkedStateAt: -statePollMs,
  };

  /* eslint-disable no-await-in-loop -- polling is sequential by design */
  for (;;) {
    // A suspended tab may wake after the deadline even though the backend
    // has already finished. Read its latest result before timing out.
    const progress = await readSafely(fetchProgress, undefined);

    if (progress && isTerminalStartPhase(progress.phase)) {
      const earlierResult = !watch.sawChange
        && (earlier === undefined || isSameProgress(progress, earlier));
      if (!earlierResult) {
        if (progress.phase === 'error') throw startFailure(progress);
        return progress;
      }
      // The first readable result becomes the baseline when the preflight
      // read failed, so a later change can still identify the new task.
      if (earlier === undefined) earlier = progress;
      const elapsed = now() - startedAt;
      const accepted = await acceptEarlierResult(progress, elapsed, watch, {
        fetchState,
        statePollMs,
        forceStateRead: elapsed >= timeoutMs,
      });
      if (accepted) return progress;
    } else if (progress) {
      watch.sawChange = true;
      onProgress?.(progress);
    }

    if (now() - startedAt >= timeoutMs) {
      throw new AppStartError(
        'timeout',
        `Application start did not finish within ${Math.round(timeoutMs / 1000)} seconds`
      );
    }

    await sleep(pollMs);
  }
  /* eslint-enable no-await-in-loop */
}
