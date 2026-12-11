import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';
import type { QuoteItem, SafeConfig, SelfIdentity, SlackChannel, SlackMessage } from '../types';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

const AVATAR_PALETTE = [
  '#4f46e5',
  '#0d9488',
  '#d97706',
  '#db2777',
  '#2563eb',
  '#059669',
  '#7c3aed',
  '#dc2626',
  '#0284c7',
  '#9333ea',
];

export function avatarColor(seed?: string): string {
  const str = String(seed || 'U');
  let hash = 0;
  for (let i = 0; i < str.length; i += 1) {
    hash = (hash * 31 + str.charCodeAt(i)) | 0;
  }
  return AVATAR_PALETTE[Math.abs(hash) % AVATAR_PALETTE.length];
}

export function avatarInitials(name?: string): string {
  const clean = String(name || '?').trim();
  if (!clean) return '?';
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }
  if (/^[\u4e00-\u9fa5]/.test(clean)) {
    return clean.slice(0, 2);
  }
  return clean.slice(0, 2).toUpperCase();
}

export function dayKey(ts?: string): string {
  const sec = Number(String(ts || '').split('.')[0]);
  if (!Number.isFinite(sec) || sec <= 0) return '';
  const d = new Date(sec * 1000);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

export function formatDateDivider(ts?: string): string {
  const sec = Number(String(ts || '').split('.')[0]);
  if (!Number.isFinite(sec) || sec <= 0) return '';
  const d = new Date(sec * 1000);
  const now = new Date();
  const todayStr = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`;
  const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const yestStr = `${yest.getFullYear()}-${yest.getMonth()}-${yest.getDate()}`;
  const key = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  if (key === todayStr) return '今天';
  if (key === yestStr) return '昨天';
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

export function formatTs(ts?: string): string {
  const sec = Number(String(ts || '').split('.')[0]);
  if (!Number.isFinite(sec) || sec <= 0) return '';
  return new Date(sec * 1000).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function channelGlyph(kind?: string): string {
  if (kind === 'im') return '@';
  if (kind === 'mpim') return '◈';
  if (kind === 'private_channel') return '●';
  return '#';
}

export function displayChannelTitle(ch?: SlackChannel | null): string {
  if (!ch) return '未选择频道';
  if (ch.kind === 'im') return String(ch.name || '').replace(/^DM:\s*/i, '');
  return ch.name || ch.id;
}

export function decodeSlackEntities(str: string): string {
  return String(str || '').replace(/&(amp|lt|gt);/g, (m, entity) => {
    if (entity === 'amp') return '&';
    if (entity === 'lt') return '<';
    if (entity === 'gt') return '>';
    return m;
  });
}

export function buildTranscript(
  channel: SlackChannel | null | undefined,
  messages: SlackMessage[],
  limit = 25
): string {
  const chName = channel?.name || channel?.id || 'Slack';
  const slice = (messages || []).slice(-limit);
  const lines = slice.map((m) => `[${formatTs(m.ts)}] ${m.user_name || m.user_id || 'Unknown'}: ${m.text}`);
  return `Slack (${chName}, ${channel?.id || ''}):\n${lines.join('\n')}`;
}

export function shouldCompactGroup(prev: SlackMessage | null, curr: SlackMessage | null): boolean {
  if (!prev || !curr) return false;
  if ((prev.reply_count || 0) > 0) return false;
  if (dayKey(prev.ts) !== dayKey(curr.ts)) return false;
  const prevAuthor = prev.user_id || prev.user_name || '';
  const currAuthor = curr.user_id || curr.user_name || '';
  if (!prevAuthor || prevAuthor !== currAuthor) return false;
  const diff = Number(String(curr.ts).split('.')[0]) - Number(String(prev.ts).split('.')[0]);
  return Number.isFinite(diff) && diff >= 0 && diff <= 300;
}

export function isOwnMessage(m: SlackMessage | null | undefined, selfIdentity: SelfIdentity | null | undefined): boolean {
  if (!m) return false;
  if (selfIdentity?.userId || selfIdentity?.botId) {
    return Boolean(
      (selfIdentity.userId && m.user_id === selfIdentity.userId) ||
        (selfIdentity.botId && m.user_id === selfIdentity.botId)
    );
  }
  return m.source === 'sent';
}

export function quotePreviewSnippet(text?: string): string {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  if (!flat) return '(empty message)';
  return flat.length > 72 ? `${flat.slice(0, 69)}...` : flat;
}

export function buildQuotedPayload(quote: QuoteItem | null, replyText: string): string {
  const body = String(replyText || '').trim();
  if (!quote) return body;
  const author = quote.user_name || quote.user_id || 'Unknown';
  const rawLines = String(quote.text || '')
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0);
  let joined = rawLines.slice(0, 3).join('\n');
  if (joined.length > 240) {
    joined = `${joined.slice(0, 237)}...`;
  } else if (rawLines.length > 3) {
    joined = `${joined}\n...`;
  }
  if (!joined) joined = '(empty message)';
  const quotedLines = joined.split('\n').map((l) => `> ${l}`);
  return `> *${author}*：\n${quotedLines.join('\n')}\n\n${body}`;
}

export function readConfigValueByKey(cfg: SafeConfig | null | undefined, key: string): string {
  if (!cfg) return '';
  if (key === 'identities') {
    const count = Array.isArray(cfg.identities) ? cfg.identities.length : 0;
    return `${count} 个身份`;
  }
  if (key === 'appFactory') {
    return cfg.appFactory?.configured ? '已配置' : '未配置';
  }
  if (key === 'listenScope') {
    return '按身份配置';
  }
  if (key === 'wakeup.maxAutomatedHops') {
    return '按身份配置 (默认 10)';
  }
  if (key === 'userToken') return cfg.hasUserToken ? cfg.userTokenMasked || '已配置' : '未配置';
  if (key === 'refreshToken') return cfg.hasRefreshToken ? cfg.refreshTokenMasked || '已配置' : '未配置';
  if (key === 'tokenExpiresAt') {
    return cfg.tokenExpiresAt ? new Date(cfg.tokenExpiresAt).toLocaleString() : '无';
  }
  if (key.startsWith('wakeup.')) {
    const sub = key.slice('wakeup.'.length) as keyof SafeConfig['wakeup'];
    const val = cfg.wakeup?.[sub];
    return Array.isArray(val) ? val.join(', ') : String(val ?? '');
  }
  const topVal = (cfg as unknown as Record<string, unknown>)[key];
  return String(topVal ?? '');
}

export function scrollMessageIntoCenter(containerId: string, msgTs: string): void {
  const container = document.getElementById(containerId);
  if (!container || !msgTs) return;
  const nodes = container.querySelectorAll('[data-msg-ts]');
  let target: HTMLElement | null = null;
  for (const node of nodes) {
    if (node.getAttribute('data-msg-ts') === msgTs) {
      target = node as HTMLElement;
      break;
    }
  }
  if (!target) return;
  const containerRect = container.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  const nextTop =
    container.scrollTop +
    (targetRect.top - containerRect.top) -
    Math.max(0, (container.clientHeight - targetRect.height) / 2);
  container.scrollTop = Math.max(0, nextTop);
}

export function scrollChildIntoNearest(
  container: HTMLElement | null,
  child: HTMLElement | undefined | null
): void {
  if (!container || !child) return;
  const containerRect = container.getBoundingClientRect();
  const childRect = child.getBoundingClientRect();
  if (childRect.top < containerRect.top) {
    container.scrollTop = Math.max(0, container.scrollTop - (containerRect.top - childRect.top));
  } else if (childRect.bottom > containerRect.bottom) {
    container.scrollTop = container.scrollTop + (childRect.bottom - containerRect.bottom);
  }
}
