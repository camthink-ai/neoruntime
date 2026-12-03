import { describe, expect, it, vi, type Mock } from 'vitest';
import type { InstallProgress } from '@/hooks/useApps';
import {
  AppStartError,
  runAppStart,
  type AppStartOperationOptions,
} from './appStartOperation';

const task = (phase: string, percent: number, error = ''): InstallProgress => ({
  task_id: 'start-demo',
  phase,
  percent,
  message: `${phase} message`,
  app_id: 'demo',
  error,
});

/** A reader for the start task whose type matches the operation options. */
const progressReader = () => vi.fn<() => Promise<InstallProgress | null>>();

// A wall-clock instant, so a mix-up of absolute and relative time shows.
const CLOCK_START_MS = 1_796_277_361_620;

/** Virtual clock: sleeping advances time instead of waiting. */
function createClock() {
  let time = 0;
  return {
    now: () => CLOCK_START_MS + time,
    sleep: async (ms: number) => {
      time += ms;
      await Promise.resolve();
    },
    get time() {
      return time;
    },
  };
}

type Clock = ReturnType<typeof createClock>;

/** Lets pending microtasks run so promise chains settle without timers. */
async function settle() {
  for (let i = 0; i < 40; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await Promise.resolve();
  }
}

interface Tracked {
  settled: boolean;
  value: unknown;
  error: unknown;
}

function track(promise: Promise<unknown>): Tracked {
  const state: Tracked = { settled: false, value: undefined, error: undefined };
  promise.then(
    value => {
      state.settled = true;
      state.value = value;
    },
    error => {
      state.settled = true;
      state.error = error;
    }
  );
  return state;
}

/** Pumps the virtual clock until it passes `time` or the promise settles. */
async function runUntil(clock: Clock, time: number, state?: Tracked) {
  for (let i = 0; i < 200; i += 1) {
    if (clock.time >= time || state?.settled) break;
    // eslint-disable-next-line no-await-in-loop
    await settle();
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

function setup(
  fetchProgress: Mock<() => Promise<InstallProgress | null>>,
  overrides: Partial<AppStartOperationOptions> = {}
) {
  const clock = createClock();
  const onProgress = vi.fn();
  const promise = runAppStart({
    send: async () => undefined,
    fetchProgress: async () => fetchProgress(),
    fetchState: async () => 'stopped',
    onProgress,
    sleep: clock.sleep,
    now: clock.now,
    pollMs: 250,
    statePollMs: 1000,
    timeoutMs: 60_000,
    ...overrides,
  });
  return { clock, onProgress, promise };
}

describe('runAppStart', () => {
  it('resolves when the start task completes and reports each running phase', async () => {
    const fetchProgress = progressReader()
      .mockResolvedValueOnce(null) // snapshot read before the request
      .mockResolvedValueOnce(task('checking_image', 5))
      .mockResolvedValueOnce(task('starting_container', 92))
      .mockResolvedValueOnce(task('complete', 100));
    const { promise, onProgress } = setup(fetchProgress);
    const state = track(promise);

    await settle();

    expect(state.settled).toBe(true);
    await expect(promise).resolves.toMatchObject({ phase: 'complete' });
    expect(onProgress.mock.calls.map(([progress]) => progress.phase)).toEqual([
      'checking_image',
      'starting_container',
    ]);
  });

  it('stays pending while the task is still in progress', async () => {
    const fetchProgress = progressReader()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(task('checking_image', 5))
      .mockResolvedValue(task('restoring_image', 20));
    const { promise, onProgress, clock } = setup(fetchProgress);
    const state = track(promise);

    await settle();

    expect(state.settled).toBe(false);
    expect(clock.time).toBeGreaterThan(1000);
    expect(onProgress.mock.calls.map(([progress]) => progress.phase)).toContain(
      'restoring_image'
    );

    fetchProgress.mockResolvedValue(task('complete', 100));
    await settle();

    expect(state.settled).toBe(true);
    await expect(promise).resolves.toMatchObject({ phase: 'complete' });
  });

  it('rejects with the backend error when the start fails', async () => {
    const fetchProgress = progressReader()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(task('checking_image', 5))
      .mockResolvedValueOnce(task('pulling_image', 40))
      .mockResolvedValueOnce(
        task('error', 40, 'image demo:1.0.0 is unavailable')
      );
    const { promise, onProgress } = setup(fetchProgress);
    const state = track(promise);

    await settle();

    expect(state.settled).toBe(true);
    await expect(promise).rejects.toMatchObject({
      name: 'AppStartError',
      reason: 'error',
      message: 'image demo:1.0.0 is unavailable',
    });
    expect(onProgress.mock.calls.map(([progress]) => progress.phase)).toEqual([
      'checking_image',
      'pulling_image',
    ]);
  });

  it('falls back to the task message when the failure carries no detail', async () => {
    const fetchProgress = progressReader()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        ...task('error', 5),
        message: 'Start failed: App not found: demo',
      });
    const { promise } = setup(fetchProgress);

    await expect(promise).rejects.toMatchObject({
      message: 'Start failed: App not found: demo',
    });
  });

  it('ignores the result of an earlier start until the task changes', async () => {
    const earlier = task('complete', 100);
    const gate = deferred<InstallProgress>();
    const fetchProgress = progressReader()
      .mockResolvedValueOnce(earlier) // snapshot: the earlier start finished
      .mockResolvedValueOnce(earlier) // the backend has not replaced the task yet
      .mockResolvedValueOnce(earlier)
      .mockImplementationOnce(() => gate.promise);
    const fetchState = vi.fn(async () => 'stopped');
    const { promise, onProgress } = setup(fetchProgress, { fetchState });
    const state = track(promise);

    // The loop has read the stale result twice and now waits on the gate.
    await settle();

    expect(fetchProgress).toHaveBeenCalledTimes(4);
    expect(state.settled).toBe(false);
    expect(onProgress).not.toHaveBeenCalled();
    expect(fetchState).toHaveBeenCalled();

    fetchProgress.mockResolvedValue(task('complete', 100));
    gate.resolve(task('checking_image', 5));
    await settle();

    expect(state.settled).toBe(true);
    await expect(promise).resolves.toMatchObject({ phase: 'complete' });
    expect(onProgress.mock.calls.map(([progress]) => progress.phase)).toEqual([
      'checking_image',
    ]);
  });

  it('accepts an unchanged "complete" once the application is running', async () => {
    const done = task('complete', 100);
    const fetchProgress = progressReader().mockResolvedValue(done);
    let appState = 'stopped';
    const fetchState = vi.fn(async () => appState);
    const { promise } = setup(fetchProgress, { fetchState });
    const state = track(promise);

    await settle();

    expect(state.settled).toBe(false);

    appState = 'running';
    await settle();

    expect(state.settled).toBe(true);
    await expect(promise).resolves.toMatchObject({ phase: 'complete' });
  });

  it('waits for the full deadline when an unchanged completion cannot be confirmed', async () => {
    const fetchProgress = progressReader().mockResolvedValue(
      task('complete', 100)
    );
    const fetchState = vi.fn(async () => 'stopped');
    const { promise, clock } = setup(fetchProgress, { fetchState, timeoutMs: 15_000 });
    const state = track(promise);

    await runUntil(clock, 12_000, state);
    expect(state.settled).toBe(false);
    await runUntil(clock, 16_000, state);

    await expect(promise).rejects.toMatchObject({ reason: 'timeout' });
    expect(fetchState.mock.calls.length).toBeGreaterThan(1);
  });

  it('waits for the full deadline when the backend reports no start task', async () => {
    const fetchProgress = progressReader().mockResolvedValue(null);
    const { promise, clock } = setup(fetchProgress, { timeoutMs: 15_000 });
    const state = track(promise);

    await runUntil(clock, 12_000, state);
    expect(state.settled).toBe(false);

    await runUntil(clock, 16_000, state);
    expect(state.settled).toBe(true);
    await expect(promise).rejects.toMatchObject({ reason: 'timeout' });
  });

  it.each(['missing', 'complete', 'error'])(
    'follows a start queued for fifteen seconds with %s previous progress',
    async previousPhase => {
      const previous = previousPhase === 'missing' ? null : task(previousPhase, 100);
      const fetchProgress = progressReader()
        .mockResolvedValueOnce(previous)
        .mockImplementation(async () => {
          if (clock.time < 15_000) return previous;
          return clock.time < 15_250
            ? task('checking_image', 5)
            : task('complete', 100);
        });
      const { promise, clock, onProgress } = setup(fetchProgress);
      const state = track(promise);

      await runUntil(clock, 12_000, state);
      expect(state.settled).toBe(false);
      await runUntil(clock, 16_000, state);

      await expect(promise).resolves.toMatchObject({ phase: 'complete' });
      expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({ phase: 'checking_image' }));
    }
  );

  it.each(['missing', 'complete', 'error'])(
    'reports the new failure after waiting behind %s previous progress',
    async previousPhase => {
      const previous = previousPhase === 'missing' ? null : task(previousPhase, 100, 'old error');
      const fetchProgress = progressReader()
        .mockResolvedValueOnce(previous)
        .mockImplementation(async () => {
          if (clock.time < 15_000) return previous;
          return clock.time < 15_250
            ? task('checking_image', 5)
            : task('error', 5, 'new start failed');
        });
      const { promise, clock } = setup(fetchProgress);
      const state = track(promise);

      await runUntil(clock, 12_000, state);
      expect(state.settled).toBe(false);
      await runUntil(clock, 16_000, state);

      await expect(promise).rejects.toMatchObject({ reason: 'error', message: 'new start failed' });
    }
  );

  it('times out an unchanged earlier failure instead of reporting it as this start', async () => {
    const fetchProgress = progressReader().mockResolvedValue(task('error', 100, 'old failure'));
    const { promise } = setup(fetchProgress, { timeoutMs: 15_000 });

    await expect(promise).rejects.toMatchObject({ reason: 'timeout' });
  });

  it('times out when the start never finishes', async () => {
    const fetchProgress = progressReader()
      .mockResolvedValueOnce(null)
      .mockResolvedValue(task('restoring_image', 20));
    const { promise, clock } = setup(fetchProgress, { timeoutMs: 5000 });

    await runUntil(clock, 6000);

    await expect(promise).rejects.toMatchObject({ reason: 'timeout' });
    expect(fetchProgress.mock.calls.length).toBeGreaterThan(5);
  });

  it('reads a completed task after waking beyond the deadline', async () => {
    let time = 0;
    const fetchProgress = progressReader()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(task('restoring_image', 20))
      .mockResolvedValueOnce(task('complete', 100));
    const { promise } = setup(fetchProgress, {
      timeoutMs: 15_000,
      now: () => CLOCK_START_MS + time,
      sleep: async () => { time += 20_000; },
    });

    await expect(promise).resolves.toMatchObject({ phase: 'complete' });
    expect(time).toBeGreaterThan(15_000);
    expect(fetchProgress).toHaveBeenCalledTimes(3);
  });

  it('confirms an unchanged completion from current state after waking beyond the deadline', async () => {
    let time = 0;
    const fetchProgress = progressReader().mockResolvedValue(task('complete', 100));
    const fetchState = vi.fn(async () => (time < 15_000 ? 'stopped' : 'running'));
    const { promise } = setup(fetchProgress, {
      fetchState,
      timeoutMs: 15_000,
      now: () => CLOCK_START_MS + time,
      sleep: async () => { time += 20_000; },
    });

    await expect(promise).resolves.toMatchObject({ phase: 'complete' });
    expect(fetchState).toHaveBeenCalledTimes(2);
  });

  it('reports a new backend failure instead of a generic timeout after waking', async () => {
    let time = 0;
    const fetchProgress = progressReader()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(task('restoring_image', 20))
      .mockResolvedValueOnce(task('error', 20, 'image recovery failed'));
    const { promise } = setup(fetchProgress, {
      timeoutMs: 15_000,
      now: () => CLOCK_START_MS + time,
      sleep: async () => { time += 20_000; },
    });

    await expect(promise).rejects.toMatchObject({ reason: 'error', message: 'image recovery failed' });
    expect(fetchProgress).toHaveBeenCalledTimes(3);
  });

  it('refreshes state at the deadline even inside the normal state-poll interval', async () => {
    let time = 0;
    const fetchProgress = progressReader().mockResolvedValue(task('complete', 100));
    const fetchState = vi.fn(async () => (time < 500 ? 'stopped' : 'running'));
    const { promise } = setup(fetchProgress, {
      fetchState,
      timeoutMs: 500,
      statePollMs: 1000,
      now: () => CLOCK_START_MS + time,
      sleep: async () => { time += 600; },
    });

    await expect(promise).resolves.toMatchObject({ phase: 'complete' });
    expect(fetchState).toHaveBeenCalledTimes(2);
  });

  it('uses the time after a slow progress read to force the final state check', async () => {
    let time = 0;
    const done = task('complete', 100);
    const fetchProgress = progressReader()
      .mockResolvedValueOnce(done)
      .mockResolvedValueOnce(done)
      .mockImplementation(async () => { time += 300; return done; });
    const fetchState = vi.fn(async () => (time < 500 ? 'stopped' : 'running'));
    const { promise } = setup(fetchProgress, {
      fetchState,
      timeoutMs: 500,
      statePollMs: 1000,
      now: () => CLOCK_START_MS + time,
      sleep: async ms => { time += ms; },
    });

    await expect(promise).resolves.toMatchObject({ phase: 'complete' });
    expect(fetchState).toHaveBeenCalledTimes(2);
  });

  it('times out after a final read still reports an unfinished task on wake', async () => {
    let time = 0;
    const fetchProgress = progressReader()
      .mockResolvedValueOnce(null)
      .mockResolvedValue(task('restoring_image', 20));
    const { promise } = setup(fetchProgress, {
      timeoutMs: 15_000,
      now: () => CLOCK_START_MS + time,
      sleep: async () => { time += 20_000; },
    });

    await expect(promise).rejects.toMatchObject({ reason: 'timeout' });
    expect(fetchProgress).toHaveBeenCalledTimes(3);
  });

  it('keeps polling through transient read errors', async () => {
    const fetchProgress = progressReader()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(task('checking_image', 5))
      .mockRejectedValueOnce(new Error('socket hang up'))
      .mockResolvedValueOnce(task('complete', 100));
    const fetchState = vi.fn().mockRejectedValue(new Error('socket hang up'));
    const { promise } = setup(fetchProgress, { fetchState });

    await expect(promise).resolves.toMatchObject({ phase: 'complete' });
  });

  it('keeps polling through a read failure after ten seconds of image recovery', async () => {
    let time = 0;
    let failedRead = false;
    const fetchProgress = progressReader()
      .mockResolvedValueOnce(null)
      .mockImplementation(async () => {
        if (time < 10_000) return task('restoring_image', 20);
        if (!failedRead) {
          failedRead = true;
          throw new Error('temporary network failure');
        }
        return task('complete', 100);
      });
    const { promise } = setup(fetchProgress, {
      now: () => CLOCK_START_MS + time,
      sleep: async ms => { time += ms; },
    });

    await expect(promise).resolves.toMatchObject({ phase: 'complete' });
    expect(failedRead).toBe(true);
    expect(time).toBeGreaterThan(10_000);
  });

  it('keeps an observed start pending if its task temporarily disappears after ten seconds', async () => {
    let time = 0;
    let missingRead = false;
    const fetchProgress = progressReader()
      .mockResolvedValueOnce(null)
      .mockImplementation(async () => {
        if (time < 10_000) return task('restoring_image', 20);
        if (!missingRead) {
          missingRead = true;
          return null;
        }
        return task('complete', 100);
      });
    const { promise } = setup(fetchProgress, {
      now: () => CLOCK_START_MS + time,
      sleep: async ms => { time += ms; },
    });

    await expect(promise).resolves.toMatchObject({ phase: 'complete' });
    expect(missingRead).toBe(true);
  });

  it('times out unreadable progress without claiming that no task exists', async () => {
    const fetchProgress = progressReader()
      .mockRejectedValue(new Error('network unavailable'));
    const { promise } = setup(fetchProgress, { timeoutMs: 15_000 });

    await expect(promise).rejects.toMatchObject({ reason: 'timeout' });
  });

  it('does not accept an old completion when the snapshot read failed', async () => {
    const gate = deferred<InstallProgress>();
    const fetchProgress = progressReader()
      .mockRejectedValueOnce(new Error('snapshot unavailable'))
      .mockResolvedValueOnce(task('complete', 100))
      .mockImplementationOnce(() => gate.promise);
    const fetchState = vi.fn(async () => 'stopped');
    const { promise } = setup(fetchProgress, { fetchState });
    const state = track(promise);

    await settle();
    expect(state.settled).toBe(false);
    expect(fetchState).toHaveBeenCalled();

    fetchProgress.mockResolvedValue(task('complete', 100));
    gate.resolve(task('starting_container', 92));
    await expect(promise).resolves.toMatchObject({ phase: 'complete' });
  });

  it('does not accept an old failure when the snapshot read failed', async () => {
    const gate = deferred<InstallProgress>();
    const fetchProgress = progressReader()
      .mockRejectedValueOnce(new Error('snapshot unavailable'))
      .mockResolvedValueOnce(task('error', 20, 'previous failure'))
      .mockImplementationOnce(() => gate.promise);
    const { promise } = setup(fetchProgress);
    const state = track(promise);

    await settle();
    expect(state.settled).toBe(false);

    fetchProgress.mockResolvedValue(task('complete', 100));
    gate.resolve(task('starting_container', 92));
    await expect(promise).resolves.toMatchObject({ phase: 'complete' });
  });

  it('does not judge a stale completion from an unreadable application state', async () => {
    const fetchProgress = progressReader().mockResolvedValue(task('complete', 100));
    const fetchState = vi.fn().mockRejectedValue(new Error('network unavailable'));
    const { promise } = setup(fetchProgress, { fetchState, timeoutMs: 15_000 });

    await expect(promise).rejects.toMatchObject({ reason: 'timeout' });
  });

  it('can follow a start after an unreadable earlier task', async () => {
    const fetchProgress = progressReader()
      .mockRejectedValueOnce(new Error('task not found: start-demo'))
      .mockResolvedValueOnce(task('checking_image', 5))
      .mockResolvedValueOnce(task('complete', 100));
    const { promise } = setup(fetchProgress);

    await expect(promise).resolves.toMatchObject({ phase: 'complete' });
  });

  it('accepts the outcome of an operation that was already in flight', async () => {
    const fetchProgress = progressReader()
      .mockResolvedValueOnce(task('restoring_image', 20))
      .mockResolvedValueOnce(task('starting_container', 92))
      .mockResolvedValueOnce(task('complete', 100));
    const { promise } = setup(fetchProgress);

    await expect(promise).resolves.toMatchObject({ phase: 'complete' });
  });

  it('propagates a rejected start request without polling', async () => {
    const fetchProgress = progressReader().mockResolvedValue(null);
    const { promise } = setup(fetchProgress, {
      send: async () => {
        throw new Error('App Manager not available');
      },
    });

    await expect(promise).rejects.toThrow('App Manager not available');
    expect(fetchProgress).toHaveBeenCalledTimes(1);
  });

  it('describes failures with the AppStartError name', () => {
    const error = new AppStartError('timeout', 'Application start timed out');
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('AppStartError');
    expect(error.reason).toBe('timeout');
    expect(error.message).toBe('Application start timed out');
  });
});
