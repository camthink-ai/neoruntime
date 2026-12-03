import {
  useQuery,
  useMutation,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';
import { appsApi } from '@/services/api';
import i18n from '@/i18n/config';
import type { WizardConfig, AppPermissions } from '@/services/types';
import { runAppStart } from '@/pages/apps/lib/appStartOperation';

export interface InstallProgress {
  task_id: string;
  phase: string;
  percent: number;
  message: string;
  app_id: string;
  error: string;
}

const initialStartProgress = (appId: string): InstallProgress => ({
  task_id: `start-${appId}`,
  phase: 'checking_image',
  percent: 0,
  message: 'Checking application images...',
  app_id: appId,
  error: '',
});

export interface AppManifest {
  manifest_path?: string;
  image_path?: string;
  image?: string;
}

export const useApps = (options?: { refetchInterval?: number | false }) => useQuery({
    queryKey: ['apps'],
    queryFn: async () => {
      const response = await appsApi.list();
      return response.data;
    },
    refetchInterval: options?.refetchInterval ?? false,
  });

export const useAppInfo = (appId: string | null) => useQuery({
    queryKey: ['apps', appId],
    queryFn: async () => {
      if (!appId) throw new Error('App ID is required');
      const response = await appsApi.get(appId);
      return response.data;
    },
    enabled: !!appId,
  });

export const useAppPermissions = (appId: string | null | undefined) => useQuery<AppPermissions | null>({
    queryKey: ['apps', appId, 'permissions'],
    queryFn: async () => {
      if (!appId) return null;
      try {
        const response = await appsApi.getPermissions(appId);
        return response.data as AppPermissions;
      } catch {
        return null;
      }
    },
    enabled: !!appId,
    staleTime: 60000,
  });

export const useAppStats = (appId: string | null | undefined) => useQuery({
    queryKey: ['apps', appId, 'stats'],
    queryFn: async () => {
      if (!appId) return null;
      try {
        const response = await appsApi.getStats(appId);
        return response.data;
      } catch {
        // App may have been deleted, return null silently
        return null;
      }
    },
    enabled: !!appId,
    refetchInterval: 5000,
    retry: false,
  });

export const useAppLogs = (appId: string, lines: number = 100) => useQuery({
    queryKey: ['apps', appId, 'logs', lines],
    queryFn: async () => {
      const response = await appsApi.getLogs(appId, { max_lines: lines });
      return response.data;
    },
    enabled: !!appId,
  });

export const useInstallApp = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (appId: string) => {
      // 从应用详情获取 manifest_path 和 image_path
      const detailResponse = await appsApi.get(appId);
      const appDetail = detailResponse?.data;

      if (!appDetail) {
        throw new Error(i18n.t('sys.apps.detail.fetch_failed', '无法获取应用详情'));
      }

      // 检查必需的字段
      if (!appDetail.manifest_path) {
        throw new Error(i18n.t('sys.apps.detail.missing_manifest', '应用缺少 manifest_path 信息'));
      }

      const response = await appsApi.install({
        manifest_path: appDetail.manifest_path,
        image_path: appDetail.image_path || '',
      });
      return response.data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['apps'] });
      queryClient.invalidateQueries({ queryKey: ['store'] });
      queryClient.invalidateQueries({ queryKey: ['containers'] });
    },
  });
};

export const useWizardInstall = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (config: WizardConfig) => {
      const response = await appsApi.wizardInstall(config);
      return response.data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['apps'] });
      queryClient.invalidateQueries({ queryKey: ['store'] });
      queryClient.invalidateQueries({ queryKey: ['containers'] });
    },
  });
};

export const useUninstallApp = () => {
  const queryClient = useQueryClient();

  return useMutation({
    onMutate: async appId => {
      // Cancel any ongoing queries for this app
      await queryClient.cancelQueries({ queryKey: ['apps', appId] });
      // Remove the app from all related caches immediately
      queryClient.removeQueries({ queryKey: ['apps', appId] });
    },
    mutationFn: async (appId: string) => {
      const response = await appsApi.uninstall(appId);
      return response.data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['apps'] });
      queryClient.invalidateQueries({ queryKey: ['store', 'apps'] });
      queryClient.invalidateQueries({ queryKey: ['containers'] });
    },
  });
};

/** The list endpoint returns a bare array, or `{ apps: [...] }` on older builds. */
function findAppState(data: unknown, appId: string): string | undefined {
  const wrapped = data as { apps?: unknown } | null;
  const list = Array.isArray(data)
    ? data
    : Array.isArray(wrapped?.apps)
      ? wrapped.apps
      : [];
  const entry = list.find(
    item => (item as { id?: string } | null)?.id === appId
  ) as { state?: string } | undefined;
  return entry?.state;
}

/**
 * Sends the start and follows its task until the application is running or
 * the start has failed. Each running phase is published to the progress
 * cache for the cards and the detail dialog to show.
 */
function followAppStart(
  appId: string,
  queryClient: QueryClient
): Promise<InstallProgress> {
  return runAppStart({
    send: () => appsApi.start(appId),
    fetchProgress: async () => {
      try {
        const response = await appsApi.getStartProgress(appId);
        return (response?.data as InstallProgress | undefined) ?? null;
      } catch (error) {
        const response = error as {
          status?: number;
          data?: { code?: number };
        } | null;
        // Only a confirmed missing task means there is no progress yet.
        // Transport and service failures must remain retryable reads.
        if (response?.status === 404 || response?.data?.code === 4000) {
          return null;
        }
        throw error;
      }
    },
    fetchState: async () => {
      const response = await appsApi.list().catch(() => null);
      return findAppState(response?.data, appId);
    },
    onProgress: progress => {
      queryClient.setQueryData(['app-start-progress', appId], progress);
    },
  });
}

export const useStartApp = () => {
  const queryClient = useQueryClient();

  return useMutation({
    onMutate: (appId: string) => {
      queryClient.setQueryData(
        ['app-start-progress', appId],
        initialStartProgress(appId)
      );
    },
    // The request only accepts the start. The mutation settles once the
    // application is really running, or the start has failed, so callers
    // report the outcome and refresh their lists at the right moment.
    mutationFn: (appId: string) => followAppStart(appId, queryClient),
    onSettled: (_data, _error, appId) => {
      queryClient.invalidateQueries({ queryKey: ['apps', appId] });
      queryClient.invalidateQueries({ queryKey: ['apps'] });
      queryClient.invalidateQueries({ queryKey: ['store', 'apps'] });
      queryClient.invalidateQueries({ queryKey: ['containers'] });
      // The dashboard reads its application list from the platform stats.
      queryClient.invalidateQueries({ queryKey: ['dashboard', 'platformStats'] });
    },
  });
};

/**
 * Reads the start task. Start operations publish their phases through
 * `useStartApp`, which already tells this start's task from the result of
 * an earlier one; read those from the cache with `enabled` false. Polling
 * serves the synchronous restart, whose request only returns at the end.
 */
export const useAppStartProgress = (
  appId: string | null | undefined,
  enabled: boolean
) => useQuery<InstallProgress>({
    queryKey: ['app-start-progress', appId],
    queryFn: async () => {
      if (!appId) throw new Error('App ID is required');
      const response = await appsApi.getStartProgress(appId);
      return response.data as InstallProgress;
    },
    enabled: enabled && !!appId,
    // The task ID is stable per app. Keep polling for the lifetime of the
    // current mutation so a cached "complete" from an earlier start/restart
    // cannot hide the new operation's initial phases.
    refetchInterval: enabled ? 750 : false,
    retry: false,
  });

export const useStopApp = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (appId: string) => {
      const response = await appsApi.stop(appId);
      return response.data;
    },
    onSuccess: (_, appId) => {
      queryClient.invalidateQueries({ queryKey: ['apps', appId] });
      queryClient.invalidateQueries({ queryKey: ['apps'] });
      queryClient.invalidateQueries({ queryKey: ['store', 'apps'] });
      queryClient.invalidateQueries({ queryKey: ['containers'] });
    },
  });
};

export const useRestartApp = () => {
  const queryClient = useQueryClient();

  return useMutation({
    onMutate: appId => {
      queryClient.setQueryData(
        ['app-start-progress', appId],
        initialStartProgress(appId)
      );
    },
    mutationFn: async (appId: string) => {
      const response = await appsApi.restart(appId);
      return response.data;
    },
    onSuccess: (_, appId) => {
      queryClient.invalidateQueries({ queryKey: ['apps', appId] });
      queryClient.invalidateQueries({ queryKey: ['apps'] });
      queryClient.invalidateQueries({ queryKey: ['store', 'apps'] });
      queryClient.invalidateQueries({ queryKey: ['containers'] });
    },
  });
};

export const useInstallProgress = (taskId: string | null) => useQuery<InstallProgress>({
    queryKey: ['install-progress', taskId],
    queryFn: async () => {
      if (!taskId) throw new Error('Task ID is required');
      const response = await appsApi.getInstallProgress(taskId);
      return response.data as InstallProgress;
    },
    enabled: !!taskId,
    refetchInterval: query => {
      const { data } = query.state;
      if (data?.phase === 'complete' || data?.phase === 'error') return false;
      return 1500;
    },
  });
