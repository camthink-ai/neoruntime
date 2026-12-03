import type { ComponentProps, ReactNode } from 'react';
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
import type { AppTemplate } from '@/services/types';
import type { InstallProgress } from '@/hooks/useApps';
import AppDetailDialog from './AppDetailDialog';

const api = vi.hoisted(() => ({
  getPermissions: vi.fn(),
  getStats: vi.fn(),
  start: vi.fn(),
  restart: vi.fn(),
  getStartProgress: vi.fn(),
  list: vi.fn(),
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

const app = {
  id: 'demo',
  key: 'demo',
  name: 'Demo',
  category: 'Other',
  version: '1.0.0',
  state: 'stopped',
  isInstalled: true,
  tags: [],
} as unknown as AppTemplate;
const otherApp = { ...app, id: 'other', key: 'other', name: 'Other' };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

const progress = (
  phase: string,
  percent: number,
  appId = 'demo'
): InstallProgress => ({
  task_id: `start-${appId}`,
  phase,
  percent,
  message: '',
  app_id: appId,
  error: '',
});

let queryClient: QueryClient;
let started: Set<string>;
let startGates: Map<
  string,
  ReturnType<typeof deferred<{ data: InstallProgress }>>
>;
let restartGates: Map<string, ReturnType<typeof deferred<{ data: null }>>>;

function renderDialog(
  cached?: unknown,
  props: Partial<ComponentProps<typeof AppDetailDialog>> = {}
) {
  if (cached) queryClient.setQueryData(['app-start-progress', 'demo'], cached);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const view = (selected: AppTemplate | null, open = true) => (
    <AppDetailDialog
      app={selected}
      open={open}
      onOpenChange={() => {}}
      {...props}
    />
  );
  const rendered = render(view(app), { wrapper });
  return {
    ...rendered,
    selectApp: (selected: AppTemplate | null, open = true) => rendered.rerender(view(selected, open)),
  };
}

beforeEach(() => {
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  started = new Set();
  startGates = new Map(
    ['demo', 'other'].map(id => [id, deferred<{ data: InstallProgress }>()])
  );
  restartGates = new Map(
    ['demo', 'other'].map(id => [id, deferred<{ data: null }>()])
  );
  api.getPermissions.mockReset().mockResolvedValue({ data: null });
  api.getStats.mockReset().mockResolvedValue({ data: null });
  api.start.mockReset().mockImplementation(async (id: string) => {
    started.add(id);
    return { data: { task_id: `start-${id}` } };
  });
  api.restart
    .mockReset()
    .mockImplementation(async (id: string) => restartGates.get(id)!.promise);
  api.getStartProgress
    .mockReset()
    .mockImplementation(async (id: string) => (started.has(id) ? startGates.get(id)!.promise : { data: null }));
  api.list.mockReset().mockResolvedValue({ data: [app, otherApp] });
  toast.success.mockReset();
  toast.error.mockReset();
});

afterEach(() => {
  cleanup();
  queryClient.clear();
});

describe('AppDetailDialog lifecycle progress', () => {
  it('shows shared start progress and keeps its start button disabled', () => {
    renderDialog(progress('restoring_image', 20), { isStartPending: true });
    expect(
      screen.getByText('Restoring application image...')
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '启动' })).toBeDisabled();
  });

  it('offers the start button when nothing is in flight', () => {
    renderDialog();
    expect(
      screen.queryByText('Checking application image...')
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '启动' })).toBeEnabled();
  });

  it('delegates starts to the parent when a shared handler is provided', () => {
    const onStart = vi.fn();
    renderDialog(undefined, { onStart });
    fireEvent.click(screen.getByRole('button', { name: '启动' }));
    expect(onStart).toHaveBeenCalledWith(app);
    expect(api.start).not.toHaveBeenCalled();
  });

  it('delegates restarts to the parent when a shared handler is provided', () => {
    const onRestart = vi.fn();
    const running = { ...app, state: 'running' };
    const view = renderDialog(undefined, { onRestart });
    view.selectApp(running);
    fireEvent.click(screen.getByRole('button', { name: '重启' }));
    expect(onRestart).toHaveBeenCalledWith(running);
    expect(api.restart).not.toHaveBeenCalled();
  });

  it('keeps standalone starts scoped by app across closing and switching', async () => {
    const view = renderDialog();
    fireEvent.click(screen.getByRole('button', { name: '启动' }));
    await waitFor(() => expect(api.start).toHaveBeenCalledWith('demo'));
    view.selectApp(null, false);
    view.selectApp(otherApp);
    expect(screen.getByRole('button', { name: '启动' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: '启动' }));
    await waitFor(() => expect(api.start).toHaveBeenCalledWith('other'));
    view.selectApp(app);
    expect(screen.getByRole('button', { name: '启动' })).toBeDisabled();

    await act(async () => {
      startGates
        .get('other')!
        .resolve({ data: progress('complete', 100, 'other') });
    });
    expect(screen.getByRole('button', { name: '启动' })).toBeDisabled();
    view.selectApp(otherApp);
    await waitFor(() => expect(screen.getByRole('button', { name: '启动' })).toBeEnabled());
    view.selectApp(app);
    await act(async () => {
      startGates.get('demo')!.resolve({ data: progress('complete', 100) });
    });
    await waitFor(() => expect(screen.getByRole('button', { name: '启动' })).toBeEnabled());
    expect(toast.success).toHaveBeenCalledTimes(2);
  });

  it('keeps standalone restarts scoped by app and clears each independently', async () => {
    const running = { ...app, state: 'running' };
    const otherRunning = { ...otherApp, state: 'running' };
    const view = renderDialog();
    view.selectApp(running);
    fireEvent.click(screen.getByRole('button', { name: '重启' }));
    await waitFor(() => expect(api.restart).toHaveBeenCalledWith('demo'));
    view.selectApp(null, false);
    view.selectApp(otherRunning);
    expect(screen.getByRole('button', { name: '重启' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '停止' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: '重启' }));
    await waitFor(() => expect(api.restart).toHaveBeenCalledWith('other'));
    view.selectApp(running);
    expect(screen.getByRole('button', { name: '重启' })).toBeDisabled();

    await act(async () => {
      restartGates.get('other')!.resolve({ data: null });
    });
    expect(screen.getByRole('button', { name: '重启' })).toBeDisabled();
    view.selectApp(otherRunning);
    await waitFor(() => expect(screen.getByRole('button', { name: '重启' })).toBeEnabled());
    view.selectApp(running);
    await act(async () => {
      restartGates.get('demo')!.resolve({ data: null });
    });
    await waitFor(() => expect(screen.getByRole('button', { name: '重启' })).toBeEnabled());
    expect(toast.success).toHaveBeenCalledTimes(2);
  });
});
