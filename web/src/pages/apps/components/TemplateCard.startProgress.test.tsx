import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppTemplate } from '@/services/types';
import TemplateCard from './TemplateCard';

const api = vi.hoisted(() => ({
  getStartProgress: vi.fn(),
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

const clients: QueryClient[] = [];

function renderCard(
  pendingActions: Set<string>,
  cached?: ReturnType<typeof progress>
) {
  const queryClient = new QueryClient();
  clients.push(queryClient);
  if (cached) {
    queryClient.setQueryData(['app-start-progress', 'demo'], cached);
  }
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  render(
    <TemplateCard
      app={app}
      pendingActions={pendingActions}
      onCardClick={() => {}}
      onStart={() => {}}
      onStop={() => {}}
      onRestart={() => {}}
      onUninstall={() => {}}
      onOpenLogs={() => {}}
      onOpenTerminal={() => {}}
    />,
    { wrapper }
  );
}

beforeEach(() => {
  api.getStartProgress.mockReset();
});

afterEach(() => {
  clients.splice(0).forEach(client => client.clear());
});

describe('TemplateCard start progress', () => {
  it('shows the progress published by the start mutation without polling the task', () => {
    renderCard(new Set(['start-demo']), progress('restoring_image', 20));

    expect(
      screen.getByText('Restoring application image...')
    ).toBeInTheDocument();
    expect(api.getStartProgress).not.toHaveBeenCalled();
  });

  it('polls the task while a restart is in progress', async () => {
    api.getStartProgress.mockResolvedValue({
      data: progress('starting_container', 92),
    });
    renderCard(new Set(['restart-demo']));

    expect(
      await screen.findByText('Starting application container...')
    ).toBeInTheDocument();
    expect(api.getStartProgress).toHaveBeenCalledTimes(1);
  });
});
