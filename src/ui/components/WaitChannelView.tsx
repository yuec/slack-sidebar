import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  Bot,
  Copy,
  Hash,
  MessageSquare,
  Plus,
  RefreshCw,
  Settings,
  User,
} from 'lucide-react';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { avatarColor, avatarInitials, cn } from '@/lib/utils';
import type {
  AgentApiInfo,
  AuthNotice,
  PublicChannelOption,
  SafeIdentity,
  SidecarHealth,
} from '@/types';

interface WaitChannelViewProps {
  identity: SafeIdentity;
  authNotice: AuthNotice | null;
  sidecar: SidecarHealth | null;
  agentApi: AgentApiInfo | null;
  refreshing: boolean;
  dmCount: number;
  onViewDms: () => void;
  onListPublicChannels: () => Promise<{ channels: PublicChannelOption[]; error: string }>;
  onJoinPublicChannel: (
    channelId: string,
    channelName?: string
  ) => Promise<{ joined: boolean; missingScope?: boolean; inviteCommand?: string }>;
  onRefreshChannels: () => Promise<void>;
  onCopyInvite: (text: string) => void;
  onSwitchIdentity: () => Promise<void>;
  onOpenSettings: () => void;
}

export function WaitChannelView({
  identity,
  authNotice,
  sidecar,
  agentApi,
  refreshing,
  dmCount,
  onViewDms,
  onListPublicChannels,
  onJoinPublicChannel,
  onRefreshChannels,
  onCopyInvite,
  onSwitchIdentity,
  onOpenSettings,
}: WaitChannelViewProps) {
  const handleOrName = identity.handle || identity.name || identity.id;
  const inviteCmd = `/invite @${handleOrName}`;
  const isBot = identity.kind === 'bot';
  const bgReady = Boolean(identity.boundConversationId && agentApi?.found);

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

  return (
    <div id="wait-channel-view" className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
      <header className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border px-3">
        <div className="flex items-center gap-2 min-w-0">
          <span
            className={cn(
              'h-2 w-2 shrink-0 rounded-full',
              authNotice ? 'bg-red-500' : sidecar?.running ? 'bg-emerald-500' : 'bg-amber-500'
            )}
          />
          <span className="truncate text-[13px] font-semibold">{`@${identity.name}`}</span>
          <Badge variant={isBot ? 'accent' : 'secondary'} className="text-[10px]">
            {isBot ? 'Bot' : '真人'}
          </Badge>
        </div>

        <div className="flex items-center gap-1">
          <Button variant="outline" size="xs" onClick={() => void onSwitchIdentity()}>
            <ArrowLeftRight className="h-3 w-3" />
            <span>切换身份</span>
          </Button>
          <Button variant="ghost" size="icon-sm" onClick={onOpenSettings} aria-label="设置">
            <Settings className="h-3.5 w-3.5" />
          </Button>
        </div>
      </header>

      <div className="flex flex-1 flex-col items-center justify-center overflow-y-auto p-4">
        <Card className="w-full max-w-md">
          <CardHeader>
            <div className="flex items-center gap-2.5 min-w-0">
              <Avatar className="h-9 w-9 shrink-0">
                <AvatarFallback
                  className="text-xs text-white"
                  style={{ backgroundColor: avatarColor(identity.userId || identity.id) }}
                >
                  {avatarInitials(identity.name)}
                </AvatarFallback>
              </Avatar>
              <div className="min-w-0">
                <CardTitle className="flex items-center gap-1.5 text-sm">
                  {isBot ? <Bot className="h-3.5 w-3.5 text-primary" /> : <User className="h-3.5 w-3.5 text-primary" />}
                  <span className="truncate">{`@${identity.name}`}</span>
                </CardTitle>
                <p className="truncate text-[11px] text-muted-foreground">
                  {`${identity.teamName || identity.teamId || 'Slack Workspace'} / ${bgReady ? '前台 + 后台就绪' : '仅前台投递'}`}
                </p>
              </div>
            </div>
          </CardHeader>

          <CardContent className="space-y-3">
            {authNotice?.message ? (
              <div className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-xs text-destructive">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <div className="flex-1 space-y-1">
                  <p>{authNotice.message}</p>
                  <Button size="xs" variant="destructive" onClick={onOpenSettings}>
                    前往重新授权
                  </Button>
                </div>
              </div>
            ) : null}

            {isBot ? (
              <>
                <div className="rounded-md border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-1.5 text-[11px] text-foreground">
                  {`步骤 3 / 3：Token 已绑定就绪，请选择要把 @${identity.name} 加入的频道。`}
                </div>
                <div id="wait-public-channels" className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-foreground">
                      选择公开频道一键加入
                    </span>
                    <Button
                      variant="ghost"
                      size="xs"
                      disabled={publicLoading}
                      onClick={() => void loadPublicChannels()}
                    >
                      <RefreshCw className={cn('h-3 w-3', publicLoading && 'animate-spin')} />
                      <span>刷新列表</span>
                    </Button>
                  </div>

                  {publicChannels.length > 5 ? (
                    <Input
                      value={channelFilter}
                      onChange={(e) => setChannelFilter(e.target.value)}
                      placeholder="筛选公开频道..."
                      className="h-7 text-xs"
                    />
                  ) : null}

                  {publicError ? (
                    <div className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-[11px] text-destructive">
                      {`读取公开频道失败: ${publicError}`}
                    </div>
                  ) : publicLoading && publicChannels.length === 0 ? (
                    <div className="rounded-md border border-border bg-muted/40 px-3 py-3 text-center text-[11px] text-muted-foreground">
                      正在加载工作区公开频道...
                    </div>
                  ) : visiblePublic.length === 0 ? (
                    <div className="rounded-md border border-dashed border-border px-3 py-3 text-center text-[11px] text-muted-foreground">
                      {filterKey ? '没有匹配的公开频道' : '未发现可加入的公开频道'}
                    </div>
                  ) : (
                    <div className="max-h-44 space-y-1 overflow-y-auto rounded-md border border-border bg-background p-1.5">
                      {visiblePublic.map((ch) => {
                        const isJoining = joiningId === ch.id;
                        return (
                          <div
                            key={ch.id}
                            className="flex items-center justify-between gap-2 rounded px-2 py-1 text-xs hover:bg-accent/50"
                          >
                            <div className="flex min-w-0 items-center gap-1.5">
                              <Hash className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                              <span className="truncate font-medium text-foreground">{ch.name}</span>
                              {(ch.numMembers || 0) > 0 ? (
                                <span className="shrink-0 text-[10px] text-muted-foreground">
                                  {`${ch.numMembers} 人`}
                                </span>
                              ) : null}
                            </div>
                            <Button
                              size="xs"
                              variant="secondary"
                              disabled={Boolean(joiningId)}
                              onClick={async () => {
                                setJoiningId(ch.id);
                                setMissingScopeInfo(null);
                                try {
                                  const res = await onJoinPublicChannel(ch.id, ch.name);
                                  if (res.missingScope) {
                                    setMissingScopeInfo({
                                      channelName: ch.name,
                                      inviteCommand: res.inviteCommand || inviteCmd,
                                    });
                                  }
                                } finally {
                                  setJoiningId(null);
                                }
                              }}
                            >
                              <Plus className="h-3 w-3" />
                              <span>{isJoining ? '加入中...' : '加入'}</span>
                            </Button>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {missingScopeInfo ? (
                    <div className="rounded-md border border-amber-500/35 bg-amber-500/10 px-2.5 py-2 text-[11px] leading-relaxed text-foreground">
                      {`当前 Bot 缺少 channels:join 权限，已为你复制 ${missingScopeInfo.inviteCommand}，直接发到 #${missingScopeInfo.channelName} 即可；或在 Slack 后台 OAuth & Permissions 补加 channels:join 后重装。`}
                    </div>
                  ) : null}
                </div>

                <div className="space-y-1.5 border-t border-border pt-2.5">
                  <div className="text-[11px] text-muted-foreground">
                    私有频道或手动邀请，请在该群发送（入群后将监听{' '}
                    <code className="msg-inline-code">{`@${handleOrName}`}</code> 唤醒本会话）：
                  </div>
                  <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/50 px-3 py-2">
                    <code className="truncate font-mono text-xs font-semibold text-foreground">
                      {inviteCmd}
                    </code>
                    <Button
                      id="btn-copy-invite"
                      variant="outline"
                      size="xs"
                      onClick={() => onCopyInvite(inviteCmd)}
                    >
                      <Copy className="h-3 w-3" />
                      <span>复制</span>
                    </Button>
                  </div>
                </div>

                <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
                  <RefreshCw className="h-3 w-3 animate-spin" />
                  <span>正在自动检测新加入的频道（每 6 秒）...</span>
                </div>
              </>
            ) : (
              <div className="rounded-md border border-border bg-secondary/45 px-3 py-2.5 text-xs leading-relaxed text-foreground">
                当前未检测到该账号已加入的频道或私信，请点击下方按钮同步最新频道列表。
              </div>
            )}

            <Button
              id="btn-wait-refresh-channels"
              className="w-full"
              disabled={refreshing}
              onClick={() => {
                setMissingScopeInfo(null);
                void Promise.all([
                  onRefreshChannels(),
                  isBot ? loadPublicChannels() : Promise.resolve(),
                ]);
              }}
            >
              <RefreshCw className={cn('h-3.5 w-3.5', refreshing && 'animate-spin')} />
              <span>{refreshing ? '正在检测...' : isBot ? '我已拉入，立即检测' : '立即同步频道'}</span>
            </Button>

            {dmCount > 0 ? (
              <Button
                id="btn-wait-view-dms"
                variant="ghost"
                size="xs"
                className="w-full text-muted-foreground"
                onClick={onViewDms}
              >
                <MessageSquare className="h-3 w-3" />
                <span>{`先查看已有私信 (${dmCount})`}</span>
              </Button>
            ) : null}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
