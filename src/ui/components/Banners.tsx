import { AlertTriangle, ShieldAlert, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { APP_TITLE } from '../../client/panel-client';
import type { AuthNotice, InboxItem } from '@/types';

interface BannersProps {
  serverPluginVersion: string | null;
  clientUiVersion: string;
  authNotice: AuthNotice | null;
  blockedThreads: InboxItem[];
  onOpenSettings: () => void;
  onDismissBlocked: (ids: number[]) => void;
}

export function Banners({
  serverPluginVersion,
  clientUiVersion,
  authNotice,
  blockedThreads,
  onOpenSettings,
  onDismissBlocked,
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
            {`插件已升级至 v${serverPluginVersion}（当前标签页为 v${clientUiVersion} 缓存），请关闭右侧的 ${APP_TITLE} 标签页，再重新打开它，以启用最新界面与功能。`}
          </span>
        </div>
      ) : null}

      {authNotice?.message ? (
        <div
          id="auth-notice-banner"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">{authNotice.message}</span>
          </div>
          <Button variant="destructive" size="xs" onClick={onOpenSettings}>
            重新授权
          </Button>
        </div>
      ) : null}

      {blockedThreads.length > 0 ? (
        <div
          id="blocked-hop-banner"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-foreground"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-[var(--status-warn)]" />
            <span className="truncate">
              {`防互 @ 熔断已暂停 ${blockedThreads.length} 条自动化会话唤醒（人工在对应线程发消息后自动恢复）`}
            </span>
          </div>
          <Button
            variant="ghost"
            size="icon-xs"
            onClick={() => onDismissBlocked(blockedThreads.map((b) => b.id))}
            title="忽略提醒"
            aria-label="忽略熔断提醒"
          >
            <X className="h-3 w-3" />
          </Button>
        </div>
      ) : null}
    </>
  );
}
