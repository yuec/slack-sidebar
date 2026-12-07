import { AlertTriangle, FlaskConical, LogIn } from 'lucide-react';
import { Button } from '@/components/ui/button';

interface BannersProps {
  serverPluginVersion: string | null;
  clientUiVersion: string;
  demoMode: boolean;
  onOneClickLogin: () => void;
  onSimulateMessage: () => void;
  onSimulateWakeup: () => void;
}

export function Banners({
  serverPluginVersion,
  clientUiVersion,
  demoMode,
  onOneClickLogin,
  onSimulateMessage,
  onSimulateWakeup,
}: BannersProps) {
  const versionMismatch = Boolean(serverPluginVersion) && serverPluginVersion !== clientUiVersion;

  return (
    <>
      {versionMismatch ? (
        <div
          id="version-banner"
          className="flex shrink-0 items-start gap-2 border-b border-amber-500/30 bg-amber-500/12 px-3 py-2 text-xs text-foreground"
        >
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--status-warn)]" />
          <span id="version-banner-text">
            {`插件已升级至 v${serverPluginVersion}（当前标签页为 v${clientUiVersion} 缓存），请点右侧 Slack 标签上的 × 关闭，再点 + → Slack 重新打开以启用最新界面与功能。`}
          </span>
        </div>
      ) : null}

      {demoMode ? (
        <div
          id="demo-banner"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-amber-500/25 bg-amber-500/10 px-3 py-2"
        >
          <div className="flex items-center gap-1.5 text-xs text-foreground">
            <FlaskConical className="h-3.5 w-3.5 shrink-0 text-[var(--status-warn)]" />
            <span>
              当前为 <strong>Demo 演示模式</strong>（可模拟来信与唤醒，或一键登录 Slack）
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button id="btn-demo-login" size="xs" onClick={onOneClickLogin}>
              <LogIn className="h-3 w-3" />
              <span>一键登录 Slack</span>
            </Button>
            <Button id="btn-sim-msg" variant="outline" size="xs" onClick={onSimulateMessage}>
              模拟来信
            </Button>
            <Button id="btn-sim-wake" variant="outline" size="xs" onClick={onSimulateWakeup}>
              模拟 @我 唤醒
            </Button>
          </div>
        </div>
      ) : null}
    </>
  );
}
