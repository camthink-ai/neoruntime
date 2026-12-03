import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { START_TIMEOUT_MS } from '@/pages/apps/lib/appStartOperation';
import { useStartApp } from './useApps';

const api = vi.hoisted(() => ({
  start: vi.fn(),
  getStartProgress: vi.fn(),
  get: vi.fn(),
  list: vi.fn(),
}));

vi.mock('@/services/api', () => ({ appsApi: api }));

const PROGRESS_KEY = ['app-start-progress', 'demo'];

const envelope = (phase: string, percent: number, error = '') => ({
  code: 0,
  message: 'Success',
  data: {
    task_id: 'start-demo',
    phase,
    percent,
    message: `${phase} message`,
    app_id: 'demo',
    error,
  },
});

const accepted = {
  code: 0,
  message: 'Success',
  data: { message: 'Application start initiated', task_id: 'start-demo' },
};

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

/** Advances the fake clock in small steps until `done` holds. */
async function advanceUntil(done: () => boolean, limitMs: number) {
  for (let elapsed = 0; elapsed <= limitMs && !done(); elapsed += 50) {
    // eslint-disable-next-line no-await-in-loop
    await advance(50);
  }
  expect(done()).toBe(true);
}

let queryClient: QueryClient;

beforeEach(() => {
  vi.useFakeTimers();
  queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  api.start.mockReset();
  api.getStartProgress.mockReset();
  api.get.mockReset();
  api.list.mockReset();
});

afterEach(() => {
  queryClient.clear();
  vi.useRealTimers();
});

function renderStart() {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return renderHook(() => ({ start: useStartApp() }), { wrapper });
}

describe('useStartApp', () => {
  it('stays pending until the start task really completes, then refreshes the app views', async () => {
    api.start.mockResolvedValue(accepted);
    api.getStartProgress
      // The earlier start's result, read before the request and again
      // before the backend replaces the task.
      .mockResolvedValueOnce(envelope('complete', 100))
      .mockResolvedValueOnce(envelope('complete', 100))
      .mockResolvedValueOnce(envelope('complete', 100))
      .mockResolvedValueOnce(envelope('checking_image', 5))
      .mockResolvedValueOnce(envelope('starting_container', 92))
      .mockResolvedValueOnce(envelope('complete', 100));
    api.get.mockResolvedValue({
      code: 0,
      data: { id: 'demo', name: 'Demo', state: 'stopped' },
    });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const onSuccess = vi.fn();
    const { result } = renderStart();

    act(() => result.current.start.mutate('demo', { onSuccess }));
    await advance(0);

    expect(api.start).toHaveBeenCalledWith('demo');
    expect(result.current.start.isPending).toBe(true);
    expect(queryClient.getQueryData(PROGRESS_KEY)).toMatchObject({
      phase: 'checking_image',
      percent: 0,
    });

    // Two stale reads in: the earlier "complete" is not this start's result.
    await advanceUntil(() => api.getStartProgress.mock.calls.length >= 3, 2000);
    expect(result.current.start.isPending).toBe(true);
    expect(onSuccess).not.toHaveBeenCalled();
    expect(queryClient.getQueryData(PROGRESS_KEY)).toMatchObject({
      percent: 0,
    });

    await advanceUntil(
      () => (
          queryClient.getQueryData(PROGRESS_KEY) as
            | { phase?: string }
            | undefined
        )?.phase === 'starting_container',
      2000
    );
    expect(result.current.start.isPending).toBe(true);
    expect(onSuccess).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();

    await advanceUntil(() => !result.current.start.isPending, 2000);

    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['apps', 'demo'] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['apps'] });
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ['dashboard', 'platformStats'],
    });
  });

  it('rejects with the backend error when the start fails, and still refreshes the app views', async () => {
    api.start.mockResolvedValue(accepted);
    api.getStartProgress
      .mockResolvedValueOnce(envelope('complete', 100))
      .mockResolvedValueOnce(envelope('checking_image', 5))
      .mockResolvedValueOnce(envelope('pulling_image', 40))
      .mockResolvedValueOnce(
        envelope('error', 40, 'image demo:1.0.0 is unavailable')
      );
    api.get.mockResolvedValue({
      code: 0,
      data: { id: 'demo', name: 'Demo', state: 'stopped' },
    });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const onSuccess = vi.fn();
    const onError = vi.fn();
    const { result } = renderStart();

    act(() => result.current.start.mutate('demo', { onSuccess, onError }));
    // The pending state is batched; let it land before waiting for the end.
    await advance(0);
    expect(result.current.start.isPending).toBe(true);
    await advanceUntil(() => !result.current.start.isPending, 3000);

    expect(onSuccess).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toMatchObject({
      message: 'image demo:1.0.0 is unavailable',
    });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['apps'] });
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ['dashboard', 'platformStats'],
    });
  });

  it('reads the earlier task before sending the start request', async () => {
    api.start.mockResolvedValue(accepted);
    api.getStartProgress
      .mockResolvedValueOnce(envelope('complete', 100))
      .mockResolvedValue(envelope('complete', 100));
    api.get.mockResolvedValue({
      code: 0,
      data: { id: 'demo', name: 'Demo', state: 'running' },
    });
    const { result } = renderStart();

    act(() => result.current.start.mutate('demo'));
    // The application already runs, so this start settles at once.
    await advance(0);
    expect(result.current.start.isPending).toBe(false);

    const [snapshotCall] = api.getStartProgress.mock.invocationCallOrder;
    const [startCall] = api.start.mock.invocationCallOrder;
    expect(snapshotCall).toBeLessThan(startCall);
  });

  it('confirms an unchanged completion from registry detail for a running multi-container app', async () => {
    const completed = envelope('complete', 100);
    api.start.mockResolvedValue(accepted);
    // A no-op start has the same terminal contents as the earlier start.
    api.getStartProgress.mockResolvedValue(completed);
    api.list.mockResolvedValue({
      code: 0,
      data: [{
        id: 'demo',
        state: 'stopped',
        container_id: 'aipc-demo-main',
      }],
    });
    api.get.mockResolvedValue({
      code: 0,
      data: { id: 'demo', state: 'running', container_id: 'aipc-demo-main' },
    });
    const onSuccess = vi.fn();
    const onError = vi.fn();
    const { result } = renderStart();

    act(() => result.current.start.mutate('demo', { onSuccess, onError }));
    await advance(0);

    expect(api.start).toHaveBeenCalledWith('demo');
    expect(api.get).toHaveBeenCalledWith('demo', { silent: true });
    expect(api.list).not.toHaveBeenCalled();
    expect(result.current.start.isPending).toBe(false);
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it.each([
    { status: 404, data: { code: 4000, message: 'task not found: start-demo' } },
    { data: { code: 4000, message: 'task not found: start-demo' } },
  ])('keeps a missing task pending until the operation deadline (%j)', async missing => {
    api.start.mockResolvedValue(accepted);
    api.getStartProgress.mockRejectedValue(missing);
    const onError = vi.fn();
    const { result } = renderStart();

    act(() => result.current.start.mutate('demo', { onError }));
    // The pending state is batched; let it land before waiting for the end.
    await advance(0);
    expect(result.current.start.isPending).toBe(true);
    await advance(15_000);
    expect(result.current.start.isPending).toBe(true);
    expect(onError).not.toHaveBeenCalled();

    await advance(START_TIMEOUT_MS);
    expect(result.current.start.isPending).toBe(false);

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toMatchObject({ reason: 'timeout' });
  });

  it('does not treat a failed snapshot read as proof that an old completion belongs to this start', async () => {
    api.start.mockResolvedValue(accepted);
    api.getStartProgress
      .mockRejectedValueOnce(new Error('network unavailable'))
      .mockResolvedValueOnce(envelope('complete', 100))
      .mockResolvedValueOnce(envelope('checking_image', 5))
      .mockResolvedValueOnce(envelope('complete', 100));
    api.get.mockResolvedValue({ data: { id: 'demo', state: 'stopped' } });
    const onSuccess = vi.fn();
    const { result } = renderStart();

    act(() => result.current.start.mutate('demo', { onSuccess }));
    await advance(0);
    expect(result.current.start.isPending).toBe(true);
    expect(onSuccess).not.toHaveBeenCalled();
    expect(api.get).toHaveBeenCalledWith('demo', { silent: true });

    await advanceUntil(() => !result.current.start.isPending, 2000);
    expect(onSuccess).toHaveBeenCalledTimes(1);
  });

  it('does not turn a late service error into a missing-task failure', async () => {
    const startedAt = Date.now();
    let failedRead = false;
    api.start.mockResolvedValue(accepted);
    api.getStartProgress
      .mockResolvedValueOnce({ data: null })
      .mockImplementation(async () => {
        if (Date.now() - startedAt < 10_000) return envelope('restoring_image', 20);
        if (!failedRead) {
          failedRead = true;
          throw Object.assign(new Error('Temporarily unavailable'), {
            status: 503,
            data: { code: 3000, message: 'Temporarily unavailable' },
          });
        }
        return envelope('complete', 100);
      });
    const onSuccess = vi.fn();
    const onError = vi.fn();
    const { result } = renderStart();

    act(() => result.current.start.mutate('demo', { onSuccess, onError }));
    await advance(0);
    await advanceUntil(() => !result.current.start.isPending, 15_000);

    expect(failedRead).toBe(true);
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });
});
