import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, Quote, X } from 'lucide-react';
import {
  Attachment,
  AttachmentAction,
  AttachmentActions,
  AttachmentContent,
  AttachmentDescription,
  AttachmentMedia,
  AttachmentTitle,
} from '@/components/ui/attachment';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupText,
  InputGroupTextarea,
} from '@/components/ui/input-group';
import { avatarColor, avatarInitials, cn, quotePreviewSnippet, scrollChildIntoNearest } from '@/lib/utils';
import type { QuoteItem, SelfIdentity, SlackUser } from '@/types';

interface MentionCandidate {
  id: string;
  display: string;
  handle: string;
  insertValue: string;
  tag: string;
  isSpecial: boolean;
}

interface MentionMatch {
  start: number;
  end: number;
  query: string;
}

interface MessageComposerProps {
  mode: 'main' | 'thread';
  users: SlackUser[];
  selfIdentity: SelfIdentity | null;
  senderLabel?: string;
  quote: QuoteItem | null;
  focusSignal: number;
  disabled?: boolean;
  onClearQuote: () => void;
  onSend: (text: string) => Promise<void>;
}

export function MessageComposer({
  mode,
  users,
  selfIdentity,
  senderLabel,
  quote,
  focusSignal,
  disabled = false,
  onClearQuote,
  onSend,
}: MessageComposerProps) {
  const isThread = mode === 'thread';
  const menuId = isThread ? 'thread-mention-menu' : 'composer-mention-menu';
  const quoteBarId = isThread ? 'thread-quote-bar' : 'composer-quote-bar';
  const quoteTextId = isThread ? 'thread-quote-text' : 'composer-quote-text';
  const quoteClearBtnId = isThread ? 'btn-thread-quote-clear' : 'btn-composer-quote-clear';
  const inputId = isThread ? 'thread-input' : 'composer-input';
  const sendBtnId = isThread ? 'btn-thread-send' : 'btn-send';

  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [mentionMatch, setMentionMatch] = useState<MentionMatch | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const composingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);

  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    const onCompositionStart = () => {
      composingRef.current = true;
    };
    const onCompositionEnd = () => {
      composingRef.current = false;
      lastCompositionEndAtRef.current = Date.now();
    };
    ta.addEventListener('compositionstart', onCompositionStart);
    ta.addEventListener('compositionend', onCompositionEnd);
    return () => {
      ta.removeEventListener('compositionstart', onCompositionStart);
      ta.removeEventListener('compositionend', onCompositionEnd);
    };
  }, []);

  useEffect(() => {
    if (focusSignal > 0) {
      textareaRef.current?.focus({ preventScroll: true });
    }
  }, [focusSignal]);

  const candidates = useMemo<MentionCandidate[]>(() => {
    if (!mentionMatch) return [];
    const q = mentionMatch.query.trim().toLowerCase();
    const list: MentionCandidate[] = [];
    const sorted = [...(users || [])].sort(
      (a, b) => Number(Boolean(a.is_bot)) - Number(Boolean(b.is_bot))
    );

    for (const u of sorted) {
      if (!u || !u.id || u.id === 'USLACKBOT') continue;
      const display = String(u.display_name || u.name || u.id).trim();
      const handle = String(u.name || display).trim();
      if (q && !display.toLowerCase().includes(q) && !handle.toLowerCase().includes(q)) {
        continue;
      }
      let tag = '';
      if (selfIdentity?.userId && u.id === selfIdentity.userId) tag = '自己';
      else if (u.is_bot) tag = 'Bot';
      list.push({
        id: u.id,
        display,
        handle,
        insertValue: display,
        tag,
        isSpecial: false,
      });
    }

    const specials: MentionCandidate[] = [
      {
        id: 'SPECIAL_HERE',
        display: 'here',
        handle: 'here',
        insertValue: 'here',
        tag: '在线成员提醒',
        isSpecial: true,
      },
      {
        id: 'SPECIAL_CHANNEL',
        display: 'channel',
        handle: 'channel',
        insertValue: 'channel',
        tag: '全频道提醒',
        isSpecial: true,
      },
    ];
    for (const sp of specials) {
      if (!q || sp.display.includes(q)) {
        list.push(sp);
      }
    }
    return list.slice(0, 8);
  }, [mentionMatch, users, selfIdentity]);

  const menuOpen = Boolean(mentionMatch && candidates.length > 0);

  useEffect(() => {
    if (!menuOpen || !menuRef.current) return;
    const rows = menuRef.current.querySelectorAll('.mention-option');
    const activeRow = rows[activeIndex] as HTMLElement | undefined;
    scrollChildIntoNearest(menuRef.current, activeRow);
  }, [activeIndex, menuOpen]);

  function resizeTextarea(ta: HTMLTextAreaElement | null) {
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(132, ta.scrollHeight)}px`;
  }

  function updateMentionFromCursor(val: string, pos: number) {
    const before = val.slice(0, pos);
    const m = before.match(/(?:^|[\s(\[{\u3000-\u303f\uff00-\uffef，。！？：；、])@([^\s@]{0,30})$/);
    if (!m) {
      setMentionMatch(null);
      setActiveIndex(0);
      return;
    }
    const atOffset = before.lastIndexOf('@');
    setMentionMatch({ start: atOffset, end: pos, query: m[1] });
    setActiveIndex(0);
  }

  function selectCandidate(index: number) {
    const candidate = candidates[index];
    const ta = textareaRef.current;
    if (!candidate || !mentionMatch || !ta) {
      setMentionMatch(null);
      return;
    }
    const before = text.slice(0, mentionMatch.start);
    const after = text.slice(mentionMatch.end);
    const inserted = `@${candidate.insertValue} `;
    const nextText = before + inserted + after;
    const nextPos = before.length + inserted.length;
    setText(nextText);
    setMentionMatch(null);
    setActiveIndex(0);

    requestAnimationFrame(() => {
      ta.focus({ preventScroll: true });
      ta.setSelectionRange(nextPos, nextPos);
      resizeTextarea(ta);
    });
  }

  async function submitMessage() {
    const trimmed = text.trim();
    if (!trimmed || sending || disabled) return;

    const prevText = text;
    setText('');
    setMentionMatch(null);
    setSending(true);
    requestAnimationFrame(() => {
      if (textareaRef.current) {
        textareaRef.current.style.height = 'auto';
      }
    });

    try {
      await onSend(trimmed);
    } catch {
      setText(prevText);
      requestAnimationFrame(() => resizeTextarea(textareaRef.current));
    } finally {
      setSending(false);
    }
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    const native = e.nativeEvent;
    const isImeEvent =
      Boolean(native?.isComposing) ||
      native?.keyCode === 229 ||
      composingRef.current ||
      (e.key === 'Enter' && Date.now() - lastCompositionEndAtRef.current < 120);
    if (isImeEvent) return;

    if (menuOpen) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveIndex((prev) => (prev + 1) % candidates.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveIndex((prev) => (prev - 1 + candidates.length) % candidates.length);
        return;
      }
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        e.preventDefault();
        selectCandidate(activeIndex);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setMentionMatch(null);
        return;
      }
    }

    if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      void submitMessage();
    }
  }

  return (
    <div className="relative shrink-0 border-t border-border bg-background px-2.5 pt-2 pb-2.5">
      {menuOpen ? (
        <div
          id={menuId}
          ref={menuRef}
          role="listbox"
          className="absolute right-2.5 bottom-full left-2.5 z-50 mb-1.5 max-h-56 overflow-y-auto rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
        >
          {candidates.map((item, idx) => (
            <button
              key={item.id}
              type="button"
              role="option"
              aria-selected={idx === activeIndex}
              onMouseEnter={() => setActiveIndex(idx)}
              onMouseDown={(e) => {
                e.preventDefault();
                selectCandidate(idx);
              }}
              className={cn(
                'mention-option flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors cursor-pointer',
                idx === activeIndex
                  ? 'bg-primary/12 text-foreground'
                  : 'hover:bg-accent text-foreground'
              )}
            >
              <span
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[10px] font-semibold text-white"
                style={{
                  backgroundColor: item.isSpecial
                    ? 'var(--primary)'
                    : avatarColor(item.id || item.display),
                }}
              >
                {item.isSpecial ? '@' : avatarInitials(item.display)}
              </span>

              <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
                <span className="truncate font-medium">{item.display}</span>
                {item.handle && item.handle.toLowerCase() !== item.display.toLowerCase() ? (
                  <span className="truncate text-[11px] text-muted-foreground">
                    {`@${item.handle}`}
                  </span>
                ) : null}
              </span>

              {item.tag ? (
                <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
                  {item.tag}
                </span>
              ) : null}
            </button>
          ))}
        </div>
      ) : null}

      <InputGroup className="rounded-xl bg-background">
        {quote ? (
          <InputGroupAddon align="block-start" className="w-full px-2.5 pt-2 pb-1">
            <Attachment id={quoteBarId} size="xs" className="w-full min-w-0 bg-secondary/55">
              <AttachmentMedia variant="icon">
                <Quote className="text-muted-foreground" />
              </AttachmentMedia>
              <AttachmentContent>
                <AttachmentTitle id={quoteTextId} className="text-[11px] font-medium">
                  {`引用 ${quote.user_name || quote.user_id || 'Unknown'}`}
                </AttachmentTitle>
                <AttachmentDescription className="text-[11px]">
                  {quotePreviewSnippet(quote.text)}
                </AttachmentDescription>
              </AttachmentContent>
              <AttachmentActions>
                <AttachmentAction
                  id={quoteClearBtnId}
                  onClick={onClearQuote}
                  title="取消引用"
                  aria-label="取消引用"
                >
                  <X />
                </AttachmentAction>
              </AttachmentActions>
            </Attachment>
          </InputGroupAddon>
        ) : null}

        <InputGroupTextarea
          id={inputId}
          ref={textareaRef}
          rows={1}
          disabled={disabled}
          value={text}
          placeholder={
            senderLabel
              ? isThread
                ? `以 @${senderLabel} 身份在 Thread 中回复...`
                : `以 @${senderLabel} 身份发送到当前频道...`
              : isThread
                ? '在 Thread 中回复...'
                : '发送消息到当前频道...'
          }
          className="min-h-[38px] max-h-[132px] px-3 py-2 text-[13px]"
          onChange={(e) => {
            const val = e.target.value;
            setText(val);
            resizeTextarea(e.target);
            updateMentionFromCursor(val, e.target.selectionStart ?? val.length);
          }}
          onClick={(e) => {
            const ta = e.currentTarget;
            updateMentionFromCursor(ta.value, ta.selectionStart ?? ta.value.length);
          }}
          onKeyUp={(e) => {
            if (!['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(e.key)) {
              const ta = e.currentTarget;
              updateMentionFromCursor(ta.value, ta.selectionStart ?? ta.value.length);
            }
          }}
          onKeyDown={handleKeyDown}
          onBlur={() => {
            window.setTimeout(() => setMentionMatch(null), 120);
          }}
        />

        <InputGroupAddon
          align="block-end"
          className="justify-between border-t border-border/60 px-2.5 py-1.5"
        >
          <InputGroupText className="text-[11px]">
            {isThread ? 'Enter 回复 / Shift+Enter 换行' : 'Enter 发送 / Shift+Enter 换行'}
          </InputGroupText>
          <InputGroupButton
            id={sendBtnId}
            variant="default"
            size="xs"
            disabled={!text.trim() || sending || disabled}
            onClick={() => {
              setMentionMatch(null);
              void submitMessage();
            }}
            className="rounded-lg px-2.5"
          >
            <span>{isThread ? '回复' : '发送'}</span>
            <ArrowUp />
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
    </div>
  );
}
