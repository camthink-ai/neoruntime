import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppTemplate } from '@/services/types';
import AppDetailDialog from './AppDetailDialog';

const api = vi.hoisted(() => ({
  get: vi.fn(),
  getPermissions: vi.fn(),
  getStats: vi.fn(),
}));

vi.mock('@/services/api', () => ({ appsApi: api }));
// initReactI18next stub: the @/hooks barrel transitively loads the real
// i18n configuration.
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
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

const progress = (phase: string, percent: number) => ({
  task_id: 'start-demo',
  phase,
  percent,
  message: '',
  app_id: 'demo',
  error: '',
});

function renderDialog(cached?: unknown, props: Record<string, unknown> = {}) {
  const queryClient = new QueryClient();
  if (cached) {
    queryClient.setQueryData(['app-start-progress', 'demo'], cached);
  }
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  render(
    <AppDetailDialog
      app={app}
      open
      onOpenChange={() => {}}
      {...(props as object)}
    />,
    { wrapper }
  );
}

beforeEach(() => {
  api.get.mockResolvedValue({ code: 0, data: app });
  api.getPermissions.mockResolvedValue({ code: 0, data: null });
  api.getStats.mockResolvedValue({ code: 0, data: null });
});

describe('AppDetailDialog while a start is in flight elsewhere', () => {
  it('shows the published progress and keeps its start button disabled', () => {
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
});
