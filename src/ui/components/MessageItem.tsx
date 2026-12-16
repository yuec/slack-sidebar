import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowRight, MessageSquare, Paperclip, Quote, Sparkles, Trash2 } from 'lucide-react';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Bubble, BubbleContent, BubbleGroup, BubbleReactions } from '@/components/ui/bubble';
import { Button } from '@/components/ui/button';
import {
  Message,
  MessageAvatar,
  MessageContent,
  MessageFooter,
  MessageHeader,
} from '@/components/ui/message';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { SlackRichText } from '@/lib/slack-rich-text';
import { isFilePlaceholderText, MessageAttachments } from './MessageAttachments';
import {
  avatarColor,
  avatarInitials,
  cn,
  formatTs,
  isOwnMessage,
  shouldCompactGroup,
} from '@/lib/utils';
import type { HostCapabilities, SelfIdentity, SlackMessage } from '@/types';

export function groupConsecutiveMessages(messages: SlackMessage[]): SlackMessage[][] {
  const groups: SlackMessage[][] = [];
  for (const msg of messages) {
    const currentGroup = groups[groups.length - 1];
    const prev = currentGroup ? currentGroup[currentGroup.length - 1] : null;
    if (currentGroup && shouldCompactGroup(prev, msg)) {
      currentGroup.push(msg);
    } else {
      groups.push([msg]);
    }
  }
  return groups;
}

function MessageAction({
  label,
  children,
  className,
  ...props
}: React.ComponentProps<typeof Button> & { label: string; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="xs"
          aria-label={label}
          className={cn('h-6 px-1.5 text-[11px] text-muted-foreground hover:text-foreground', className)}
          {...props}
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

interface SingleBubbleTurnProps {
  message: SlackMessage;
  own: boolean;
  showTimeInFooter: boolean;
  isThreadView: boolean;
  capabilities: HostCapabilities;
  highlightQuery?: string;
  activeMatchTs?: string | null;
  onOpenThread?: (threadTs: string) => void;
  onQuote: (msg: SlackMessage) => void;
  onAttachMessage?: (msg: SlackMessage) => void;
  onAskAboutMessage?: (msg: SlackMessage) => void;
  onDeleteMessage: (msg: SlackMessage) => Promise<void>;
  onOpenLink: (href: string) => void;
  selfIdentity: SelfIdentity | null;
}

function SingleBubbleTurn({
  message,
  own,
  showTimeInFooter,
  isThreadView,
  capabilities,
  highlightQuery = '',
  activeMatchTs = null,
  onOpenThread,
  onQuote,
  onAttachMessage,
  onAskAboutMessage,
  onDeleteMessage,
  onOpenLink,
  selfIdentity,
}: SingleBubbleTurnProps) {
  const [recallState, setRecallState] = useState<'idle' | 'confirm' | 'deleting'>('idle');
  const confirmTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (confirmTimerRef.current) {
        window.clearTimeout(confirmTimerRef.current);
      }
    };
  }, []);

  async function handleRecallClick() {
    if (recallState === 'deleting') return;
    if (recallState === 'idle') {
      setRecallState('confirm');
      if (confirmTimerRef.current) window.clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = window.setTimeout(() => {
        setRecallState('idle');
      }, 3500);
      return;
    }

    if (confirmTimerRef.current) {
      window.clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = null;
    }
    setRecallState('deleting');
    try {
      await onDeleteMessage(message);
    } catch {
      setRecallState('idle');
    }
  }

  const hasReactions = Array.isArray(message.reactions) && message.reactions.length > 0;
  const files = Array.isArray(message.files) ? message.files : [];
  const showText = !isFilePlaceholderText(message.text, files);
  const showThreadPill = !isThreadView && (message.reply_count || 0) > 0 && Boolean(onOpenThread);
  const isActiveMatch = Boolean(activeMatchTs && activeMatchTs === message.ts);

  return (
    <div
      data-msg-ts={message.ts}
      className={cn('group/turn flex min-w-0 flex-col gap-1', own && 'items-end')}
    >
      <Bubble
        align={own ? 'end' : 'start'}
        variant={own ? 'tinted' : 'muted'}
        className={cn(
          'max-w-[92%]',
          hasReactions && 'mb-3',
          isActiveMatch && 'msg-search-active-match'
        )}
      >
        <BubbleContent className="px-3 py-2 text-[13px] leading-[1.48]">
          {showText ? (
            <SlackRichText
              text={message.text}
              selfIdentity={selfIdentity}
              highlightQuery={highlightQuery}
              onOpenLink={onOpenLink}
            />
          ) : null}
          {files.length > 0 ? (
            <MessageAttachments files={files} className={showText ? 'mt-1.5' : undefined} />
          ) : null}
        </BubbleContent>

        {hasReactions ? (
          <BubbleReactions
            align={own ? 'end' : 'start'}
            className="gap-1.5 px-2 py-0.5 text-[11px] ring-2 ring-background"
          >
            {message.reactions!.map((r, idx) => (
              <span key={`${r.name}-${idx}`} className="whitespace-nowrap">
                {`:${r.name}: ${r.count}`}
              </span>
            ))}
          </BubbleReactions>
        ) : null}
      </Bubble>

      {showThreadPill && onOpenThread ? (
        <button
          type="button"
          onClick={() => onOpenThread(message.ts)}
          className="inline-flex w-fit items-center gap-1.5 rounded-md border border-border bg-background px-2 py-1 text-[11px] font-medium text-[var(--slack-link)] shadow-xs transition-colors hover:border-primary/40 hover:bg-accent cursor-pointer"
        >
          <MessageSquare className="h-3 w-3" />
          <span>{`${message.reply_count} 条回复`}</span>
          <span className="inline-flex items-center gap-0.5 text-muted-foreground">
            <span>查看线程</span>
            <ArrowRight className="h-3 w-3" />
          </span>
        </button>
      ) : null}

      <MessageFooter
        className={cn(
          'flex-wrap gap-0.5 px-0.5 transition-opacity',
          recallState !== 'idle'
            ? 'opacity-100'
            : 'opacity-0 group-hover/turn:opacity-100 focus-within:opacity-100'
        )}
      >
        {showTimeInFooter ? (
          <span className="mr-1 text-[10px] text-muted-foreground">{formatTs(message.ts)}</span>
        ) : null}

        {!isThreadView && onOpenThread ? (
          <MessageAction
            label="在 Thread 中回复"
            onClick={() => onOpenThread(message.thread_ts || message.ts)}
          >
            <MessageSquare className="h-3 w-3" />
            <span>回复</span>
          </MessageAction>
        ) : null}

        <MessageAction label="引用该条消息" onClick={() => onQuote(message)}>
          <Quote className="h-3 w-3" />
          <span>引用</span>
        </MessageAction>

        {capabilities?.updateModelContext && onAttachMessage ? (
          <MessageAction label="附带到下一次提问" onClick={() => onAttachMessage(message)}>
            <Paperclip className="h-3 w-3" />
            <span>附带</span>
          </MessageAction>
        ) : null}

        {capabilities?.message && onAskAboutMessage ? (
          <MessageAction label="让 Agent 读取并处理" onClick={() => onAskAboutMessage(message)}>
            <Sparkles className="h-3 w-3" />
            <span>问 Agent</span>
          </MessageAction>
        ) : null}

        {own ? (
          <Button
            variant={recallState === 'confirm' ? 'destructive' : 'ghost'}
            size="xs"
            disabled={recallState === 'deleting'}
            onClick={handleRecallClick}
            className={cn(
              'h-6 px-1.5 text-[11px]',
              recallState === 'idle' && 'text-muted-foreground hover:text-destructive'
            )}
          >
            <Trash2 className="h-3 w-3" />
            <span>
              {recallState === 'confirm'
                ? '确认撤回?'
                : recallState === 'deleting'
                  ? '撤回中...'
                  : '撤回'}
            </span>
          </Button>
        ) : null}
      </MessageFooter>
    </div>
  );
}

interface MessageTurnProps {
  group: SlackMessage[];
  isThreadView?: boolean;
  selfIdentity: SelfIdentity | null;
  capabilities: HostCapabilities;
  highlightQuery?: string;
  activeMatchTs?: string | null;
  onOpenThread?: (threadTs: string) => void;
  onQuote: (msg: SlackMessage) => void;
  onAttachMessage?: (msg: SlackMessage) => void;
  onAskAboutMessage?: (msg: SlackMessage) => void;
  onDeleteMessage: (msg: SlackMessage) => Promise<void>;
  onOpenLink: (href: string) => void;
}

export function MessageTurn({
  group,
  isThreadView = false,
  selfIdentity,
  capabilities,
  highlightQuery = '',
  activeMatchTs = null,
  onOpenThread,
  onQuote,
  onAttachMessage,
  onAskAboutMessage,
  onDeleteMessage,
  onOpenLink,
}: MessageTurnProps) {
  if (!group.length) return null;
  const firstMsg = group[0];
  const authorName = firstMsg.user_name || firstMsg.user_id || 'Unknown';
  const own = isOwnMessage(firstMsg, selfIdentity);

  return (
    <Message align={own ? 'end' : 'start'} className="gap-2 px-1">
      <MessageAvatar className="self-start bg-transparent translate-y-0 group-has-data-[slot=message-footer]/message:translate-y-0 pt-0.5">
        <Avatar className="msg-avatar h-7 w-7">
          <AvatarFallback
            className="text-[11px]"
            style={{ backgroundColor: avatarColor(firstMsg.user_id || authorName) }}
          >
            {avatarInitials(authorName)}
          </AvatarFallback>
        </Avatar>
      </MessageAvatar>

      <MessageContent className="gap-1 min-w-0">
        <MessageHeader className={cn('gap-2 px-1 text-[11px]', own && 'justify-end')}>
          <span className="font-semibold text-foreground/90">{authorName}</span>
          <span className="text-muted-foreground">{formatTs(firstMsg.ts)}</span>
        </MessageHeader>

        <BubbleGroup className={cn('gap-1.5', own && 'items-end')}>
          {group.map((m, idx) => (
            <SingleBubbleTurn
              key={`${m.channel_id}:${m.ts}`}
              message={m}
              own={own}
              showTimeInFooter={idx > 0}
              isThreadView={isThreadView}
              capabilities={capabilities}
              highlightQuery={highlightQuery}
              activeMatchTs={activeMatchTs}
              selfIdentity={selfIdentity}
              onOpenThread={onOpenThread}
              onQuote={onQuote}
              onAttachMessage={onAttachMessage}
              onAskAboutMessage={onAskAboutMessage}
              onDeleteMessage={onDeleteMessage}
              onOpenLink={onOpenLink}
            />
          ))}
        </BubbleGroup>
      </MessageContent>
    </Message>
  );
}

export function MessageItem({
  message,
  ...rest
}: Omit<MessageTurnProps, 'group'> & { message: SlackMessage }) {
  return <MessageTurn group={[message]} {...rest} />;
}
