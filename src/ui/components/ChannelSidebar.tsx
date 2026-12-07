import { AtSign, Hash, Lock, Search, Star, Users } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { Item, ItemActions, ItemContent, ItemGroup, ItemMedia, ItemTitle } from '@/components/ui/item';
import { ScrollArea } from '@/components/ui/scroll-area';
import { cn, displayChannelTitle } from '@/lib/utils';
import type { SlackChannel } from '@/types';

interface ChannelSidebarProps {
  channels: SlackChannel[];
  activeChannelId: string | null;
  searchQuery: string;
  drawerOpen: boolean;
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
  onSearchChange,
  onSelectChannel,
  onCloseDrawer,
}: ChannelSidebarProps) {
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
                      return (
                        <Item
                          key={c.id}
                          asChild
                          size="sm"
                          className={cn(
                            'w-full flex-nowrap gap-1.5 px-2 py-1.5 text-left text-xs cursor-pointer',
                            isActive
                              ? 'bg-primary/12 font-medium text-primary'
                              : 'text-foreground/85 hover:bg-accent hover:text-accent-foreground'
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
      </aside>
    </>
  );
}
