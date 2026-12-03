import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InstallProgress } from '@/hooks/useApps';
import AppsCard from './AppsCard';

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
const api = vi.hoisted(() => ({
  start: vi.fn(),
  getStartProgress: vi.fn(),
  list: vi.fn(),
  getStats: vi.fn(),
}));

vi.mock('sonner', () => ({ toast }));
vi.mock('@/services/api', () => ({ appsApi: api }));
vi.mock('@/i18n/config', () => ({ default: { t: (key: string) => key } }));

// Keep the real shared hook and TanStack mutation observer. Mocking mutate's
// callbacks hides the observer's behavior when starts overlap.
vi.mock('@/hooks', async () => {
  const { useStartApp, useAppStartProgress } = await import('@/hooks/useApps');
  return { useStartApp, useAppStartProgress };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
  }),
}));

vi.mock('react-router-dom', () => ({ useNavigate: () => () => {} }));

const apps = [
  { id: 'alpha', name: 'Alpha', state: 'stopped' },
  { id: 'beta', name: 'Beta', state: 'stopped' },
];

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

type ProgressResponse = { data: InstallProgress };

let queryClient: QueryClient;
let started: Set<string>;
let states: Map<string, string>;
let progress: Map<string, ReturnType<typeof deferred<ProgressResponse>>>;

beforeEach(() => {
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  started = new Set();
  states = new Map(apps.map(app => [app.id, 'stopped']));
  progress = new Map(apps.map(app => [app.id, deferred<ProgressResponse>()]));
  api.start.mockReset().mockImplementation(async (appId: string) => {
    started.add(appId);
    return { data: { task_id: `start-${appId}` } };
  });
  api.getStartProgress.mockReset().mockImplementation(async (appId: string) => {
    if (!started.has(appId)) return { data: null };
    return progress.get(appId)!.promise;
  });
  api.list.mockReset().mockImplementation(async () => ({
    data: apps.map(app => ({ ...app, state: states.get(app.id) })),
  }));
  api.getStats.mockReset().mockResolvedValue({ data: null });
  toast.success.mockReset();
  toast.error.mockReset();
});

afterEach(() => {
  cleanup();
  queryClient.clear();
});

function renderCard(list = apps) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return render(
    <AppsCard
      stats={{ total: list.length, running: 0, stopped: list.length, list }}
    />,
    { wrapper }
  );
}

function startButton(name: string): HTMLButtonElement {
  const row = screen.getByText(name).closest('.group');
  const button = row?.querySelector('button');
  expect(button).toBeTruthy();
  return button as HTMLButtonElement;
}

async function finish(appId: string, error = '') {
  states.set(appId, error ? 'stopped' : 'running');
  await act(async () => {
    progress.get(appId)!.resolve({
      data: {
        task_id: `start-${appId}`,
        phase: error ? 'error' : 'complete',
        percent: error ? 40 : 100,
        message: error || 'Application started',
        app_id: appId,
        error,
      },
    });
  });
}

describe('AppsCard start', () => {
  it('keeps the row pending until the shared start operation completes', async () => {
    renderCard([apps[0]]);

    fireEvent.click(startButton('Alpha'));
    await waitFor(() => expect(api.start).toHaveBeenCalledWith('alpha'));

    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(startButton('Alpha')).toBeDisabled();
    expect(
      screen.getByText('Checking application image...')
    ).toBeInTheDocument();
    expect(screen.getByText('已停止')).toBeInTheDocument();

    await finish('alpha');

    await waitFor(() => expect(startButton('Alpha')).toBeEnabled());
    expect(toast.success).toHaveBeenCalledWith('应用启动成功');
    expect(
      screen.queryByText('Checking application image...')
    ).not.toBeInTheDocument();
  });

  it('shows the backend reason and clears pending when the start fails', async () => {
    renderCard([apps[0]]);

    fireEvent.click(startButton('Alpha'));
    await waitFor(() => expect(api.start).toHaveBeenCalledWith('alpha'));
    await finish('alpha', 'image alpha:1.0.0 is unavailable');

    await waitFor(() => expect(startButton('Alpha')).toBeEnabled());
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith('应用启动失败', {
      description: 'image alpha:1.0.0 is unavailable',
    });
  });

  it('clears each pending row independently when two starts overlap', async () => {
    renderCard();

    fireEvent.click(startButton('Alpha'));
    fireEvent.click(startButton('Beta'));
    await waitFor(() => expect(api.start).toHaveBeenCalledTimes(2));
    expect(startButton('Alpha')).toBeDisabled();
    expect(startButton('Beta')).toBeDisabled();

    await finish('alpha');

    await waitFor(() => expect(startButton('Alpha')).toBeEnabled());
    expect(startButton('Beta')).toBeDisabled();
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();

    await finish('beta');

    await waitFor(() => expect(startButton('Beta')).toBeEnabled());
    expect(toast.success).toHaveBeenCalledTimes(2);
    expect(
      screen.queryByText('Checking application image...')
    ).not.toBeInTheDocument();
  });

  it('reports an earlier failed start even when a later start succeeds first', async () => {
    renderCard();

    fireEvent.click(startButton('Alpha'));
    fireEvent.click(startButton('Beta'));
    await waitFor(() => expect(api.start).toHaveBeenCalledTimes(2));

    await finish('beta');

    await waitFor(() => expect(startButton('Beta')).toBeEnabled());
    expect(startButton('Alpha')).toBeDisabled();
    expect(toast.success).toHaveBeenCalledTimes(1);

    await finish('alpha', 'image alpha:1.0.0 is unavailable');

    await waitFor(() => expect(startButton('Alpha')).toBeEnabled());
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith('应用启动失败', {
      description: 'image alpha:1.0.0 is unavailable',
    });
    expect(
      screen.queryByText('Checking application image...')
    ).not.toBeInTheDocument();
  });
});
