import { Fragment, useEffect } from 'react';
import { LoaderCircle, MessageSquareDashed, Search } from 'lucide-react';
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import { Marker, MarkerContent } from '@/components/ui/marker';
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from '@/components/ui/message-scroller';
import { dayKey, formatDateDivider, scrollMessageIntoCenter } from '@/lib/utils';
import type { HostCapabilities, SelfIdentity, SlackMessage } from '@/types';
import { groupConsecutiveMessages, MessageTurn } from './MessageItem';

interface MessageListProps {
  messages: SlackMessage[];
  activeChannelId: string | null;
  loadingInitial?: boolean;
  selfIdentity: SelfIdentity | null;
  capabilities: HostCapabilities;
  highlightQuery?: string;
  activeMatchTs?: string | null;
  filterOnly?: boolean;
  onOpenThread: (threadTs: string) => void;
  onQuote: (msg: SlackMessage) => void;
  onAttachMessage: (msg: SlackMessage) => void;
  onAskAboutMessage: (msg: SlackMessage) => void;
  onDeleteMessage: (msg: SlackMessage) => Promise<void>;
  onOpenLink: (href: string) => void;
}

interface DayBucket {
  dayKey: string;
  label: string;
  groups: SlackMessage[][];
}

function splitMessagesByDay(messages: SlackMessage[]): DayBucket[] {
  const buckets: { dayKey: string; label: string; msgs: SlackMessage[] }[] = [];
  for (const m of messages) {
    const key = dayKey(m.ts) || 'unknown';
    const current = buckets[buckets.length - 1];
    if (current && current.dayKey === key) {
      current.msgs.push(m);
    } else {
      buckets.push({
        dayKey: key,
        label: formatDateDivider(m.ts),
        msgs: [m],
      });
    }
  }
  return buckets.map((b) => ({
    dayKey: b.dayKey,
    label: b.label,
    groups: groupConsecutiveMessages(b.msgs),
  }));
}

export function MessageList({
  messages,
  activeChannelId,
  loadingInitial = false,
  selfIdentity,
  capabilities,
  highlightQuery = '',
  activeMatchTs = null,
  filterOnly = false,
  onOpenThread,
  onQuote,
  onAttachMessage,
  onAskAboutMessage,
  onDeleteMessage,
  onOpenLink,
}: MessageListProps) {
  const cleanQuery = highlightQuery.trim();
  const qLower = cleanQuery.toLowerCase();
  const visibleMessages =
    filterOnly && cleanQuery
      ? messages.filter(
          (m) =>
            String(m.text || '').toLowerCase().includes(qLower) ||
            String(m.user_name || '').toLowerCase().includes(qLower)
        )
      : messages;

  useEffect(() => {
    if (!activeMatchTs) return;
    const frameId = window.requestAnimationFrame(() => {
      scrollMessageIntoCenter('messages-list', activeMatchTs);
    });
    return () => window.cancelAnimationFrame(frameId);
  }, [activeMatchTs, visibleMessages.length, activeChannelId, filterOnly]);

  const dayBuckets = splitMessagesByDay(visibleMessages);
  const emptyFiltered = Boolean(filterOnly && cleanQuery && visibleMessages.length === 0);

  return (
    <MessageScrollerProvider
      key={activeChannelId || 'none'}
      autoScroll={!cleanQuery && !activeMatchTs}
      defaultScrollPosition="end"
    >
      <MessageScroller className="flex-1 min-h-0">
        <MessageScrollerViewport id="messages-list" className="px-2 py-3">
          {visibleMessages.length === 0 ? (
            <div className="flex h-full min-h-[220px] items-center justify-center">
              <Empty className="p-4 md:p-6">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    {loadingInitial ? (
                      <LoaderCircle className="animate-spin text-muted-foreground" />
                    ) : emptyFiltered ? (
                      <Search className="text-muted-foreground" />
                    ) : (
                      <MessageSquareDashed className="text-muted-foreground" />
                    )}
                  </EmptyMedia>
                  <EmptyTitle className="text-sm">
                    {loadingInitial
                      ? '正在连接 Slack Sidebar MCP Server...'
                      : emptyFiltered
                        ? '没有找到匹配的消息'
                        : '当前频道暂无消息'}
                  </EmptyTitle>
                  <EmptyDescription className="text-xs">
                    {loadingInitial
                      ? '正在同步工作区频道与历史记录'
                      : emptyFiltered
                        ? '当前已加载消息中无匹配结果，可关闭「仅看命中」或切换到「全部频道」继续搜索'
                        : '在下方输入消息开始讨论，或点击顶部刷新按钮同步最新记录'}
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            </div>
          ) : (
            <MessageScrollerContent className="gap-3 pb-3">
              {dayBuckets.map((bucket) => (
                <Fragment key={bucket.dayKey}>
                  {bucket.label ? (
                    <Marker
                      variant="separator"
                      className="msg-date-divider my-1 px-2 text-[11px]"
                    >
                      <MarkerContent>{bucket.label}</MarkerContent>
                    </Marker>
                  ) : null}

                  {bucket.groups.map((group) => (
                    <MessageScrollerItem
                      key={`${group[0].channel_id}:${group[0].ts}`}
                      messageId={group[0].ts}
                    >
                      <MessageTurn
                        group={group}
                        isThreadView={false}
                        selfIdentity={selfIdentity}
                        capabilities={capabilities}
                        highlightQuery={cleanQuery}
                        activeMatchTs={activeMatchTs}
                        onOpenThread={onOpenThread}
                        onQuote={onQuote}
                        onAttachMessage={onAttachMessage}
                        onAskAboutMessage={onAskAboutMessage}
                        onDeleteMessage={onDeleteMessage}
                        onOpenLink={onOpenLink}
                      />
                    </MessageScrollerItem>
                  ))}
                </Fragment>
              ))}
            </MessageScrollerContent>
          )}
        </MessageScrollerViewport>
        <MessageScrollerButton direction="end" className="shadow-md" />
      </MessageScroller>
    </MessageScrollerProvider>
  );
}
