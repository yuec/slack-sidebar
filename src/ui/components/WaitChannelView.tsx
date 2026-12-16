import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { AlertTriangle, ArrowLeftRight, AtSign, ChevronRight, Copy, Hash, Lock, RefreshCw, Settings, Users } from 'lucide-react';
import { BotScopeNotice, type BotScopeActions } from '@/components/BotScopeNotice';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { avatarColor, avatarInitials, cn } from '@/lib/utils';
import { wakesInBackground } from '../../client/panel-client';
import type {
  AuthNotice,
  HostAdapterInfo,
  PublicChannelOption,
  SafeIdentity,
  SidecarHealth,
  SlackChannel,
} from '@/types';

// Step 3 of setup: a newly bound identity picks a channel it is in, or a Bot
// joins a public one. An identity in no channel yet waits here too.
interface WaitChannelViewProps {
  identity: SafeIdentity;
  // The channels the identity is in; picking one opens it and ends step 3.
  channels: SlackChannel[];
  onOpenChannel: (channelId: string) => void;
  authNotice: AuthNotice | null;
  sidecar: SidecarHealth | null;
  hostAdapters: HostAdapterInfo[];
  refreshing: boolean;
  onListPublicChannels: () => Promise<{ channels: PublicChannelOption[]; error: string }>;
  onJoinPublicChannel: (
    channelId: string,
    channelName?: string
  ) => Promise<{ joined: boolean; missingScope?: boolean; inviteCommand?: string }>;
  onRefreshChannels: () => Promise<void>;
  onCopyInvite: (text: string) => void;
  onSwitchIdentity: () => Promise<void>;
  onOpenSettings: () => void;
  scopeActions: BotScopeActions;
}

function SectionTitle({ children }: { children: ReactNode }) {
  return <h3 className="text-[11px] font-medium text-muted-foreground">{children}</h3>;
}

function ListNote({ tone = 'muted', children }: { tone?: 'muted' | 'error'; children: ReactNode }) {
  return (
    <div
      className={cn(
        'rounded-lg border px-3 py-4 text-center text-[11px]',
        tone === 'error'
          ? 'border-destructive/30 bg-destructive/10 text-destructive'
          : 'border-dashed border-border text-muted-foreground'
      )}
    >
      {children}
    </div>
  );
}

export function WaitChannelView({
  identity,
  channels,
  onOpenChannel,
  authNotice,
  sidecar,
  hostAdapters,
  refreshing,
  onListPublicChannels,
  onJoinPublicChannel,
  onRefreshChannels,
  onCopyInvite,
  onSwitchIdentity,
  onOpenSettings,
  scopeActions,
}: WaitChannelViewProps) {
  const handleOrName = identity.handle || identity.name || identity.id;
  const inviteCmd = `/invite @${handleOrName}`;
  const isBot = identity.kind === 'bot';
  const bgReady = wakesInBackground(identity, hostAdapters);
  const teamName = identity.teamName || identity.teamId || 'Slack';

  const [publicChannels, setPublicChannels] = useState<PublicChannelOption[]>([]);
  const [publicLoading, setPublicLoading] = useState(false);
  const [publicError, setPublicError] = useState('');
  const [channelFilter, setChannelFilter] = useState('');
  const [joiningId, setJoiningId] = useState<string | null>(null);
  const [missingScopeInfo, setMissingScopeInfo] = useState<{
    channelName: string;
    inviteCommand: string;
  } | null>(null);

  const loadPublicChannels = useCallback(async () => {
    if (!isBot || !identity.hasAccessToken) {
      setPublicChannels([]);
      setPublicError('');
      return;
    }
    setPublicLoading(true);
    try {
      const res = await onListPublicChannels();
      setPublicChannels(res.channels || []);
      setPublicError(res.error || '');
    } finally {
      setPublicLoading(false);
    }
  }, [identity.hasAccessToken, identity.id, isBot, onListPublicChannels]);

  useEffect(() => {
    let active = true;
    setChannelFilter('');
    setMissingScopeInfo(null);
    if (!isBot || !identity.hasAccessToken) {
      setPublicChannels([]);
      setPublicError('');
      return () => {
        active = false;
      };
    }
    setPublicLoading(true);
    void onListPublicChannels()
      .then((res) => {
        if (!active) return;
        setPublicChannels(res.channels || []);
        setPublicError(res.error || '');
      })
      .finally(() => {
        if (active) setPublicLoading(false);
      });
    return () => {
      active = false;
    };
  }, [identity.hasAccessToken, identity.id, isBot, onListPublicChannels]);

  const unjoinedPublic = publicChannels.filter((ch) => !ch.isMember);
  const filterKey = channelFilter.trim().toLowerCase();
  const visiblePublic = unjoinedPublic.filter(
    (ch) => !filterKey || ch.name.toLowerCase().includes(filterKey)
  );

  async function handleJoin(ch: PublicChannelOption) {
    setJoiningId(ch.id);
    setMissingScopeInfo(null);
    try {
      const res = await onJoinPublicChannel(ch.id, ch.name);
      if (res.joined) onOpenChannel(ch.id);
      if (res.missingScope) {
        setMissingScopeInfo({
          channelName: ch.name,
          inviteCommand: res.inviteCommand || inviteCmd,
        });
      }
    } finally {
      setJoiningId(null);
    }
  }

  function handleRefresh() {
    setMissingScopeInfo(null);
    void Promise.all([onRefreshChannels(), isBot ? loadPublicChannels() : Promise.resolve()]);
  }

  const renderPublicList = () => {
    if (publicError) return <ListNote tone="error">{`读取公开频道失败：${publicError}`}</ListNote>;
    if (publicLoading && publicChannels.length === 0) return <ListNote>正在读取公开频道...</ListNote>;
    if (visiblePublic.length === 0) {
      return <ListNote>{filterKey ? '没有匹配的频道' : '没有可以加入的公开频道'}</ListNote>;
    }
    return (
      <div className="max-h-60 divide-y divide-border overflow-y-auto rounded-lg border border-border bg-card">
        {visiblePublic.map((ch) => (
          <div key={ch.id} className="flex items-center gap-2 px-3 py-2">
            <Hash className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
              {ch.name}
            </span>
            {(ch.numMembers || 0) > 0 ? (
              <span className="shrink-0 text-[11px] text-muted-foreground">{`${ch.numMembers} 人`}</span>
            ) : null}
            <Button
              size="xs"
              variant="outline"
              className="shrink-0"
              disabled={Boolean(joiningId)}
              onClick={() => void handleJoin(ch)}
            >
              {joiningId === ch.id ? '加入中...' : '加入'}
            </Button>
          </div>
        ))}
      </div>
    );
  };

  const renderJoinedList = () => (
    <section id="pick-joined-channels" className="space-y-2">
      <SectionTitle>{`已加入的频道（${channels.length}）`}</SectionTitle>
      <div className="max-h-60 divide-y divide-border overflow-y-auto rounded-lg border border-border bg-card">
        {channels.map((ch) => {
          const Icon =
            ch.kind === 'private_channel' ? Lock : ch.kind === 'im' ? AtSign : ch.kind === 'mpim' ? Users : Hash;
          const label = (ch.name || ch.id).replace(/^DM:\s*/i, '');
          return (
            <button
              key={ch.id}
              id={`btn-open-channel-${ch.id}`}
              type="button"
              onClick={() => onOpenChannel(ch.id)}
              className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-accent"
            >
              <Icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">{label}</span>
              {(ch.unread_count || 0) > 0 ? (
                <span className="shrink-0 rounded-full bg-primary/10 px-1.5 text-[11px] font-medium text-primary">
                  {ch.unread_count}
                </span>
              ) : null}
              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            </button>
          );
        })}
      </div>
    </section>
  );

  const hasJoined = channels.length > 0;

  return (
    <div id="wait-channel-view" className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
      <header className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border px-3">
        <div className="flex min-w-0 items-center gap-2">
          <Avatar className="h-6 w-6 shrink-0">
            <AvatarFallback
              className="text-[10px] text-white"
              style={{ backgroundColor: avatarColor(identity.userId || identity.id) }}
            >
              {avatarInitials(identity.name)}
            </AvatarFallback>
          </Avatar>
          <span className="truncate text-[13px] font-semibold">{`@${identity.name}`}</span>
          <span
            title={authNotice ? '授权已失效' : sidecar?.running ? '后台监听运行中' : '后台监听未运行'}
            className={cn(
              'h-2 w-2 shrink-0 rounded-full',
              authNotice ? 'bg-red-500' : sidecar?.running ? 'bg-emerald-500' : 'bg-amber-500'
            )}
          />
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <Button variant="ghost" size="xs" onClick={() => void onSwitchIdentity()}>
            <ArrowLeftRight className="h-3 w-3" />
            <span>切换身份</span>
          </Button>
          <Button variant="ghost" size="icon-sm" onClick={onOpenSettings} aria-label="设置">
            <Settings className="h-3.5 w-3.5" />
          </Button>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto max-w-md space-y-5 px-4 py-4">
          <div className="space-y-1">
            <p className="text-[11px] font-medium text-muted-foreground">第 3 步</p>
            <h2 className="text-sm font-semibold text-foreground">
              {hasJoined ? '选择频道' : isBot ? `把 @${identity.name} 加入频道` : '同步频道'}
            </h2>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {hasJoined ? (
                `@${identity.name} 已绑定。选一个频道进入${isBot ? '，或者再加入一个' : ''}。`
              ) : isBot ? (
                <>
                  {'加入后，在频道里 '}
                  <code className="msg-inline-code">{`@${handleOrName}`}</code>
                  {' 就会通知这个对话。'}
                </>
              ) : (
                `还没找到 @${identity.name} 加入的频道或私信。`
              )}
            </p>
            <p className="text-[11px] text-muted-foreground">
              {`${isBot ? 'Bot' : '真人账号'}，${teamName}，${bgReady ? '面板关闭时也能唤醒' : '面板打开时才能唤醒'}`}
            </p>
          </div>

          {authNotice?.message ? (
            <div className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-xs text-destructive">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <div className="min-w-0 flex-1 space-y-1.5">
                <p className="leading-relaxed">{authNotice.message}</p>
                <Button size="xs" variant="destructive" onClick={onOpenSettings}>
                  前往重新授权
                </Button>
              </div>
            </div>
          ) : null}

          {identity.scopeGap ? <BotScopeNotice gap={identity.scopeGap} {...scopeActions} /> : null}

          {hasJoined ? renderJoinedList() : null}

          {isBot ? (
            <>
              <section id="wait-public-channels" className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <SectionTitle>{hasJoined ? '加入更多公开频道' : '公开频道'}</SectionTitle>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    className="text-muted-foreground"
                    disabled={publicLoading}
                    title="刷新列表"
                    aria-label="刷新公开频道列表"
                    onClick={() => void loadPublicChannels()}
                  >
                    <RefreshCw className={cn('h-3 w-3', publicLoading && 'animate-spin')} />
                  </Button>
                </div>

                {publicChannels.length > 5 ? (
                  <Input
                    value={channelFilter}
                    onChange={(e) => setChannelFilter(e.target.value)}
                    placeholder="搜索频道"
                  />
                ) : null}

                {renderPublicList()}

                {missingScopeInfo ? (
                  <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] leading-relaxed text-foreground">
                    {`这个 Bot 没有 channels:join 权限，不能自己加入。已复制 ${missingScopeInfo.inviteCommand}，把它发到 #${missingScopeInfo.channelName} 即可。`}
                  </div>
                ) : null}
              </section>

              <section className="space-y-2">
                <SectionTitle>私有频道</SectionTitle>
                <p className="text-[11px] leading-relaxed text-muted-foreground">
                  在私有频道里发送这条命令，邀请 Bot 加入：
                </p>
                <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 py-1.5 pl-3 pr-1.5">
                  <code className="truncate font-mono text-xs text-foreground">{inviteCmd}</code>
                  <Button
                    id="btn-copy-invite"
                    variant="ghost"
                    size="xs"
                    onClick={() => onCopyInvite(inviteCmd)}
                  >
                    <Copy className="h-3 w-3" />
                    <span>复制</span>
                  </Button>
                </div>
              </section>
            </>
          ) : null}

          <div className={cn('space-y-2', (isBot || hasJoined) && 'border-t border-border pt-4')}>
            <Button
              id="btn-wait-refresh-channels"
              className="w-full"
              variant={isBot || hasJoined ? 'outline' : 'default'}
              disabled={refreshing}
              onClick={handleRefresh}
            >
              <RefreshCw className={cn('h-3.5 w-3.5', refreshing && 'animate-spin')} />
              <span>{refreshing ? '正在检测...' : isBot ? '已经邀请了，立即检测' : '同步频道'}</span>
            </Button>
            {isBot ? (
              <p className="flex items-center justify-center gap-1.5 text-[11px] text-muted-foreground">
                <RefreshCw className="h-3 w-3 animate-spin" />
                <span>每 6 秒自动检测一次新加入的频道</span>
              </p>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
