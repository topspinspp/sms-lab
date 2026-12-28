import { downloadAuthenticated } from '../api/client.ts';
import { useToast } from './Toast.tsx';

export function useDownload() {
  const { pushToast } = useToast();
  return async (url: string, filename: string) => {
    try {
      await downloadAuthenticated(url, filename);
      pushToast('success', '已开始下载 ' + filename);
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '导出失败，请重试');
    }
  };
}
