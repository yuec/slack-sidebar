import { useState, type ReactNode } from 'react';
import { Copy, LogOut } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { displayChannelTitle } from '@/lib/utils';
import type { SafeIdentity, SlackChannel } from '@/types';

export type LeaveChannelResult = { left: boolean; missingScope?: boolean; error?: string };

interface LeaveChannelBarProps {
  channel: SlackChannel;
  identity: SafeIdentity;
  onLeave: (channel: SlackChannel) => Promise<LeaveChannelResult>;
  // Authorizes the identity again; null when the panel cannot, as for a Bot
  // added by pasting its token.
  onReauth: (() => void) | null;
  onCopy: (text: string, msg: string) => void;
  onClose: () => void;
}

// Asks before the bound identity leaves the open channel. A Bot leaves through
// Slack's API. A person leaves in Slack: their login does not ask for the
// scope that leaving needs.
export function LeaveChannelBar({
  channel,
  identity,
  onLeave,
  onReauth,
  onCopy,
  onClose,
}: LeaveChannelBarProps) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<LeaveChannelResult | null>(null);
  const title = `#${displayChannelTitle(channel)}`;

  async function handleLeave() {
    setBusy(true);
    try {
      setResult(await onLeave(channel));
    } finally {
      setBusy(false);
    }
  }

  let body: ReactNode;
  let actions: ReactNode;
  if (identity.kind !== 'bot') {
    body = (
      <>
        {`真人账号要在 Slack 里退出：在 ${title} 里发送 `}
        <code className="msg-inline-code">/leave</code>
        {'。'}
      </>
    );
    actions = (
      <>
        <Button size="xs" variant="outline" onClick={() => onCopy('/leave', '已复制 /leave')}>
          <Copy className="h-3 w-3" />
          <span>复制</span>
        </Button>
        <Button size="xs" variant="ghost" onClick={onClose}>
          关闭
        </Button>
      </>
    );
  } else if (result?.missingScope) {
    body = onReauth
      ? '退出频道需要新的权限。重新授权一次，再点退出。'
      : '这个 Bot 没有退出频道的权限。在它的 Slack App 后台 OAuth & Permissions 加上 channels:manage 和 groups:write，重新安装后在设置里换上新 Token。';
    actions = onReauth ? (
      <>
        <Button
          size="xs"
          onClick={() => {
            onReauth();
            onClose();
          }}
        >
          重新授权
        </Button>
        <Button size="xs" variant="ghost" onClick={onClose}>
          取消
        </Button>
      </>
    ) : (
      <Button size="xs" variant="ghost" onClick={onClose}>
        关闭
      </Button>
    );
  } else {
    body = result?.error ? (
      <span className="text-destructive">{result.error}</span>
    ) : (
      `退出 ${title}？@${identity.name} 会离开这个频道，之后不再收到这里的消息。`
    );
    actions = (
      <>
        <Button
          id="btn-leave-channel-confirm"
          size="xs"
          variant="destructive"
          disabled={busy}
          onClick={() => void handleLeave()}
        >
          <LogOut className="h-3 w-3" />
          <span>{busy ? '正在退出...' : '退出频道'}</span>
        </Button>
        <Button size="xs" variant="ghost" disabled={busy} onClick={onClose}>
          取消
        </Button>
      </>
    );
  }

  return (
    <div
      id="leave-channel-bar"
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/60 px-3 py-2"
    >
      <p className="min-w-0 flex-1 text-[11px] leading-relaxed text-foreground">{body}</p>
      <div className="flex shrink-0 items-center gap-1">{actions}</div>
    </div>
  );
}
