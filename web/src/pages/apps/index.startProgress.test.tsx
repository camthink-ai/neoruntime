import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InstallProgress } from '@/hooks/useApps';
import Apps from './index';

const api = vi.hoisted(() => ({
  start: vi.fn(),
  restart: vi.fn(),
  list: vi.fn(),
  getStartProgress: vi.fn(),
  getPermissions: vi.fn(),
  getStats: vi.fn(),
}));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));

vi.mock('@/services/api', () => ({ appsApi: api }));
vi.mock('@/hooks', async () => import('@/hooks/useApps'));
vi.mock('@/i18n/config', () => ({ default: { t: (key: string) => key } }));
vi.mock('sonner', () => ({ toast }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
    i18n: { language: 'en' },
  }),
}));
vi.mock('./components/ImportAppDialog', () => ({ default: () => null }));
vi.mock('./components/ContainerLogsDialog', () => ({ default: () => null }));
vi.mock('./components/ContainerTerminalDialog', () => ({
  default: () => null,
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type ProgressResponse = { data: InstallProgress };

const apps = [
  { id: 'A', name: 'App A', state: 'stopped' },
  { id: 'B', name: 'App B', state: 'stopped' },
];
let queryClient: QueryClient;
let started: Set<string>;
let restarting: Set<string>;
let states: Map<string, string>;
let startGates: Map<string, ReturnType<typeof deferred<ProgressResponse>>>;
let restartGates: Map<string, ReturnType<typeof deferred<{ data: null }>>>;

beforeEach(() => {
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  started = new Set();
  restarting = new Set();
  states = new Map(apps.map(app => [app.id, 'stopped']));
  startGates = new Map(apps.map(app => [app.id, deferred<ProgressResponse>()]));
  restartGates = new Map(apps.map(app => [app.id, deferred<{ data: null }>()]));
  api.start.mockReset().mockImplementation(async (appId: string) => {
    started.add(appId);
    return { data: { task_id: `start-${appId}` } };
  });
  api.restart.mockReset().mockImplementation(async (appId: string) => {
    restarting.add(appId);
    return restartGates.get(appId)!.promise;
  });
  api.getStartProgress.mockReset().mockImplementation(async (appId: string) => {
    if (started.has(appId)) return startGates.get(appId)!.promise;
    if (restarting.has(appId)) {
      return {
        data: {
          task_id: `start-${appId}`,
          phase: 'checking_image',
          percent: 5,
        },
      };
    }
    return { data: null };
  });
  api.list.mockReset().mockImplementation(async () => ({
    data: apps.map(app => ({ ...app, state: states.get(app.id) })),
  }));
  api.getPermissions.mockReset().mockResolvedValue({ data: null });
  api.getStats.mockReset().mockResolvedValue({ data: null });
  toast.success.mockReset();
  toast.error.mockReset();
});

afterEach(() => {
  cleanup();
  queryClient.clear();
});

function renderApps() {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  render(<Apps />, { wrapper });
}

async function openApp(name: string) {
  fireEvent.click(await screen.findByRole('heading', { level: 3, name }));
  return screen.findByRole('dialog', { name });
}

function closeDialog() {
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
}

function card(name: string) {
  const heading = screen.getByRole('heading', { level: 3, name });
  const element = heading.closest('[data-slot="card"]');
  expect(element).toBeTruthy();
  return element as HTMLElement;
}

function cardStartStop(name: string) {
  const button = card(name).querySelector(
    'button[title="启动"], button[title="停止"]'
  );
  expect(button).toBeTruthy();
  return button as HTMLButtonElement;
}

async function finishStart(appId: string, error = '') {
  states.set(appId, error ? 'stopped' : 'running');
  await act(async () => {
    startGates.get(appId)!.resolve({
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

async function finishRestart(appId: string, error = '') {
  restarting.delete(appId);
  await act(async () => {
    if (error) restartGates.get(appId)!.reject(new Error(error));
    else restartGates.get(appId)!.resolve({ data: null });
  });
}

describe('application detail lifecycle state shared with cards', () => {
  it('keeps A card pending after closing its detail without disabling B', async () => {
    renderApps();
    const dialog = await openApp('App A');
    fireEvent.click(within(dialog).getByRole('button', { name: '启动' }));
    await waitFor(() => expect(api.start).toHaveBeenCalledWith('A'));
    closeDialog();

    expect(cardStartStop('App A')).toBeDisabled();
    expect(api.start).toHaveBeenCalledTimes(1);
    const otherDialog = await openApp('App B');
    expect(
      within(otherDialog).getByRole('button', { name: '启动' })
    ).toBeEnabled();
    expect(
      within(otherDialog).queryByText('Checking application image...')
    ).not.toBeInTheDocument();
    closeDialog();

    await finishStart('A');
    await waitFor(() => expect(cardStartStop('App A')).toBeEnabled());
  });

  it('clears overlapping detail starts independently for A and B', async () => {
    renderApps();
    fireEvent.click(
      within(await openApp('App A')).getByRole('button', { name: '启动' })
    );
    await waitFor(() => expect(api.start).toHaveBeenCalledWith('A'));
    closeDialog();
    fireEvent.click(
      within(await openApp('App B')).getByRole('button', { name: '启动' })
    );
    await waitFor(() => expect(api.start).toHaveBeenCalledWith('B'));
    closeDialog();
    expect(cardStartStop('App A')).toBeDisabled();
    expect(cardStartStop('App B')).toBeDisabled();

    await finishStart('A');
    await waitFor(() => expect(cardStartStop('App A')).toBeEnabled());
    expect(cardStartStop('App B')).toBeDisabled();
    expect(toast.success).toHaveBeenCalledTimes(1);

    await finishStart('B');
    await waitFor(() => expect(cardStartStop('App B')).toBeEnabled());
    expect(toast.success).toHaveBeenCalledTimes(2);
  });

  it('clears A after failure even when B succeeds first', async () => {
    renderApps();
    fireEvent.click(
      within(await openApp('App A')).getByRole('button', { name: '启动' })
    );
    await waitFor(() => expect(api.start).toHaveBeenCalledWith('A'));
    closeDialog();
    fireEvent.click(cardStartStop('App B'));
    await waitFor(() => expect(api.start).toHaveBeenCalledWith('B'));

    await finishStart('B');
    await waitFor(() => expect(cardStartStop('App B')).toBeEnabled());
    expect(cardStartStop('App A')).toBeDisabled();
    await finishStart('A', 'Image recovery failed');
    await waitFor(() => expect(cardStartStop('App A')).toBeEnabled());
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith('应用启动失败', {
      description: 'Image recovery failed',
    });
  });

  it('scopes detail restarts to their app and clears overlapping restarts separately', async () => {
    states.set('A', 'running');
    states.set('B', 'running');
    renderApps();
    fireEvent.click(
      within(await openApp('App A')).getByRole('button', { name: '重启' })
    );
    await waitFor(() => expect(api.restart).toHaveBeenCalledWith('A'));
    closeDialog();
    expect(within(card('App A')).getByTitle('重启')).toBeDisabled();
    const otherDialog = await openApp('App B');
    expect(
      within(otherDialog).getByRole('button', { name: '停止' })
    ).toBeEnabled();
    expect(
      within(otherDialog).getByRole('button', { name: '重启' })
    ).toBeEnabled();
    fireEvent.click(within(otherDialog).getByRole('button', { name: '重启' }));
    await waitFor(() => expect(api.restart).toHaveBeenCalledWith('B'));
    closeDialog();

    await finishRestart('B');
    await waitFor(() => expect(within(card('App B')).getByTitle('重启')).toBeEnabled());
    expect(within(card('App A')).getByTitle('重启')).toBeDisabled();
    await finishRestart('A', 'Container restart failed');
    await waitFor(() => expect(within(card('App A')).getByTitle('重启')).toBeEnabled());
    expect(toast.success).toHaveBeenCalledWith('应用重启成功');
    expect(toast.error).toHaveBeenCalledWith('应用重启失败', {
      description: 'Container restart failed',
    });
  });
});
