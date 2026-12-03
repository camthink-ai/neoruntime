import request from '@/services/request';
import type { WizardConfig } from '@/services/types';

// Apps API
export const appsApi = {
  // 获取应用列表（静默请求）
  list: () => request.get('/api/v1/apps', { silent: true } as any),

  // 获取应用详情
  get: (appId: string, options?: { silent?: boolean }) => request.get(`/api/v1/apps/${appId}`, options),

  // 获取应用统计（静默请求，失败不显示错误提示）
  getStats: (appId: string) => request.get(`/api/v1/apps/${appId}/stats`, { silent: true } as any),

  // 获取应用权限
  getPermissions: (appId: string) => request.get(`/api/v1/apps/${appId}/permissions`, { silent: true } as any),

  // 获取应用日志
  getLogs: (appId: string, params?: { max_lines?: number; follow?: boolean }) => request.get(`/api/v1/apps/${appId}/logs`, { params }),

  // 启动应用
  start: (appId: string) => request.post(`/api/v1/apps/${appId}/start`),

  // 启动阶段复用 app-manager 的任务进度接口；任务 ID 在后端按应用固定。
  getStartProgress: (appId: string) => request.get(
      `/api/v1/apps/install-progress/${encodeURIComponent(`start-${appId}`)}`,
      { silent: true } as any
    ),

  // 停止应用
  stop: (appId: string, timeout?: number) => request.post(`/api/v1/apps/${appId}/stop`, null, { params: { timeout } }),

  // 重启应用
  restart: (appId: string) => request.post(`/api/v1/apps/${appId}/restart`),

  // 卸载应用
  uninstall: (appId: string, keepLogs?: boolean) => request.delete(`/api/v1/apps/${appId}`, {
      params: { keep_logs: keepLogs },
    }),

  // 安装应用
  install: (data: { manifest_path: string; image_path?: string }) => request.post('/api/v1/apps', data),

  // 向导式安装应用（传递配置对象，后端生成 manifest）
  wizardInstall: (config: WizardConfig) => request.post('/api/v1/apps/wizard', config),

  // 获取异步安装进度
  getInstallProgress: (taskId: string) => request.get(`/api/v1/apps/install-progress/${taskId}`),

  // 上传镜像文件（signal：向导取消时中止请求，防止残留上传继续回调）
  uploadImage: (
    file: File,
    onProgress?: (progress: number) => void,
    signal?: AbortSignal
  ) => {
    const formData = new FormData();
    formData.append('file', file); // 字段名必须是 'file'

    return request.post('/api/v1/apps/upload-image', formData, {
      headers: {
        'Content-Type': 'multipart/form-data',
      },
      signal,
      onUploadProgress: progressEvent => {
        if (onProgress && progressEvent.total) {
          const percentCompleted = Math.round(
            (progressEvent.loaded * 100) / progressEvent.total
          );
          onProgress(percentCompleted);
        }
      },
    });
  },

  // 上传 app.yaml 清单文件
  uploadManifest: (file: File, baseManifestPath?: string) => {
    const formData = new FormData();
    formData.append('file', file);
    if (baseManifestPath) {
      formData.append('base_manifest_path', baseManifestPath);
    }
    return request.post('/api/v1/apps/upload-manifest', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    });
  },

  // 上传 .neoapp 单文件应用包（tar.gz：app.yaml + image.tar），服务端解包，
  // 响应同时携带 manifest 与 image 两半（path/image_path 等）
  // （signal：向导取消时中止请求，防止残留上传继续回调）
  uploadPackage: (
    file: File,
    onProgress?: (progress: number) => void,
    signal?: AbortSignal
  ) => {
    const formData = new FormData();
    formData.append('file', file); // 字段名必须是 'file'

    return request.post('/api/v1/apps/upload-package', formData, {
      headers: {
        'Content-Type': 'multipart/form-data',
      },
      signal,
      onUploadProgress: progressEvent => {
        if (onProgress && progressEvent.total) {
          const percentCompleted = Math.round(
            (progressEvent.loaded * 100) / progressEvent.total
          );
          onProgress(percentCompleted);
        }
      },
    });
  },

  // 从已上传的清单+镜像安装应用（异步，返回 task_id）
  installPackage: (data: {
    manifest_path: string;
    image_path?: string;
    force?: boolean;
  }) => request.post('/api/v1/apps/install-package', data),

  // 放弃尚未交给安装任务的 request-private staging
  abandonStaging: (paths: string[]) => request.post('/api/v1/apps/staging/abandon', { paths }),

  // 字段级修改已上传的清单（保注释/未知字段，白名单路径 → JSON 值）
  patchManifest: (data: {
    manifest_path: string;
    fields: Record<string, unknown>;
  }) => request.patch('/api/v1/apps/manifest', data),
};
