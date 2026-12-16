import { useEffect } from 'react';
import { Paperclip, RefreshCw, X } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Marker, MarkerContent } from '@/components/ui/marker';
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from '@/components/ui/message-scroller';
import { scrollMessageIntoCenter } from '@/lib/utils';
import type { HostCapabilities, QuoteItem, SelfIdentity, SlackMessage, SlackUser } from '@/types';
import { MessageComposer, type SendResult } from './MessageComposer';
import { groupConsecutiveMessages, MessageTurn } from './MessageItem';

interface ThreadSheetProps {
  threadTs: string | null;
  channelMessages: SlackMessage[];
  threadMessages: SlackMessage[];
  threadLoading: boolean;
  threadSyncNote: string;
  users: SlackUser[];
  selfIdentity: SelfIdentity | null;
  capabilities: HostCapabilities;
  highlightQuery?: string;
  activeMatchTs?: string | null;
  threadQuote: QuoteItem | null;
  focusSignal: number;
  onRefresh: () => void;
  onAttachThread: () => void;
  onClose: () => void;
  onQuote: (msg: SlackMessage) => void;
  onClearQuote: () => void;
  onAttachMessage: (msg: SlackMessage) => void;
  onAskAboutMessage: (msg: SlackMessage) => void;
  onDeleteMessage: (msg: SlackMessage) => Promise<void>;
  onSendReply: (text: string, files: File[]) => Promise<SendResult>;
  onOpenLink: (href: string) => void;
}

export function ThreadSheet({
  threadTs,
  channelMessages,
  threadMessages,
  threadLoading,
  threadSyncNote,
  users,
  selfIdentity,
  capabilities,
  highlightQuery = '',
  activeMatchTs = null,
  threadQuote,
  focusSignal,
  onRefresh,
  onAttachThread,
  onClose,
  onQuote,
  onClearQuote,
  onAttachMessage,
  onAskAboutMessage,
  onDeleteMessage,
  onSendReply,
  onOpenLink,
}: ThreadSheetProps) {
  useEffect(() => {
    if (!threadTs || !activeMatchTs) return;
    const frameId = window.requestAnimationFrame(() => {
      scrollMessageIntoCenter('thread-messages', activeMatchTs);
    });
    return () => window.cancelAnimationFrame(frameId);
  }, [threadTs, activeMatchTs, threadMessages.length]);

  if (!threadTs) return null;

  const parentFromChannel = channelMessages.find((m) => m.ts === threadTs);
  const firstInThread = threadMessages.find((m) => m.ts === threadTs) || parentFromChannel;
  const replies = threadMessages.filter((m) => m.ts !== threadTs);
  const replyGroups = groupConsecutiveMessages(replies);
  const totalCount = replies.length || Number(firstInThread?.reply_count || 0);
  const note = threadSyncNote || (threadLoading ? '加载中...' : '');

  return (
    <section
      id="thread-pane"
      className="absolute inset-y-0 right-0 z-40 flex w-full flex-col border-l border-border bg-background shadow-2xl sm:w-[440px]"
    >
      <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border px-3">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-[13px] font-semibold">Thread 讨论</span>
          {totalCount > 0 ? (
            <Badge id="thread-count-badge" variant="secondary">
              {`${totalCount} 条回复`}
            </Badge>
          ) : null}
          {note ? (
            <span id="thread-sync-status" className="truncate text-[11px] text-muted-foreground">
              {note}
            </span>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Button
            id="btn-thread-refresh"
            variant="ghost"
            size="icon-sm"
            onClick={onRefresh}
            title="同步最新 Thread 回复"
            aria-label="刷新 Thread"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${threadLoading ? 'animate-spin' : ''}`} />
          </Button>
          {capabilities?.updateModelContext ? (
            <Button id="btn-thread-attach" variant="secondary" size="xs" onClick={onAttachThread}>
              <Paperclip className="h-3 w-3" />
              <span>附带</span>
            </Button>
          ) : null}
          <Button
            id="btn-thread-close"
            variant="ghost"
            size="icon-sm"
            onClick={onClose}
            title="关闭 Thread"
            aria-label="关闭"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>
      </div>

      {threadLoading ? (
        <div id="thread-progress" className="relative h-0.5 w-full shrink-0 overflow-hidden bg-muted">
          <div className="thin-progress-bar h-full w-1/3 rounded-full bg-primary" />
        </div>
      ) : null}

      <MessageScrollerProvider
        key={threadTs}
        autoScroll={!activeMatchTs && !highlightQuery.trim()}
        defaultScrollPosition="end"
      >
        <MessageScroller className="flex-1 min-h-0">
          <MessageScrollerViewport id="thread-messages" className="px-2 py-3">
            <MessageScrollerContent className="gap-3 pb-3">
              {firstInThread ? (
                <MessageScrollerItem messageId={firstInThread.ts}>
                  <MessageTurn
                    group={[firstInThread]}
                    isThreadView={true}
                    selfIdentity={selfIdentity}
                    capabilities={capabilities}
                    highlightQuery={highlightQuery}
                    activeMatchTs={activeMatchTs}
                    onQuote={onQuote}
                    onAttachMessage={onAttachMessage}
                    onAskAboutMessage={onAskAboutMessage}
                    onDeleteMessage={onDeleteMessage}
                    onOpenLink={onOpenLink}
                  />
                </MessageScrollerItem>
              ) : null}

              <Marker variant="separator" className="my-1 px-2 text-[11px]">
                <MarkerContent>
                  {replies.length > 0
                    ? `${replies.length} 条回复`
                    : threadLoading
                      ? '正在获取 Thread 回复...'
                      : '暂无回复，在下方输入第一条回复'}
                </MarkerContent>
              </Marker>

              {replyGroups.map((group) => (
                <MessageScrollerItem
                  key={`${group[0].channel_id}:${group[0].ts}`}
                  messageId={group[0].ts}
                >
                  <MessageTurn
                    group={group}
                    isThreadView={true}
                    selfIdentity={selfIdentity}
                    capabilities={capabilities}
                    highlightQuery={highlightQuery}
                    activeMatchTs={activeMatchTs}
                    onQuote={onQuote}
                    onAttachMessage={onAttachMessage}
                    onAskAboutMessage={onAskAboutMessage}
                    onDeleteMessage={onDeleteMessage}
                    onOpenLink={onOpenLink}
                  />
                </MessageScrollerItem>
              ))}
            </MessageScrollerContent>
          </MessageScrollerViewport>
          <MessageScrollerButton direction="end" className="shadow-md" />
        </MessageScroller>
      </MessageScrollerProvider>

      <MessageComposer
        mode="thread"
        users={users}
        selfIdentity={selfIdentity}
        quote={threadQuote}
        focusSignal={focusSignal}
        onClearQuote={onClearQuote}
        onSend={onSendReply}
      />
    </section>
  );
}
