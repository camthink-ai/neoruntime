import type { InstallProgress } from '@/hooks/useApps';

/** How often the start task is read while an application is starting. */
export const START_PROGRESS_POLL_MS = 250;

/**
 * How often the application state is re-read while the task still shows the
 * unchanged result of an earlier start.
 */
export const START_STATE_POLL_MS = 1000;

/**
 * How long an unchanged result of an earlier start is left alone before it
 * is taken as this start's outcome.
 */
export const START_STALE_GRACE_MS = 10_000;

/**
 * The backend bounds one start at 10.5 minutes (image recovery budget plus
 * slack). Waiting longer lets its own verdict arrive first.
 */
export const START_TIMEOUT_MS = 11 * 60_000;

const TERMINAL_PHASES: ReadonlySet<string> = new Set(['complete', 'error']);

const NOT_RUNNING_MESSAGE = 'The start was reported complete, but the application is not running';
const NOT_REPORTED_MESSAGE = 'The backend reported no start progress for this application';

export type AppStartFailure =
  /** The start task reported an error. */
  | 'error'
  /** The task completed, but the application is not running. */
  | 'not_running'
  /** The backend never published a start task. */
  | 'not_reported'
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
  staleGraceMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** What has been learned about the task since the request was sent. */
interface StartWatch {
  /** Set once the task differed from the snapshot taken before the request. */
  sawChange: boolean;
  /** A task has actually been read since the request, even if still stale. */
  sawProgress: boolean;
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
  staleGraceMs: number;
}

/**
 * Judges a result that is identical to the one recorded before the request.
 *
 * It is this start's outcome once the application is running, or once the
 * grace period has passed. Returns false while it could still be the earlier
 * result, and throws once the grace period turns it into a failure.
 */
async function acceptEarlierResult(
  progress: InstallProgress,
  elapsed: number,
  watch: StartWatch,
  rules: EarlierResultRules
): Promise<boolean> {
  if (progress.phase === 'complete') {
    if (elapsed - watch.checkedStateAt >= rules.statePollMs) {
      watch.appState = await readSafely(rules.fetchState, undefined);
      watch.checkedStateAt = elapsed;
    }
    if (watch.appState === 'running') return true;
    // A failed state read cannot establish that the application stopped.
    if (watch.appState === undefined) return false;
  }
  if (elapsed < rules.staleGraceMs) return false;
  throw progress.phase === 'error'
    ? startFailure(progress)
    : new AppStartError('not_running', NOT_RUNNING_MESSAGE);
}

/**
 * Runs one application start to its end.
 *
 * The start request returns as soon as the start is accepted. The work
 * continues in the backend and reports through the `start-<app-id>` task.
 * This resolves when that task completes, and rejects with an
 * `AppStartError` when it fails, is never reported, or does not finish in
 * time.
 *
 * The task ID is fixed per application, so right after the request it still
 * holds the result of the previous start. A result counts as this start's
 * once the task differs from the snapshot read before the request, or, for
 * an unchanged "complete", once the application is running. An unchanged
 * result is taken as this start's outcome after `staleGraceMs`. If the
 * initial read fails, a terminal result needs the same checks: it may
 * still belong to an earlier start.
 */
export async function runAppStart(
  options: AppStartOperationOptions
): Promise<InstallProgress> {
  const { send, fetchProgress, fetchState, onProgress } = options;
  const pollMs = options.pollMs ?? START_PROGRESS_POLL_MS;
  const statePollMs = options.statePollMs ?? START_STATE_POLL_MS;
  const staleGraceMs = options.staleGraceMs ?? START_STALE_GRACE_MS;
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
    sawProgress: false,
    appState: undefined,
    // Counted from the request like `elapsed`, so the first check is not
    // postponed.
    checkedStateAt: -statePollMs,
  };

  /* eslint-disable no-await-in-loop -- polling is sequential by design */
  for (;;) {
    const elapsed = now() - startedAt;
    if (elapsed >= timeoutMs) {
      throw new AppStartError(
        'timeout',
        `Application start did not finish within ${Math.round(timeoutMs / 1000)} seconds`
      );
    }

    const progress = await readSafely(fetchProgress, undefined);
    if (progress) watch.sawProgress = true;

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
      const accepted = await acceptEarlierResult(progress, elapsed, watch, {
        fetchState,
        statePollMs,
        staleGraceMs,
      });
      if (accepted) return progress;
    } else if (progress) {
      watch.sawChange = true;
      onProgress?.(progress);
    } else if (progress === null && !watch.sawProgress && elapsed >= staleGraceMs) {
      throw new AppStartError('not_reported', NOT_REPORTED_MESSAGE);
    }

    await sleep(pollMs);
  }
  /* eslint-enable no-await-in-loop */
}
