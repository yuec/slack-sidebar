import { AlertTriangle, ArrowLeft, CornerDownRight, Globe, Search } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import {
  Item,
  ItemActions,
  ItemContent,
  ItemGroup,
  ItemHeader,
  ItemTitle,
} from '@/components/ui/item';
import { SlackRichText } from '@/lib/slack-rich-text';
import { formatDateDivider, formatTs } from '@/lib/utils';
import type { SearchResultMessage, SelfIdentity } from '@/types';

interface SearchResultsPaneProps {
  query: string;
  scope: 'channel' | 'workspace';
  showingExtraChannelHits: boolean;
  results: SearchResultMessage[];
  searching: boolean;
  usedSlackApi: boolean;
  apiError?: string;
  selfIdentity: SelfIdentity | null;
  onJumpToResult: (result: SearchResultMessage) => void;
  onBackToStream?: () => void;
  onOpenLink: (href: string) => void;
}

function formatResultChannelLabel(result: SearchResultMessage): string {
  const raw = String(result.channel_name || result.channel_id || '').trim();
  if (/^DM:\s*/i.test(raw)) {
    return `私信 ${raw.replace(/^DM:\s*/i, '')}`;
  }
  return raw.startsWith('#') ? raw : `#${raw}`;
}

export function SearchResultsPane({
  query,
  scope,
  showingExtraChannelHits,
  results,
  searching,
  usedSlackApi,
  apiError,
  selfIdentity,
  onJumpToResult,
  onBackToStream,
  onOpenLink,
}: SearchResultsPaneProps) {
  const cleanQuery = query.trim();

  return (
    <div id="msg-search-results" className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/70 bg-muted/35 px-3 py-1.5 text-[11px] text-muted-foreground">
        <div className="flex items-center gap-1.5">
          {usedSlackApi ? (
            <Badge variant="accent" className="gap-1 px-1.5 py-0 text-[10px]">
              <Globe className="h-2.5 w-2.5" />
              <span>Slack API</span>
            </Badge>
          ) : (
            <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">
              本地缓存
            </Badge>
          )}
          <span>
            {showingExtraChannelHits
              ? '当前频道的线程回复与更早缓存命中'
              : scope === 'workspace'
                ? '全部搜索结果（点击跳转到对应位置）'
                : '当前频道搜索结果'}
          </span>
        </div>

        {showingExtraChannelHits && onBackToStream ? (
          <Button variant="ghost" size="xs" onClick={onBackToStream} className="h-6 px-1.5 text-[11px]">
            <ArrowLeft className="h-3 w-3" />
            <span>返回消息流</span>
          </Button>
        ) : null}
      </div>

      {apiError ? (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-amber-500/25 bg-amber-500/10 px-3 py-1.5 text-[11px] text-[var(--status-warn)]">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate">{`Slack 远端搜索失败，已回退到本地缓存：${apiError}`}</span>
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain scrollbar-thin">
        {!cleanQuery ? (
          <div className="flex h-full min-h-[220px] items-center justify-center p-4">
            <Empty className="p-4 md:p-6">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Search className="text-muted-foreground" />
                </EmptyMedia>
                <EmptyTitle className="text-sm">输入关键词搜索消息</EmptyTitle>
                <EmptyDescription className="text-xs">
                  可按消息正文或发送人搜索，也会匹配线程回复
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          </div>
        ) : results.length === 0 && !searching ? (
          <div className="flex h-full min-h-[220px] items-center justify-center p-4">
            <Empty className="p-4 md:p-6">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Search className="text-muted-foreground" />
                </EmptyMedia>
                <EmptyTitle className="text-sm">没有找到匹配的消息</EmptyTitle>
                <EmptyDescription className="text-xs">
                  {scope === 'workspace' && !usedSlackApi
                    ? '本地仅缓存已同步频道记录，已登录工作区可开启「Slack 远端搜索」检索更早历史'
                    : '请尝试更换关键词或切换搜索范围'}
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          </div>
        ) : (
          <ItemGroup className="gap-1.5 p-2.5">
            {results.map((r) => {
              const isThreadReply = Boolean(r.thread_ts && r.thread_ts !== r.ts);
              const datePart = formatDateDivider(r.ts);
              const timePart = formatTs(r.ts);
              const timeText = datePart ? `${datePart} ${timePart}` : timePart;
              return (
                <Item
                  key={`${r.channel_id}:${r.ts}`}
                  variant="outline"
                  size="sm"
                  role="button"
                  tabIndex={0}
                  onClick={() => onJumpToResult(r)}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onJumpToResult(r);
                    }
                  }}
                  className="flex-col items-stretch gap-1.5 bg-card p-2.5 text-left transition-colors hover:border-primary/40 hover:bg-accent/45 cursor-pointer"
                >
                  <ItemHeader className="gap-1.5">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">
                        {formatResultChannelLabel(r)}
                      </Badge>
                      {isThreadReply ? (
                        <Badge variant="outline" className="gap-0.5 px-1.5 py-0 text-[10px]">
                          <CornerDownRight className="h-2.5 w-2.5" />
                          <span>线程回复</span>
                        </Badge>
                      ) : null}
                      <ItemTitle className="text-xs font-semibold">
                        {r.user_name || r.user_id || 'Unknown'}
                      </ItemTitle>
                    </div>
                    <ItemActions className="shrink-0">
                      <span className="text-[11px] text-muted-foreground">{timeText}</span>
                    </ItemActions>
                  </ItemHeader>

                  <ItemContent className="min-w-0">
                    <SlackRichText
                      text={r.text}
                      selfIdentity={selfIdentity}
                      highlightQuery={cleanQuery}
                      onOpenLink={onOpenLink}
                    />
                  </ItemContent>
                </Item>
              );
            })}
          </ItemGroup>
        )}
      </div>
    </div>
  );
}
