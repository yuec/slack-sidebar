import { Info, Zap } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import type { AuthNotice, SafeConfig, SidecarHealth } from '@/types';

interface QuickStripProps {
  config: SafeConfig | null;
  sidecar: SidecarHealth | null;
  authNotice: AuthNotice | null;
  onToggleWakeup: () => void;
  onOpenSettings: () => void;
  onOpenCapabilities: () => void;
}

export function QuickStrip({
  config,
  sidecar,
  authNotice,
  onToggleWakeup,
  onOpenSettings,
  onOpenCapabilities,
}: QuickStripProps) {
  const wakeOn = Boolean(config?.wakeup?.enabled);
  const modeLabelMap: Record<string, string> = {
    'active-pane': '本对话',
    'send-message': '指定对话',
    'new-conversation': '新对话',
  };
  const modeShort = modeLabelMap[config?.wakeup?.mode || 'active-pane'] || '本对话';
  const scopeTag = [modeShort];
  if (config?.wakeup?.triggerOnSelfMention !== false) scopeTag.push('@我');
  if (config?.wakeup?.triggerOnDirectMessage !== false) scopeTag.push('私信');
  if (config?.wakeup?.triggerOnAllMessages) scopeTag.push('全消息');

  const kwCount = Array.isArray(config?.wakeup?.triggerKeywords)
    ? config.wakeup.triggerKeywords.length
    : 0;
  const kwText = kwCount ? ` / 关键词 ${kwCount}` : '';
  const watchedText =
    config?.wakeup?.mode !== 'active-pane' && config?.wakeup?.watchedChannelsOnly
      ? ' / 仅星标频道'
      : '';

  let transportText = `纯用户同步 ${config?.pollIntervalSec || 3}s`;
  if (config?.demoMode) transportText = 'Demo 演示';
  else if (authNotice) transportText = '登录已过期';

  let badgeVariant: 'warning' | 'destructive' | 'success' | 'secondary' = 'secondary';
  let badgeText = 'Sidecar: 检测中';
  if (config?.demoMode) {
    badgeVariant = 'warning';
    badgeText = sidecar?.running ? 'Demo / Sidecar 在线' : 'Demo 模式';
  } else if (authNotice) {
    badgeVariant = 'destructive';
    badgeText = '登录已过期';
  } else if (sidecar?.running) {
    badgeVariant = 'success';
    badgeText = sidecar.userPollerActive
      ? `在线 (${config?.pollIntervalSec || 3}s 同步)`
      : '在线 (待机)';
  } else if (sidecar) {
    badgeVariant = 'destructive';
    badgeText = sidecar.status === 'not_started' ? 'Sidecar 未开启' : `Sidecar: ${sidecar.status || '离线'}`;
  }

  return (
    <div
      id="quick-strip"
      className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-border bg-secondary/50 px-2.5 py-1.5"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <button
          id="btn-quick-wakeup"
          type="button"
          onClick={onToggleWakeup}
          title="点击快速切换消息事件唤醒开关"
          className={cn(
            'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer',
            wakeOn
              ? 'border-primary/30 bg-primary/12 text-primary hover:bg-primary/18'
              : 'border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground'
          )}
        >
          <Zap className="h-3 w-3 shrink-0" />
          <span>{wakeOn ? `唤醒: 开 (${scopeTag.join(' / ')})` : '唤醒: 关'}</span>
        </button>

        <button
          id="btn-quick-policy"
          type="button"
          onClick={onOpenSettings}
          title="点击修改唤醒、触发条件与同步设置"
          className="inline-flex items-center rounded-full border border-border bg-background px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground cursor-pointer"
        >
          {`${transportText}${kwText}${watchedText}`}
        </button>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <Badge id="sidecar-badge" variant={badgeVariant}>
          {badgeText}
        </Badge>
        <Button
          id="btn-quick-caps"
          variant="ghost"
          size="xs"
          onClick={onOpenCapabilities}
          title="查看所有暴露的能力与配置项"
          className="text-muted-foreground"
        >
          <Info className="h-3 w-3" />
          <span>能力总览</span>
        </Button>
      </div>
    </div>
  );
}
