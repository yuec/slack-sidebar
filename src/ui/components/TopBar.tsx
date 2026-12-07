import { Paperclip, PanelLeft, RefreshCw, Search, Settings, Sparkles, Star } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn, displayChannelTitle } from '@/lib/utils';
import type { AuthNotice, HostCapabilities, SafeConfig, SidecarHealth, SlackChannel } from '@/types';

interface TopBarProps {
  activeChannel: SlackChannel | null;
  sidecar: SidecarHealth | null;
  config: SafeConfig | null;
  authNotice: AuthNotice | null;
  capabilities: HostCapabilities;
  refreshing: boolean;
  searchOpen: boolean;
  onToggleDrawer: () => void;
  onToggleWatch: () => void;
  onRefresh: () => void;
  onToggleSearch: () => void;
  onAttachChannel: () => void;
  onAskAgent: () => void;
  onOpenSettings: () => void;
}

export function TopBar({
  activeChannel,
  sidecar,
  config,
  authNotice,
  capabilities,
  refreshing,
  searchOpen,
  onToggleDrawer,
  onToggleWatch,
  onRefresh,
  onToggleSearch,
  onAttachChannel,
  onAskAgent,
  onOpenSettings,
}: TopBarProps) {
  const titleText = activeChannel ? displayChannelTitle(activeChannel) : '未选择频道';
  const prefixGlyph =
    activeChannel?.kind === 'im'
      ? '@'
      : activeChannel?.kind === 'mpim'
        ? '◈'
        : activeChannel?.kind === 'private_channel'
          ? '●'
          : '#';
  const fullTitle = activeChannel ? `${prefixGlyph} ${titleText}` : '未选择频道';
  const topicText = activeChannel?.topic ? String(activeChannel.topic).trim() : '';

  let dotColor = 'bg-red-500';
  if (config?.demoMode) dotColor = 'bg-amber-500';
  else if (authNotice) dotColor = 'bg-red-500';
  else if (sidecar?.running) dotColor = 'bg-emerald-500';

  return (
    <header className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border bg-background px-2.5">
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              id="btn-drawer"
              variant="ghost"
              size="icon-sm"
              className="min-[700px]:hidden"
              onClick={onToggleDrawer}
              aria-label="频道列表"
            >
              <PanelLeft className="h-4 w-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>频道列表</TooltipContent>
        </Tooltip>

        <span
          id="status-dot"
          title="Sidecar 状态"
          className={cn('h-2 w-2 shrink-0 rounded-full', dotColor)}
        />

        <button
          id="btn-channel-title"
          type="button"
          onClick={onToggleDrawer}
          title="切换频道或查看列表"
          className="flex min-w-0 items-center gap-1 rounded px-1 py-0.5 text-left hover:bg-accent cursor-pointer min-[700px]:cursor-default min-[700px]:hover:bg-transparent"
        >
          <span
            id="active-channel-title"
            className="truncate text-[13px] font-semibold tracking-tight text-foreground"
          >
            {fullTitle}
          </span>
        </button>

        {topicText ? (
          <span
            id="channel-topic"
            title={topicText}
            className="hidden truncate text-[11px] text-muted-foreground sm:inline max-w-[200px]"
          >
            {topicText}
          </span>
        ) : (
          <span id="channel-topic" className="hidden" />
        )}

        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              id="btn-watch"
              variant="ghost"
              size="icon-sm"
              onClick={onToggleWatch}
              disabled={!activeChannel}
              aria-label="关注频道"
              className={cn(activeChannel?.watched && 'text-amber-500')}
            >
              <Star className={cn('h-3.5 w-3.5', activeChannel?.watched && 'fill-amber-400')} />
            </Button>
          </TooltipTrigger>
          <TooltipContent>关注频道（置顶并允许后台仅监听星标频道）</TooltipContent>
        </Tooltip>
      </div>

      <div className="flex shrink-0 items-center gap-1">
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              id="btn-refresh"
              variant="ghost"
              size="icon-sm"
              onClick={onRefresh}
              aria-label="刷新"
            >
              <RefreshCw className={cn('h-3.5 w-3.5', refreshing && 'animate-spin')} />
            </Button>
          </TooltipTrigger>
          <TooltipContent>立即刷新当前频道</TooltipContent>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              id="btn-msg-search"
              variant={searchOpen ? 'secondary' : 'ghost'}
              size="icon-sm"
              onClick={onToggleSearch}
              aria-label="搜索消息"
              aria-pressed={searchOpen}
              className={cn(searchOpen && 'bg-primary/12 text-primary')}
            >
              <Search className="h-3.5 w-3.5" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>搜索消息 (Cmd/Ctrl+F)</TooltipContent>
        </Tooltip>

        {capabilities?.updateModelContext ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button id="btn-attach" variant="secondary" size="xs" onClick={onAttachChannel}>
                <Paperclip className="h-3 w-3" />
                <span>附带</span>
              </Button>
            </TooltipTrigger>
            <TooltipContent>将当前会话附带为下一条提问的上下文</TooltipContent>
          </Tooltip>
        ) : null}

        {capabilities?.message ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button id="btn-ask" variant="default" size="xs" onClick={onAskAgent}>
                <Sparkles className="h-3 w-3" />
                <span>问 Agent</span>
              </Button>
            </TooltipTrigger>
            <TooltipContent>让左侧 Agent 读取并总结当前会话</TooltipContent>
          </Tooltip>
        ) : null}

        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              id="btn-settings"
              variant="ghost"
              size="icon-sm"
              onClick={onOpenSettings}
              aria-label="设置"
            >
              <Settings className="h-3.5 w-3.5" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>账号、同步与唤醒规则设置</TooltipContent>
        </Tooltip>
      </div>
    </header>
  );
}
