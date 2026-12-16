import { useState } from 'react';
import { ExternalLink, KeyRound, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import { classifySlackToken } from '../../client/panel-client';
import type { SafeIdentity } from '@/types';

type ScopeGap = NonNullable<SafeIdentity['scopeGap']>;

// How the bound identity gets a permission it lacks: through OAuth again, or,
// for a Bot added by its token, through its Slack app.
export type GrantAccess = { kind: 'reauth' | 'scopes'; run: () => void };
export const GRANT_LABEL: Record<GrantAccess['kind'], string> = { reauth: '重新授权', scopes: '补上权限' };

export interface BotScopeActions {
  // Has the manager app install the Bot's app again, and opens the page to
  // allow it on. byHand opens the app's own page for the person to install it.
  onPrepare: (byHand?: boolean) => Promise<void>;
  onCheck: () => Promise<void>;
  onOpenPage: (url: string) => void;
  // Opens the page with the configuration tokens; saving one goes on from there.
  onGetConfigToken: () => void;
  onSaveConfigToken: (token: string) => Promise<void>;
  onPasteToken: (token: string) => Promise<void>;
}

interface BotScopeNoticeProps extends BotScopeActions {
  gap: ScopeGap;
  className?: string;
  onClose?: () => void;
}

// What adopting the app means, told before it happens: Slack never undoes it.
const ADOPT_NOTE = '接管不能撤销。归管理应用管的 Bot 共用 Slack 的请求限额。';

// One secret on one line, sent with its button and then cleared.
function TokenField({
  id,
  placeholder,
  label,
  isValid,
  onSubmit,
}: {
  id: string;
  placeholder: string;
  label: string;
  isValid: (token: string) => boolean;
  onSubmit: (token: string) => Promise<void>;
}) {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <div className="flex items-center gap-1.5">
      <Input
        id={`inp-${id}`}
        type="password"
        value={token}
        onChange={(e) => setToken(e.target.value)}
        placeholder={placeholder}
      />
      <Button
        id={`btn-${id}`}
        size="xs"
        variant="outline"
        disabled={busy || !isValid(token)}
        onClick={() => {
          setBusy(true);
          void onSubmit(token.trim())
            .then(() => setToken(''))
            .finally(() => setBusy(false));
        }}
      >
        {label}
      </Button>
    </div>
  );
}

// What a Bot added by its token cannot do yet, and the one thing left to the
// person. Slack counts a new permission once the app is installed again: the
// manager app does that after one Allow, and the panel watches for it.
export function BotScopeNotice({
  gap,
  className,
  onPrepare,
  onCheck,
  onOpenPage,
  onGetConfigToken,
  onSaveConfigToken,
  onPasteToken,
  onClose,
}: BotScopeNoticeProps) {
  const [busy, setBusy] = useState(false);

  async function run(work: () => Promise<void>) {
    setBusy(true);
    try {
      await work();
    } finally {
      setBusy(false);
    }
  }

  // The person installs the app on its own page.
  const isByHand = gap.step === 'reinstall' || gap.step === 'manual';
  const isWaiting = isByHand || gap.step === 'allow';

  return (
    <div
      id="bot-scope-notice"
      className={cn(
        'space-y-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-[11px] leading-relaxed text-foreground',
        className
      )}
    >
      <p className="font-medium">{`这个 Bot 还不能${gap.uses.join('、')}`}</p>
      {gap.note ? <p>{gap.note}</p> : null}
      {gap.step === 'found' ? (
        <>
          <p className="text-muted-foreground">
            其他功能照常能用。插件会用一个管理应用接管它的 Slack 应用，再替你重新安装。第一次要在 Slack 点一次 Allow。
          </p>
          <p className="text-muted-foreground">{ADOPT_NOTE}</p>
        </>
      ) : gap.step === 'allow' ? (
        <>
          <p>在打开的页面点 Allow，剩下的由插件完成，这里会自动检测。以后给别的 Bot 补权限，不用再点 Allow。</p>
          <p className="text-muted-foreground">{ADOPT_NOTE}</p>
        </>
      ) : gap.step === 'token' ? (
        <p>
          打开 Slack 应用页面，在底部 Your App Configuration Tokens 点 Generate Token，把 Refresh Token 粘贴到这里。
        </p>
      ) : gap.step === 'reinstall' ? (
        <p>权限已经加到它的 Slack 应用。在打开的页面点 Reinstall to Workspace 并同意，这里会自动检测。</p>
      ) : (
        <p>
          {'在打开的页面找到 Bot Token Scopes，加上 '}
          {gap.missing.map((scope) => (
            <code key={scope} className="msg-inline-code mr-1">
              {scope}
            </code>
          ))}
          {'，再点 Reinstall to Workspace。这里会自动检测。'}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-1.5">
        {isByHand ? (
          <Button id="btn-scope-page" size="xs" onClick={() => onOpenPage(gap.pageUrl)}>
            <ExternalLink className="h-3 w-3" />
            <span>打开应用页面</span>
          </Button>
        ) : gap.step === 'token' ? (
          <Button id="btn-scope-config" size="xs" onClick={onGetConfigToken}>
            <ExternalLink className="h-3 w-3" />
            <span>打开 Slack 应用页面</span>
          </Button>
        ) : (
          <Button id="btn-scope-prepare" size="xs" disabled={busy} onClick={() => void run(() => onPrepare())}>
            <KeyRound className="h-3 w-3" />
            <span>{busy ? '正在补权限...' : gap.step === 'allow' ? '重新打开授权页' : '补上权限'}</span>
          </Button>
        )}
        {isWaiting ? (
          <Button id="btn-scope-check" size="xs" variant="outline" disabled={busy} onClick={() => void run(onCheck)}>
            <RefreshCw className={cn('h-3 w-3', busy && 'animate-spin')} />
            <span>立即检测</span>
          </Button>
        ) : null}
        <Button
          id={isByHand ? 'btn-scope-by-plugin' : 'btn-scope-by-hand'}
          size="xs"
          variant="ghost"
          disabled={busy}
          onClick={() => void run(() => onPrepare(!isByHand))}
        >
          {isByHand ? '让插件重装' : '不接管，自己重装'}
        </Button>
        {onClose ? (
          <Button size="xs" variant="ghost" onClick={onClose}>
            关闭
          </Button>
        ) : null}
      </div>

      {gap.step === 'token' ? (
        <TokenField
          id="scope-config-token"
          placeholder="xoxe-1-..."
          label="保存并继续"
          isValid={(token) => ['refresh', 'access'].includes(classifySlackToken(token))}
          onSubmit={onSaveConfigToken}
        />
      ) : null}
      {isByHand ? (
        <div className="space-y-1">
          <p className="text-muted-foreground">
            装完还没检测到，就把页面上的 Bot User OAuth Token 粘贴到这里：
          </p>
          <TokenField
            id="scope-token"
            placeholder="xoxb-..."
            label="更新"
            isValid={(token) => classifySlackToken(token) === 'bot'}
            onSubmit={onPasteToken}
          />
        </div>
      ) : null}
    </div>
  );
}
