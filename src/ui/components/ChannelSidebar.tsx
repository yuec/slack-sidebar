import { useCallback, useState } from 'react';
import {
  AtSign,
  BellOff,
  ChevronDown,
  Hash,
  Lock,
  Plus,
  RefreshCw,
  Search,
  Star,
  Undo2,
  Users,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { Item, ItemActions, ItemContent, ItemGroup, ItemMedia, ItemTitle } from '@/components/ui/item';
import { ScrollArea } from '@/components/ui/scroll-area';
import { cn, displayChannelTitle } from '@/lib/utils';
import type { PublicChannelOption, SlackChannel } from '@/types';

interface ChannelSidebarProps {
  channels: SlackChannel[];
  activeChannelId: string | null;
  searchQuery: string;
  drawerOpen: boolean;
  showReturnToWait?: boolean;
  onReturnToWait?: () => void;
  canBrowsePublicChannels?: boolean;
  onListPublicChannels?: () => Promise<{ channels: PublicChannelOption[]; error: string }>;
  onJoinPublicChannel?: (
    channelId: string,
    channelName?: string
  ) => Promise<{ joined: boolean; missingScope?: boolean; inviteCommand?: string }>;
  onSearchChange: (q: string) => void;
  onSelectChannel: (channelId: string) => void;
  onCloseDrawer: () => void;
}

function ChannelIcon({ kind }: { kind: string }) {
  if (kind === 'im') return <AtSign className="h-3.5 w-3.5 shrink-0 opacity-70" />;
  if (kind === 'mpim') return <Users className="h-3.5 w-3.5 shrink-0 opacity-70" />;
  if (kind === 'private_channel') return <Lock className="h-3.5 w-3.5 shrink-0 opacity-70" />;
  return <Hash className="h-3.5 w-3.5 shrink-0 opacity-70" />;
}

export function ChannelSidebar({
  channels,
  activeChannelId,
  searchQuery,
  drawerOpen,
  showReturnToWait,
  onReturnToWait,
  canBrowsePublicChannels,
  onListPublicChannels,
  onJoinPublicChannel,
  onSearchChange,
  onSelectChannel,
  onCloseDrawer,
}: ChannelSidebarProps) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerQuery, setPickerQuery] = useState('');
  const [pickerLoading, setPickerLoading] = useState(false);
  const [pickerError, setPickerError] = useState('');
  const [publicChannels, setPublicChannels] = useState<PublicChannelOption[]>([]);
  const [joiningId, setJoiningId] = useState<string | null>(null);
  const [missingScopeInfo, setMissingScopeInfo] = useState<{
    channelName: string;
    inviteCommand: string;
  } | null>(null);

  const loadPublic = useCallback(async () => {
    if (!onListPublicChannels) return;
    setPickerLoading(true);
    setMissingScopeInfo(null);
    try {
      const res = await onListPublicChannels();
      setPublicChannels(res.channels || []);
      setPickerError(res.error || '');
    } finally {
      setPickerLoading(false);
    }
  }, [onListPublicChannels]);

  const pickerFilter = pickerQuery.trim().toLowerCase();
  const visiblePublicChannels = publicChannels.filter(
    (ch) => !pickerFilter || ch.name.toLowerCase().includes(pickerFilter)
  );
  const q = searchQuery.trim().toLowerCase();
  const filtered = channels.filter((c) => !q || c.name.toLowerCase().includes(q));

  const groups = [
    { title: '已关注 (Watched)', items: filtered.filter((c) => Boolean(c.watched)) },
    {
      title: '频道 (Channels)',
      items: filtered.filter(
        (c) => !c.watched && (c.kind === 'public_channel' || c.kind === 'private_channel')
      ),
    },
    {
      title: '私信与群聊 (DMs)',
      items: filtered.filter((c) => !c.watched && (c.kind === 'im' || c.kind === 'mpim')),
    },
  ];

  return (
    <>
      {drawerOpen ? (
        <div
          id="drawer-backdrop"
          className="fixed inset-0 z-20 bg-black/35 min-[700px]:hidden"
          onClick={onCloseDrawer}
        />
      ) : null}

      <aside
        id="channel-pane"
        className={cn(
          'absolute inset-y-0 left-0 z-30 flex w-60 shrink-0 flex-col border-r border-border bg-card transition-transform duration-150 min-[700px]:static min-[700px]:w-52 min-[700px]:translate-x-0 min-[700px]:bg-secondary/35',
          drawerOpen ? 'translate-x-0 shadow-xl' : '-translate-x-full'
        )}
      >
        <div className="border-b border-border p-2">
          <InputGroup className="h-7 bg-background">
            <InputGroupAddon align="inline-start" className="pl-2">
              <Search className="h-3.5 w-3.5 text-muted-foreground" />
            </InputGroupAddon>
            <InputGroupInput
              id="channel-search"
              type="search"
              value={searchQuery}
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder="筛选频道或私信..."
              className="h-7 px-1.5 text-xs"
            />
          </InputGroup>
        </div>

        <ScrollArea className="flex-1">
          <div id="channel-list" className="space-y-3 p-2">
            {showReturnToWait && onReturnToWait ? (
              <Button
                id="btn-return-wait-channel"
                variant="outline"
                size="xs"
                className="w-full justify-start border-amber-500/35 bg-amber-500/10 text-amber-800 hover:bg-amber-500/20 dark:text-amber-200"
                onClick={onReturnToWait}
              >
                <Undo2 className="h-3 w-3 shrink-0" />
                <span className="truncate">未加入频道，返回入群引导</span>
              </Button>
            ) : null}
            {groups.map((g) => {
              if (g.items.length === 0) return null;
              return (
                <div key={g.title} className="space-y-0.5">
                  <div className="px-2 py-1 text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">
                    {g.title}
                  </div>
                  <ItemGroup className="gap-0.5">
                    {g.items.map((c) => {
                      const isActive = activeChannelId === c.id;
                      const isMuted = Boolean(c.muted);
                      return (
                        <Item
                          key={c.id}
                          asChild
                          size="sm"
                          className={cn(
                            'w-full flex-nowrap gap-1.5 px-2 py-1.5 text-left text-xs cursor-pointer',
                            isActive
                              ? 'bg-primary/12 font-medium text-primary'
                              : 'text-foreground/85 hover:bg-accent hover:text-accent-foreground',
                            isMuted && !isActive && 'opacity-60'
                          )}
                        >
                          <button type="button" onClick={() => onSelectChannel(c.id)}>
                            <ItemMedia className="text-muted-foreground">
                              <ChannelIcon kind={c.kind} />
                            </ItemMedia>
                            <ItemContent className="min-w-0">
                              <ItemTitle className="w-full min-w-0 gap-1 text-xs font-normal">
                                <span className={cn('truncate', isActive && 'font-medium')}>
                                  {displayChannelTitle(c)}
                                </span>
                                {isMuted ? (
                                  <BellOff className="h-3 w-3 shrink-0 text-muted-foreground" />
                                ) : null}
                                {c.watched ? (
                                  <Star className="h-3 w-3 shrink-0 fill-amber-400 text-amber-500" />
                                ) : null}
                              </ItemTitle>
                            </ItemContent>
                            {c.unread_count > 0 ? (
                              <ItemActions>
                                <Badge
                                  variant="default"
                                  className="h-4 min-w-4 justify-center px-1 text-[10px]"
                                >
                                  {c.unread_count}
                                </Badge>
                              </ItemActions>
                            ) : null}
                          </button>
                        </Item>
                      );
                    })}
                  </ItemGroup>
                </div>
              );
            })}

            {filtered.length === 0 ? (
              <Empty className="p-4 py-8 md:p-4">
                <EmptyHeader>
                  <EmptyMedia variant="icon" className="size-8">
                    <Search className="size-4 text-muted-foreground" />
                  </EmptyMedia>
                  <EmptyTitle className="text-xs font-medium text-muted-foreground">
                    无匹配频道
                  </EmptyTitle>
                </EmptyHeader>
              </Empty>
            ) : null}
          </div>
        </ScrollArea>

        {canBrowsePublicChannels && onListPublicChannels && onJoinPublicChannel ? (
          <div className="border-t border-border bg-card/80 p-2 space-y-2">
            {pickerOpen ? (
              <div className="space-y-1.5">
                <div className="flex items-center gap-1">
                  <Input
                    value={pickerQuery}
                    onChange={(e) => setPickerQuery(e.target.value)}
                    placeholder="筛选公开频道..."
                    className="h-7 flex-1 text-xs"
                  />
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    disabled={pickerLoading}
                    onClick={() => void loadPublic()}
                    title="刷新公开频道列表"
                    aria-label="刷新公开频道列表"
                  >
                    <RefreshCw className={cn('h-3 w-3', pickerLoading && 'animate-spin')} />
                  </Button>
                </div>

                {pickerError ? (
                  <p className="text-[11px] text-destructive">{pickerError}</p>
                ) : pickerLoading && publicChannels.length === 0 ? (
                  <p className="py-2 text-center text-[11px] text-muted-foreground">加载中...</p>
                ) : visiblePublicChannels.length === 0 ? (
                  <p className="py-2 text-center text-[11px] text-muted-foreground">
                    无匹配公开频道
                  </p>
                ) : (
                  <div className="max-h-44 space-y-0.5 overflow-y-auto rounded border border-border bg-background p-1">
                    {visiblePublicChannels.map((ch) => {
                      const isJoining = joiningId === ch.id;
                      return (
                        <div
                          key={ch.id}
                          className="flex items-center justify-between gap-1 rounded px-1.5 py-1 text-[11px] hover:bg-accent/50"
                        >
                          <span className="flex min-w-0 items-center gap-1">
                            <Hash className="h-3 w-3 shrink-0 text-muted-foreground" />
                            <span className="truncate">{ch.name}</span>
                          </span>
                          {ch.isMember ? (
                            <Button
                              size="xs"
                              variant="ghost"
                              className="h-5 px-1.5 text-[10px]"
                              onClick={() => {
                                onSelectChannel(ch.id);
                                setPickerOpen(false);
                              }}
                            >
                              打开
                            </Button>
                          ) : (
                            <Button
                              size="xs"
                              variant="secondary"
                              className="h-5 px-1.5 text-[10px]"
                              disabled={Boolean(joiningId)}
                              onClick={async () => {
                                setJoiningId(ch.id);
                                setMissingScopeInfo(null);
                                try {
                                  const res = await onJoinPublicChannel(ch.id, ch.name);
                                  if (res.missingScope) {
                                    setMissingScopeInfo({
                                      channelName: ch.name,
                                      inviteCommand: res.inviteCommand || '/invite @bot',
                                    });
                                  } else if (res.joined) {
                                    setPickerOpen(false);
                                  }
                                } finally {
                                  setJoiningId(null);
                                }
                              }}
                            >
                              {isJoining ? '...' : '加入'}
                            </Button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {missingScopeInfo ? (
                  <p className="rounded border border-amber-500/35 bg-amber-500/10 px-2 py-1 text-[10px] leading-relaxed text-foreground">
                    {`缺少 channels:join 权限，已复制 ${missingScopeInfo.inviteCommand}，发到 #${missingScopeInfo.channelName} 即可`}
                  </p>
                ) : null}
              </div>
            ) : null}

            <Button
              id="btn-sidebar-browse-public"
              variant="outline"
              size="xs"
              className="w-full justify-between"
              onClick={() => {
                const next = !pickerOpen;
                setPickerOpen(next);
                if (next) void loadPublic();
              }}
            >
              <span className="flex items-center gap-1">
                <Plus className="h-3 w-3" />
                <span>{pickerOpen ? '收起公开频道列表' : '加入公开频道'}</span>
              </span>
              <ChevronDown
                className={cn('h-3 w-3 transition-transform', pickerOpen && 'rotate-180')}
              />
            </Button>
          </div>
        ) : null}
      </aside>
    </>
  );
}
