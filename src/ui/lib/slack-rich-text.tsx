import type { ReactNode } from 'react';
import type { SelfIdentity } from '../types';
import { cn, decodeSlackEntities } from './utils';

interface SlackRichTextProps {
  text: string;
  selfIdentity?: SelfIdentity | null;
  highlightQuery?: string;
  onOpenLink?: (href: string) => void;
}

const INLINE_TOKEN_RE =
  /`([^`\n]+)`|<(https?:\/\/[^|>\s]+)\|([^>]+)>|<(https?:\/\/[^>\s]+)>|<#[A-Z0-9_]+\|([^>]+)>|(https?:\/\/[^\s<>()]+)|(?<![A-Za-z0-9_])\*([^*\n]+?)\*(?![A-Za-z0-9_])|(?<![A-Za-z0-9_])_([^_\n]+?)_(?![A-Za-z0-9_])|(?<![A-Za-z0-9_])~([^~\n]+?)~(?![A-Za-z0-9_])|(?<![\w.@])@([A-Za-z0-9._\-\u4e00-\u9fa5]+)/g;

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function renderHighlightedText(str: string, query: string, keyPrefix: string): ReactNode {
  const cleanQ = query.trim();
  if (!cleanQ || !str) return str;
  const re = new RegExp(`(${escapeRegExp(cleanQ)})`, 'gi');
  const parts = str.split(re);
  if (parts.length <= 1) return str;
  return parts.map((part, idx) => {
    if (!part) return null;
    if (idx % 2 === 1) {
      return (
        <span
          key={`${keyPrefix}-hl-${idx}`}
          className="msg-search-highlight"
        >
          {part}
        </span>
      );
    }
    return part;
  });
}

function renderInlineLine(
  line: string,
  selfHandles: Set<string>,
  keyPrefix: string,
  highlightQuery: string,
  onOpenLink?: (href: string) => void
): ReactNode[] {
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let tokenIdx = 0;

  for (const match of line.matchAll(INLINE_TOKEN_RE)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      nodes.push(
        renderHighlightedText(
          decodeSlackEntities(line.slice(lastIndex, idx)),
          highlightQuery,
          `${keyPrefix}-txt-${tokenIdx}`
        )
      );
    }
    const key = `${keyPrefix}-${tokenIdx++}`;

    if (match[1] !== undefined) {
      nodes.push(
        <code key={key} className="msg-inline-code">
          {renderHighlightedText(decodeSlackEntities(match[1]), highlightQuery, key)}
        </code>
      );
    } else if (match[2] !== undefined) {
      const href = match[2];
      nodes.push(
        <a
          key={key}
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="text-[var(--slack-link)] underline-offset-2 hover:underline break-all"
          onClick={(e) => {
            if (onOpenLink) {
              e.preventDefault();
              onOpenLink(href);
            }
          }}
        >
          {renderHighlightedText(decodeSlackEntities(match[3]), highlightQuery, key)}
        </a>
      );
    } else if (match[4] !== undefined || match[6] !== undefined) {
      const href = match[4] ?? match[6];
      nodes.push(
        <a
          key={key}
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="text-[var(--slack-link)] underline-offset-2 hover:underline break-all"
          onClick={(e) => {
            if (onOpenLink) {
              e.preventDefault();
              onOpenLink(href);
            }
          }}
        >
          {renderHighlightedText(href, highlightQuery, key)}
        </a>
      );
    } else if (match[5] !== undefined) {
      nodes.push(
        <span key={key} className="msg-mention">
          {renderHighlightedText(`#${decodeSlackEntities(match[5])}`, highlightQuery, key)}
        </span>
      );
    } else if (match[7] !== undefined) {
      nodes.push(
        <strong key={key}>
          {renderHighlightedText(decodeSlackEntities(match[7]), highlightQuery, key)}
        </strong>
      );
    } else if (match[8] !== undefined) {
      nodes.push(
        <em key={key}>
          {renderHighlightedText(decodeSlackEntities(match[8]), highlightQuery, key)}
        </em>
      );
    } else if (match[9] !== undefined) {
      nodes.push(
        <del key={key}>
          {renderHighlightedText(decodeSlackEntities(match[9]), highlightQuery, key)}
        </del>
      );
    } else if (match[10] !== undefined) {
      const handle = match[10];
      const lower = handle.toLowerCase();
      const isSelf =
        selfHandles.has(lower) ||
        lower === 'here' ||
        lower === 'channel' ||
        lower === 'everyone';
      nodes.push(
        <span key={key} className={cn('msg-mention', isSelf && 'msg-mention-self')}>
          {renderHighlightedText(`@${handle}`, highlightQuery, key)}
        </span>
      );
    }

    lastIndex = idx + match[0].length;
  }

  if (lastIndex < line.length) {
    nodes.push(
      renderHighlightedText(
        decodeSlackEntities(line.slice(lastIndex)),
        highlightQuery,
        `${keyPrefix}-tail`
      )
    );
  }

  return nodes;
}

export function SlackRichText({
  text,
  selfIdentity,
  highlightQuery = '',
  onOpenLink,
}: SlackRichTextProps) {
  const selfHandles = new Set<string>(['you']);
  if (selfIdentity) {
    for (const k of [selfIdentity.name, selfIdentity.displayName, selfIdentity.realName]) {
      const clean = String(k || '').trim().toLowerCase();
      if (clean) selfHandles.add(clean);
    }
  }

  const raw = String(text || '');
  const parts = raw.split(/(```[\s\S]*?```)/g);
  const cleanHighlight = highlightQuery.trim();

  return (
    <div className="text-[13px] leading-[1.48] break-words">
      {parts.map((part, partIdx) => {
        if (!part) return null;
        if (part.startsWith('```') && part.endsWith('```') && part.length >= 6) {
          let inner = part.slice(3, -3);
          inner = inner.replace(/^[a-zA-Z0-9_-]+\n/, '');
          inner = inner.replace(/^\n/, '').replace(/\n$/, '');
          return (
            <pre key={`code-${partIdx}`} className="msg-code-block">
              <code>
                {renderHighlightedText(decodeSlackEntities(inner), cleanHighlight, `cb-${partIdx}`)}
              </code>
            </pre>
          );
        }

        const lines = part.split('\n');
        return lines.map((ln, lineIdx) => {
          const key = `p-${partIdx}-l-${lineIdx}`;
          const quoteMatch = ln.match(/^(?:&gt;|>)\s?(.*)$/);
          if (quoteMatch) {
            return (
              <div
                key={key}
                className="my-0.5 border-l-[3px] border-primary/50 pl-2.5 text-muted-foreground"
              >
                {renderInlineLine(quoteMatch[1], selfHandles, key, cleanHighlight, onOpenLink)}
              </div>
            );
          }

          return (
            <span key={key}>
              {renderInlineLine(ln, selfHandles, key, cleanHighlight, onOpenLink)}
              {lineIdx < lines.length - 1 ? <br /> : null}
            </span>
          );
        });
      })}
    </div>
  );
}
