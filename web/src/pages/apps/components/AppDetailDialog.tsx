import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import {
  Download,
  Play,
  Square,
  RotateCw,
  Trash2,
  ExternalLink,
  Loader2,
  Video,
  Brain,
  Radio,
  Lightbulb,
  Wifi,
} from 'lucide-react';
import { toast } from 'sonner';
import type { AppTemplate, AppPermissions } from '@/services/types';
import {
  useInstallApp,
  useStartApp,
  useAppStartProgress,
  useStopApp,
  useRestartApp,
  useAppStats,
  useAppPermissions,
} from '@/hooks';
import { getAppWebUrl } from '../lib/appWebUrl';
import { apiErrorText } from '../lib/apiErrorText';
import { uniqueVideoStreamIds, videoStreamLabelKey } from '../lib/permissionLabels';
import { translateStartProgress } from '../lib/startProgressMessage';

function PermissionsPanel({ permissions }: { permissions: AppPermissions }) {
  const { t } = useTranslation();
  const hasVideo = permissions.video && permissions.video.length > 0;
  const hasModels =    permissions.inference?.models && permissions.inference.models.length > 0;
  const hasEvents =    permissions.events
    && ((permissions.events.publish?.length ?? 0) > 0
      || (permissions.events.subscribe?.length ?? 0) > 0);
  const hasDevice =    permissions.device
    && (permissions.device.light
      || permissions.device.ir_cut
      || permissions.device.ptz
      || permissions.device.lens);
  const hasNetwork = permissions.network && permissions.network.mode;

  if (!hasVideo && !hasModels && !hasEvents && !hasDevice && !hasNetwork) return null;

  const formatVideoStreamLabel = (stream: string) => {
    const key = videoStreamLabelKey(stream);
    return key ? t(key) : stream;
  };

  const videoLabels = uniqueVideoStreamIds(permissions.video ?? []).map(
    formatVideoStreamLabel
  );

  const deviceLabels: string[] = [];
  if (permissions.device?.light) deviceLabels.push(t('sys.apps.perm.light', 'Light'));
  if (permissions.device?.ir_cut) deviceLabels.push(t('sys.apps.import.ir_cut', 'IR-Cut'));
  if (permissions.device?.ptz) deviceLabels.push(t('sys.apps.import.ptz_control', 'PTZ'));
  if (permissions.device?.lens) deviceLabels.push(t('sys.apps.perm.lens', 'Lens'));

  return (
    <div className="space-y-3 mb-6">
      <h3 className="text-sm font-semibold text-muted-foreground uppercase">
        {t('sys.apps.detail.permissions', 'Permissions & Resources')}
      </h3>
      <div className="grid grid-cols-1 gap-2.5">
        {hasVideo && (
          <div className="flex items-start gap-3 p-3 rounded-lg bg-muted/40">
            <Video className="w-4 h-4 mt-0.5 text-blue-500 shrink-0" />
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">
                {t('sys.apps.perm.video', 'Video Streams')}
              </p>
              <p className="text-xs text-muted-foreground mt-0.5 break-all">
                {videoLabels.join(', ')}
              </p>
            </div>
          </div>
        )}
        {hasModels && (
          <div className="flex items-start gap-3 p-3 rounded-lg bg-muted/40">
            <Brain className="w-4 h-4 mt-0.5 text-purple-500 shrink-0" />
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">
                {t('sys.apps.perm.models', 'AI Models')}
              </p>
              <p className="text-xs text-muted-foreground mt-0.5 break-all">
                {permissions.inference!.models!.join(', ')}
                {permissions.inference!.max_qps
                  ? ` (QPS: ${permissions.inference!.max_qps})`
                  : ''}
              </p>
            </div>
          </div>
        )}
        {hasEvents && (
          <div className="flex items-start gap-3 p-3 rounded-lg bg-muted/40">
            <Radio className="w-4 h-4 mt-0.5 text-amber-500 shrink-0" />
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">
                {t('sys.apps.perm.events', 'Event Bus')}
              </p>
              <div className="text-xs text-muted-foreground mt-0.5">
                {(permissions.events!.publish?.length ?? 0) > 0 && (
                  <span className="block break-all">
                    {t('sys.apps.perm.pub', 'Publish')}:{' '}
                    {permissions.events!.publish!.join(', ')}
                  </span>
                )}
                {(permissions.events!.subscribe?.length ?? 0) > 0 && (
                  <span className="block break-all">
                    {t('sys.apps.perm.sub', 'Subscribe')}:{' '}
                    {permissions.events!.subscribe!.join(', ')}
                  </span>
                )}
              </div>
            </div>
          </div>
        )}
        {hasDevice && (
          <div className="flex items-start gap-3 p-3 rounded-lg bg-muted/40">
            <Lightbulb className="w-4 h-4 mt-0.5 text-orange-500 shrink-0" />
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">
                {t('sys.apps.perm.device', 'Device Control')}
              </p>
              <p className="text-xs text-muted-foreground mt-0.5">
                {deviceLabels.join(', ')}
              </p>
            </div>
          </div>
        )}
        {hasNetwork && (
          <div className="flex items-start gap-3 p-3 rounded-lg bg-muted/40">
            <Wifi className="w-4 h-4 mt-0.5 text-teal-500 shrink-0" />
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">
                {t('sys.apps.perm.network', 'Network')}
              </p>
              <p className="text-xs text-muted-foreground mt-0.5">
                {permissions.network!.mode}
                {permissions.network!.inbound
                && permissions.network!.inbound.length > 0
                  ? ` (ports: ${permissions.network!.inbound.join(', ')})`
                  : ''}
              </p>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

interface AppDetailDialogProps {
  app: AppTemplate | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRequestUninstall?: (app: AppTemplate) => void;
  isUninstalling?: boolean;
  /** Lifecycle actions shared with the parent application's cards. */
  onStart?: (app: AppTemplate) => void | Promise<void>;
  onRestart?: (app: AppTemplate) => void | Promise<void>;
  /** Pending actions for the currently selected application. */
  isStartPending?: boolean;
  isRestartPending?: boolean;
}

export default function AppDetailDialog({
  app,
  open,
  onOpenChange,
  onRequestUninstall,
  onStart,
  onRestart,
  isUninstalling = false,
  isStartPending = false,
  isRestartPending = false,
}: AppDetailDialogProps) {
  const { t, i18n } = useTranslation();
  const installMutation = useInstallApp();
  const startMutation = useStartApp();
  const stopMutation = useStopApp();
  const restartMutation = useRestartApp();
  const [localPendingActions, setLocalPendingActions] = useState<Set<string>>(new Set());

  const progressAppID = app?.id == null ? null : String(app.id);
  const startInFlight = isStartPending || localPendingActions.has(`start-${progressAppID}`);
  const restartInFlight = isRestartPending || localPendingActions.has(`restart-${progressAppID}`);
  const stopInFlight = stopMutation.isPending && stopMutation.variables === progressAppID;
  const isStarting = startInFlight || restartInFlight;
  // A start publishes its progress through useStartApp. Only the
  // synchronous restart needs the task polled here.
  const { data: startProgress } = useAppStartProgress(
    progressAppID,
    restartInFlight
  );

  const isZh = i18n.language === 'zh' || i18n.language === 'zh-CN';
  const isInstalled = app?.state !== undefined;
  const isRunning = app?.state === 'running';

  const { data: statsData } = useAppStats(
    isRunning && app?.id ? String(app.id) : null
  );
  const { data: permissionsData } = useAppPermissions(
    isInstalled && app?.id ? String(app.id) : null
  );
  const permissions: AppPermissions | null | undefined =    permissionsData || app?.permissions;

  if (!app) return null;

  // Mutations fail silently otherwise — the global interceptor stays quiet
  // on HTTP 500, so every action toasts its own outcome with the backend
  // detail (mirrors the handlers on the apps page).
  const notifyError = (message: string, error: unknown) => {
    const detail = apiErrorText(error);
    toast.error(message, detail ? { description: detail } : undefined);
  };

  const handleInstall = () => {
    installMutation.mutate(String(app.id), {
      onSuccess: () => toast.success(t('sys.apps.message.install_success', '应用安装成功')),
      onError: error => notifyError(t('sys.apps.message.install_failed', '应用安装失败'), error),
    });
  };

  const handleStart = async () => {
    if (onStart) {
      await onStart(app);
      return;
    }
    const appId = String(app.id);
    setLocalPendingActions(prev => new Set(prev).add(`start-${appId}`));
    try {
      await startMutation.mutateAsync(appId);
      toast.success(t('sys.apps.message.start_success', '应用启动成功'));
    } catch (error) {
      notifyError(t('sys.apps.message.start_failed', '应用启动失败'), error);
    } finally {
      setLocalPendingActions(prev => {
        const next = new Set(prev);
        next.delete(`start-${appId}`);
        return next;
      });
    }
  };

  const handleStop = () => {
    stopMutation.mutate(String(app.id), {
      onSuccess: () => toast.success(t('sys.apps.message.stop_success', '应用停止成功')),
      onError: error => notifyError(t('sys.apps.message.stop_failed', '应用停止失败'), error),
    });
  };

  const handleRestart = async () => {
    if (onRestart) {
      await onRestart(app);
      return;
    }
    const appId = String(app.id);
    setLocalPendingActions(prev => new Set(prev).add(`restart-${appId}`));
    try {
      await restartMutation.mutateAsync(appId);
      toast.success(t('sys.apps.message.restart_success', '应用重启成功'));
    } catch (error) {
      notifyError(t('sys.apps.message.restart_failed', '应用重启失败'), error);
    } finally {
      setLocalPendingActions(prev => {
        const next = new Set(prev);
        next.delete(`restart-${appId}`);
        return next;
      });
    }
  };

  const handleUninstall = () => {
    onRequestUninstall?.(app);
  };

  const displayName = isZh ? app.name_zh || app.name : app.name;
  const displayDesc = isZh
    ? app.short_desc_zh || app.short_desc
    : app.short_desc;

  // Format timestamp
  const formatTime = (timestamp: number | undefined) => {
    if (!timestamp) return '-';
    return new Date(timestamp * 1000).toLocaleString(isZh ? 'zh-CN' : 'en-US');
  };

  // Resource usage
  const cpuPercent = statsData?.cpu_usage_percent ?? 0;
  const memoryMB = statsData?.memory_usage_bytes
    ? Math.round((statsData.memory_usage_bytes / 1024 / 1024) * 10) / 10
    : 0;
  const uptimeSeconds = statsData?.uptime_seconds || 0;
  const uptimeHours = Math.floor(uptimeSeconds / 3600);
  const uptimeMins = Math.floor((uptimeSeconds % 3600) / 60);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[90vh] flex flex-col overflow-hidden p-0">
        <DialogHeader className="px-6 pt-6 pb-4 shrink-0">
          <DialogTitle className="sr-only">{displayName}</DialogTitle>
        </DialogHeader>
        <div className="flex-1 min-h-0 overflow-y-auto px-6 pb-4">
          {/* Header */}
          <div className="flex items-start justify-between mb-6">
            <div className="flex gap-4">
              <div className="w-16 h-16 rounded-xl flex items-center justify-center bg-primary/10 text-primary shrink-0">
                <span className="text-2xl font-bold">
                  {displayName.charAt(0)}
                </span>
              </div>

              <div className="flex-1">
                {displayDesc && (
                  <p className="text-muted-foreground text-sm">{displayDesc}</p>
                )}
              </div>
            </div>
          </div>

          {/* Stats for running apps */}
          {isRunning && (
            <div className="grid grid-cols-3 gap-4 mb-6 p-4 bg-muted/50 rounded-lg">
              <div>
                <p className="text-xs text-muted-foreground mb-1">
                  {t('sys.apps.stats.cpu', 'CPU')}
                </p>
                <p className="text-lg font-semibold text-foreground">
                  {cpuPercent.toFixed(2)}%
                </p>
              </div>
              <div>
                <p className="text-xs text-muted-foreground mb-1">
                  {t('sys.apps.stats.memory', 'Memory')}
                </p>
                <p className="text-lg font-semibold text-foreground">
                  {memoryMB} MB
                </p>
              </div>
              <div>
                <p className="text-xs text-muted-foreground mb-1">
                  {t('sys.apps.stats.uptime', 'Uptime')}
                </p>
                <p className="text-lg font-semibold text-foreground">
                  {uptimeHours}h {uptimeMins}m
                </p>
              </div>
            </div>
          )}

          {/* App Info */}
          <div className="space-y-4 mb-6">
            <h3 className="text-sm font-semibold text-muted-foreground uppercase">
              {t('sys.apps.detail.info', 'App Info')}
            </h3>
            <div className="grid grid-cols-2 gap-4 text-sm">
              <div>
                <span className="text-muted-foreground">
                  {t('sys.apps.detail.id', 'ID')}:
                </span>
                <span className="ml-2 text-foreground font-mono">{app.id}</span>
              </div>
              <div>
                <span className="text-muted-foreground">
                  {t('sys.apps.detail.version', 'Version')}:
                </span>
                <span className="ml-2 text-foreground">
                  {app.version || '-'}
                </span>
              </div>
              {isInstalled && (app.installed_at ?? 0) > 0 && (
                <div>
                  <span className="text-muted-foreground">
                    {t('sys.apps.detail.installed_at', 'Installed At')}:
                  </span>
                  <span className="ml-2 text-foreground">
                    {formatTime(app.installed_at)}
                  </span>
                </div>
              )}
              {isInstalled && (app.started_at ?? 0) > 0 && (
                <div>
                  <span className="text-muted-foreground">
                    {t('sys.apps.detail.started_at', 'Started At')}:
                  </span>
                  <span className="ml-2 text-foreground">
                    {formatTime(app.started_at)}
                  </span>
                </div>
              )}
            </div>
          </div>

          {/* Permissions */}
          {isInstalled && permissions && (
            <PermissionsPanel permissions={permissions} />
          )}
        </div>

        {isStarting && (
          <div className="flex items-center gap-2 px-6 pb-3 text-sm text-primary">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>{translateStartProgress(startProgress, t)}</span>
          </div>
        )}

        {/* Actions — mirrors the models detail dialog footer: pinned outside
            the scroll area, right-aligned, Loader2 while an action is pending */}
        <div className="flex items-center justify-end gap-2 shrink-0 px-6 pb-6">
          {!isInstalled ? (
            <Button
              onClick={handleInstall}
              disabled={installMutation.isPending}
            >
              {installMutation.isPending ? (
                <Loader2 className="w-4 h-4 mr-2 animate-spin" />
              ) : (
                <Download className="w-4 h-4 mr-2" />
              )}
              {installMutation.isPending
                ? t('sys.apps.action.installing', 'Installing...')
                : t('sys.apps.action.install', 'Install')}
            </Button>
          ) : (
            <>
              <Button
                variant="outline"
                onClick={isRunning ? handleStop : handleStart}
                disabled={isStarting || stopInFlight}
              >
                {isStarting || stopInFlight ? (
                  <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                ) : isRunning ? (
                  <Square className="w-4 h-4 mr-2" />
                ) : (
                  <Play className="w-4 h-4 mr-2" />
                )}
                {isRunning
                  ? t('sys.apps.action.stop', '停止')
                  : t('sys.apps.action.start', '启动')}
              </Button>
              {isRunning && (
                <Button
                  variant="outline"
                  onClick={handleRestart}
                  disabled={isStarting || stopInFlight}
                >
                  {restartInFlight ? (
                    <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                  ) : (
                    <RotateCw className="w-4 h-4 mr-2" />
                  )}
                  {t('sys.apps.action.restart', '重启')}
                </Button>
              )}
              {isRunning && getAppWebUrl(app) && (
                <Button
                  variant="outline"
                  onClick={() => window.open(getAppWebUrl(app)!, '_blank')}
                >
                  <ExternalLink className="w-4 h-4 mr-2" />
                  {t('sys.apps.action.visit', '访问应用')}
                </Button>
              )}
              <Button
                variant="outline"
                onClick={handleUninstall}
                disabled={isUninstalling}
              >
                {isUninstalling ? (
                  <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                ) : (
                  <Trash2 className="w-4 h-4 mr-2" />
                )}
                {t('sys.apps.action.uninstall', '卸载')}
              </Button>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
