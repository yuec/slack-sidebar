import { useEffect, useRef } from 'react';
import { ChevronDown, ChevronUp, Globe, History, LoaderCircle, Search, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group';
import { cn } from '@/lib/utils';

interface MessageSearchBarProps {
  open: boolean;
  query: string;
  scope: 'channel' | 'workspace';
  filterOnly: boolean;
  useSlackApi: boolean;
  canUseSlackApi: boolean;
  searching: boolean;
  matchCount: number;
  activeMatchIdx: number;
  extraChannelHitsCount: number;
  showExtraChannelHits: boolean;
  focusSignal: number;
  onQueryChange: (q: string) => void;
  onScopeChange: (scope: 'channel' | 'workspace') => void;
  onToggleFilterOnly: () => void;
  onToggleUseSlackApi: () => void;
  onToggleExtraHits: () => void;
  onPrevMatch: () => void;
  onNextMatch: () => void;
  onClose: () => void;
}

export function MessageSearchBar({
  open,
  query,
  scope,
  filterOnly,
  useSlackApi,
  canUseSlackApi,
  searching,
  matchCount,
  activeMatchIdx,
  extraChannelHitsCount,
  showExtraChannelHits,
  focusSignal,
  onQueryChange,
  onScopeChange,
  onToggleFilterOnly,
  onToggleUseSlackApi,
  onToggleExtraHits,
  onPrevMatch,
  onNextMatch,
  onClose,
}: MessageSearchBarProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);

  useEffect(() => {
    const inp = inputRef.current;
    if (!inp) return;
    const onCompositionStart = () => {
      composingRef.current = true;
    };
    const onCompositionEnd = () => {
      composingRef.current = false;
      lastCompositionEndAtRef.current = Date.now();
    };
    inp.addEventListener('compositionstart', onCompositionStart);
    inp.addEventListener('compositionend', onCompositionEnd);
    return () => {
      inp.removeEventListener('compositionstart', onCompositionStart);
      inp.removeEventListener('compositionend', onCompositionEnd);
    };
  }, [open]);

  useEffect(() => {
    if (open && focusSignal > 0) {
      requestAnimationFrame(() => {
        inputRef.current?.focus({ preventScroll: true });
        inputRef.current?.select();
      });
    }
  }, [open, focusSignal]);

  if (!open) return null;

  const hasQuery = query.trim().length > 0;
  const inChannelStream = scope === 'channel' && !showExtraChannelHits;

  let countText = '';
  if (hasQuery) {
    if (inChannelStream) {
      countText = matchCount > 0 ? `${activeMatchIdx + 1}/${matchCount}` : '0 条';
    } else {
      countText = searching ? '搜索中...' : `${matchCount} 条`;
    }
  }

  return (
    <div
      id="msg-search-bar"
      className="shrink-0 space-y-1.5 border-b border-border bg-secondary/45 px-2.5 py-2"
    >
      <div className="flex items-center gap-1.5">
        <InputGroup className="h-8 flex-1 bg-background">
          <InputGroupAddon align="inline-start" className="pl-2.5">
            {searching ? (
              <LoaderCircle className="h-3.5 w-3.5 animate-spin text-muted-foreground" />
            ) : (
              <Search className="h-3.5 w-3.5 text-muted-foreground" />
            )}
          </InputGroupAddon>
          <InputGroupInput
            id="msg-search-input"
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            onKeyDown={(e) => {
              const native = e.nativeEvent;
              const isIme =
                Boolean(native?.isComposing) ||
                native?.keyCode === 229 ||
                composingRef.current ||
                (e.key === 'Enter' && Date.now() - lastCompositionEndAtRef.current < 120);
              if (isIme) return;
              if (e.key === 'Escape') {
                e.preventDefault();
                onClose();
                return;
              }
              if (e.key === 'Enter' && inChannelStream && matchCount > 0) {
                e.preventDefault();
                if (e.shiftKey) onPrevMatch();
                else onNextMatch();
              }
            }}
            placeholder={
              scope === 'channel'
                ? '搜索当前频道消息或发送人 (Enter 下一个)...'
                : '搜索全部频道、私信与线程回复...'
            }
            className="h-8 px-1.5 text-xs"
          />

          {countText ? (
            <InputGroupAddon align="inline-end" className="gap-1 pr-1.5">
              <span
                id="msg-search-count"
                className="text-[11px] font-medium whitespace-nowrap text-muted-foreground"
              >
                {countText}
              </span>
              {hasQuery ? (
                <InputGroupButton
                  variant="ghost"
                  size="icon-xs"
                  aria-label="清空搜索"
                  title="清空"
                  onClick={() => {
                    onQueryChange('');
                    inputRef.current?.focus({ preventScroll: true });
                  }}
                >
                  <X />
                </InputGroupButton>
              ) : null}
            </InputGroupAddon>
          ) : null}
        </InputGroup>

        {inChannelStream ? (
          <div className="flex shrink-0 items-center gap-0.5">
            <Button
              id="btn-msg-search-prev"
              variant="outline"
              size="icon-sm"
              disabled={!hasQuery || matchCount === 0}
              onClick={onPrevMatch}
              title="上一条匹配 (Shift+Enter)"
              aria-label="上一条匹配"
            >
              <ChevronUp className="h-3.5 w-3.5" />
            </Button>
            <Button
              id="btn-msg-search-next"
              variant="outline"
              size="icon-sm"
              disabled={!hasQuery || matchCount === 0}
              onClick={onNextMatch}
              title="下一条匹配 (Enter)"
              aria-label="下一条匹配"
            >
              <ChevronDown className="h-3.5 w-3.5" />
            </Button>
          </div>
        ) : null}

        <Button
          id="btn-msg-search-close"
          variant="ghost"
          size="icon-sm"
          onClick={onClose}
          title="关闭搜索 (Esc)"
          aria-label="关闭搜索"
        >
          <X className="h-3.5 w-3.5" />
        </Button>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-1.5 text-[11px]">
        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            onClick={() => onScopeChange('channel')}
            className={cn(
              'rounded-full border px-2 py-0.5 font-medium transition-colors cursor-pointer',
              scope === 'channel'
                ? 'border-primary/30 bg-primary/12 text-primary'
                : 'border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground'
            )}
          >
            当前频道
          </button>
          <button
            type="button"
            onClick={() => onScopeChange('workspace')}
            className={cn(
              'rounded-full border px-2 py-0.5 font-medium transition-colors cursor-pointer',
              scope === 'workspace'
                ? 'border-primary/30 bg-primary/12 text-primary'
                : 'border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground'
            )}
          >
            全部频道
          </button>

          {scope === 'channel' && !showExtraChannelHits ? (
            <button
              type="button"
              onClick={onToggleFilterOnly}
              className={cn(
                'rounded-full border px-2 py-0.5 font-medium transition-colors cursor-pointer',
                filterOnly
                  ? 'msg-search-filter-active'
                  : 'border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground'
              )}
            >
              仅看命中
            </button>
          ) : null}

          {scope === 'workspace' && canUseSlackApi ? (
            <button
              type="button"
              onClick={onToggleUseSlackApi}
              className={cn(
                'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-medium transition-colors cursor-pointer',
                useSlackApi
                  ? 'border-primary/30 bg-primary/12 text-primary'
                  : 'border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground'
              )}
            >
              <Globe className="h-3 w-3" />
              <span>Slack 远端搜索</span>
            </button>
          ) : null}
        </div>

        {scope === 'channel' && hasQuery && (extraChannelHitsCount > 0 || showExtraChannelHits) ? (
          <button
            type="button"
            onClick={onToggleExtraHits}
            className={cn(
              'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-medium transition-colors cursor-pointer',
              showExtraChannelHits
                ? 'border-primary/30 bg-primary/12 text-primary'
                : 'border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground'
            )}
          >
            <History className="h-3 w-3" />
            <span>
              {showExtraChannelHits
                ? '返回当前消息流'
                : `另有 ${extraChannelHitsCount} 条线程或历史命中`}
            </span>
          </button>
        ) : null}
      </div>
    </div>
  );
}
