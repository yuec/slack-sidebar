import { useState, type ReactNode } from 'react';
import {
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
  LogIn,
  Settings,
  Trash2,
  Wand2,
} from 'lucide-react';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { avatarColor, avatarInitials, cn } from '@/lib/utils';
import type {
  HostCapabilities,
  OAuthStatus,
  SafeAppFactory,
  SafeIdentity,
  SidecarHealth,
} from '@/types';
import { classifySlackToken, isOAuthPending } from '../../client/panel-client';

interface IdentityOnboardingProps {
  identities: SafeIdentity[];
  currentThreadId: string;
  threadAdapter: string;
  useSystemBrowser: boolean;
  appFactory: SafeAppFactory | null;
  oauthStatus: OAuthStatus | null;
  sidecar: SidecarHealth | null;
  capabilities: HostCapabilities;
  autoHandshake: boolean;
  onToggleAutoHandshake: (next: boolean) => void;
  onBindIdentity: (identityId: string, force?: boolean) => Promise<void>;
  onRemoveIdentity: (identityId: string) => Promise<void>;
  onSaveAppFactory: (payload: {
    configToken?: string;
    configRefreshToken?: string;
    clear?: boolean;
  }) => Promise<void>;
  onCreateBotViaFactory: (
    name: string,
    allowDuplicate?: boolean
  ) => Promise<{ duplicate?: boolean; existingIdentity?: SafeIdentity | null } | void>;
  onGetBotManifest: (name: string) => Promise<{ yaml: string; createAppUrl: string } | undefined>;
  onAddBotToken: (name: string, botToken: string) => Promise<void>;
  onStartUserOAuth: () => Promise<void>;
  onReopenOAuthUrl: (url: string) => void;
  onCopyText: (text: string, msg?: string) => void;
  onCancelOAuth: () => Promise<void>;
  onOpenExternalUrl: (url: string) => void;
  onOpenSettings: () => void;
}

// Step 2: create a Bot, or bring in an identity that exists.
type AddMode = 'create' | 'import';

const ROLE_PRESETS = ['PM', 'Lead', 'Coder'] as const;

const RESERVED_BOT_USERNAMES = new Set(['slack', 'slackbot', 'channel', 'here', 'everyone']);

const normalizeBotNameKey = (value: string) => value.trim().replace(/^@+/, '').toLowerCase();

function validateNewBotEnglishName(raw: string): { ok: boolean; name: string; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, name: '', error: '请输入 Bot 英文名称（例如 PM、Lead、Coder）。' };
  }
  if (trimmed.length < 2 || trimmed.length > 35) {
    return { ok: false, name: trimmed, error: 'Bot 名称长度需在 2 到 35 个字符之间。' };
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9 _.-]*[A-Za-z0-9]$/.test(trimmed)) {
    return {
      ok: false,
      name: trimmed,
      error: '仅支持英文字母、数字、空格、-、_ 和 .，且首尾必须为字母或数字。',
    };
  }
  if (!/[A-Za-z]/.test(trimmed)) {
    return { ok: false, name: trimmed, error: 'Bot 名称至少包含 1 个英文字母。' };
  }
  const normalizedHandle = trimmed.toLowerCase().replace(/[^a-z0-9._-]/g, '');
  const compact = trimmed.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (RESERVED_BOT_USERNAMES.has(normalizedHandle) || RESERVED_BOT_USERNAMES.has(compact)) {
    return { ok: false, name: trimmed, error: `「${trimmed}」为 Slack 保留名称，请更换英文名。` };
  }
  return { ok: true, name: trimmed, error: '' };
}

function SectionTitle({ children }: { children: ReactNode }) {
  return <h2 className="text-[11px] font-medium text-muted-foreground">{children}</h2>;
}

function Hint({
  tone = 'muted',
  id,
  children,
}: {
  tone?: 'muted' | 'ok' | 'warn' | 'error';
  id?: string;
  children: ReactNode;
}) {
  return (
    <p
      id={id}
      className={cn(
        'text-[11px] leading-relaxed',
        tone === 'muted' && 'text-muted-foreground',
        tone === 'ok' && 'text-[var(--status-ok)]',
        tone === 'warn' && 'text-[var(--status-warn)]',
        tone === 'error' && 'text-destructive'
      )}
    >
      {children}
    </p>
  );
}

function StepNumber({ n, done = false }: { n: number; done?: boolean }) {
  return (
    <span
      className={cn(
        'inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold',
        done ? 'bg-[var(--status-ok)] text-white' : 'bg-foreground text-background'
      )}
    >
      {done ? <Check className="h-3 w-3" /> : n}
    </span>
  );
}

// One setup step: its number (a check once done), its name, a quiet note on
// the right, and what the step asks for. A step still ahead is drawn dashed.
function StepCard({
  id,
  n,
  title,
  note,
  done = false,
  ahead = false,
  children,
}: {
  id: string;
  n: number;
  title: string;
  note?: string;
  done?: boolean;
  ahead?: boolean;
  children: ReactNode;
}) {
  return (
    <li
      id={id}
      className={cn(
        'space-y-3 rounded-lg border p-3',
        ahead ? 'border-dashed border-border' : 'border-border bg-card'
      )}
    >
      <div className="flex items-center gap-2">
        <StepNumber n={n} done={done} />
        <h2 className={cn('text-xs font-semibold', ahead ? 'text-muted-foreground' : 'text-foreground')}>
          {title}
        </h2>
        {note ? <span className="ml-auto text-[11px] text-muted-foreground">{note}</span> : null}
      </div>
      {children}
    </li>
  );
}

export function IdentityOnboarding({
  identities,
  currentThreadId,
  threadAdapter,
  useSystemBrowser,
  appFactory,
  oauthStatus,
  sidecar,
  capabilities,
  autoHandshake,
  onToggleAutoHandshake,
  onBindIdentity,
  onRemoveIdentity,
  onSaveAppFactory,
  onCreateBotViaFactory,
  onGetBotManifest,
  onAddBotToken,
  onStartUserOAuth,
  onReopenOAuthUrl,
  onCopyText,
  onCancelOAuth,
  onOpenExternalUrl,
  onOpenSettings,
}: IdentityOnboardingProps) {
  const [confirmTakeoverId, setConfirmTakeoverId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  // null follows the pool: import when it holds an identity, create when not.
  const [addModeChoice, setAddModeChoice] = useState<AddMode | null>(null);
  const [factoryAuthToken, setFactoryAuthToken] = useState('');
  const [botName, setBotName] = useState('');
  const [serverDuplicateBot, setServerDuplicateBot] = useState<SafeIdentity | null>(null);
  const [confirmFactoryTakeover, setConfirmFactoryTakeover] = useState(false);

  const [smartToken, setSmartToken] = useState('');

  const [manifestYaml, setManifestYaml] = useState('');
  const [manifestOpen, setManifestOpen] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [userBusy, setUserBusy] = useState(false);

  const hasIdentities = identities.length > 0;
  const oauthWaiting = isOAuthPending(oauthStatus?.status);
  const factoryReady = Boolean(appFactory?.configured);
  const addMode: AddMode = addModeChoice ?? (hasIdentities ? 'import' : 'create');
  const browserName = useSystemBrowser ? '系统默认浏览器' : '浏览器';

  const nameCheck = validateNewBotEnglishName(botName);
  const botNameKey = normalizeBotNameKey(botName);
  const matchedFactoryBot =
    (botNameKey
      ? identities.find((ident) => {
          if (ident.kind !== 'bot') return false;
          const nameKey = normalizeBotNameKey(ident.name);
          const handleKey = normalizeBotNameKey(ident.handle || '');
          return nameKey === botNameKey || handleKey === botNameKey;
        }) || null
      : null) || serverDuplicateBot;

  const trimmedFactoryAuth = factoryAuthToken.trim();
  const factoryAuthKind = !trimmedFactoryAuth ? 'empty' : classifySlackToken(trimmedFactoryAuth);
  const canActivateFactory =
    factoryAuthKind === 'refresh' || factoryAuthKind === 'access' || factoryAuthKind === 'bot';

  const smartTokenIsBot = classifySlackToken(smartToken) === 'bot';

  function selectBotName(nextName: string) {
    setBotName(nextName);
    setServerDuplicateBot(null);
    setConfirmFactoryTakeover(false);
  }

  function needsTakeover(ident: SafeIdentity) {
    if (currentThreadId && ident.target.sessionId) {
      return ident.target?.adapter !== threadAdapter || ident.target.sessionId !== currentThreadId;
    }
    return Boolean(ident.lease?.active);
  }

  async function handleBindClick(ident: SafeIdentity, force = false) {
    if (needsTakeover(ident) && !force) {
      setConfirmTakeoverId(ident.id);
      return;
    }
    setBusyId(ident.id);
    setConfirmTakeoverId(null);
    try {
      await onBindIdentity(ident.id, force);
    } finally {
      setBusyId(null);
    }
  }

  async function handleDeleteClick(identityId: string) {
    if (confirmDeleteId !== identityId) {
      setConfirmDeleteId(identityId);
      return;
    }
    setBusyId(identityId);
    setConfirmDeleteId(null);
    try {
      await onRemoveIdentity(identityId);
    } finally {
      setBusyId(null);
    }
  }

  async function handleCreateViaFactory(allowDuplicate = false) {
    const clean = botName.trim();
    if (!clean) return;
    setActionBusy(true);
    try {
      const res = await onCreateBotViaFactory(clean, allowDuplicate);
      if (res?.duplicate) {
        setServerDuplicateBot(res.existingIdentity || null);
        return;
      }
      setBotName('');
      setServerDuplicateBot(null);
      setConfirmFactoryTakeover(false);
    } finally {
      setActionBusy(false);
    }
  }

  async function handleActivateFactory() {
    const clean = factoryAuthToken.trim();
    const kind = classifySlackToken(clean);
    if (kind === 'invalid') return;
    setActionBusy(true);
    try {
      if (kind === 'bot') {
        await onAddBotToken('', clean);
      } else if (kind === 'refresh') {
        await onSaveAppFactory({ configRefreshToken: clean });
        setAddModeChoice('create');
      } else {
        await onSaveAppFactory({ configToken: clean });
        setAddModeChoice('create');
      }
      setFactoryAuthToken('');
    } finally {
      setActionBusy(false);
    }
  }

  async function handleOpenPrefilledCreate() {
    setActionBusy(true);
    try {
      const name = (nameCheck.ok ? nameCheck.name : botName.trim()) || 'Slack Agent';
      const res = await onGetBotManifest(name);
      if (res?.yaml && res?.createAppUrl) {
        setManifestYaml(res.yaml);
        onCopyText(res.yaml, '已复制 Slack 应用的 YAML 配置');
        onOpenExternalUrl(res.createAppUrl);
      }
    } finally {
      setActionBusy(false);
    }
  }

  async function handleSubmitExistingBotToken() {
    const cleanToken = smartToken.trim();
    if (classifySlackToken(cleanToken) !== 'bot') return;
    setActionBusy(true);
    try {
      await onAddBotToken('', cleanToken);
      setSmartToken('');
    } finally {
      setActionBusy(false);
    }
  }

  async function handleUserLogin() {
    setUserBusy(true);
    try {
      await onStartUserOAuth();
    } finally {
      setUserBusy(false);
    }
  }

  const renderOAuthWaiting = () => {
    if (!oauthWaiting) return null;
    const title =
      oauthStatus?.status === 'exchanging'
        ? '已收到 Slack 回调，正在完成绑定'
        : oauthStatus?.kind === 'bot'
          ? `等待你在浏览器里授权 Bot「${oauthStatus.requestedName || 'Slack Bot'}」`
          : '等待你在浏览器里授权 Slack 账号';
    return (
      <div
        id="onboarding-oauth-waiting"
        className="space-y-2.5 rounded-md border border-primary/25 bg-primary/5 p-3"
      >
        <div className="relative h-0.5 w-full overflow-hidden rounded-full bg-muted">
          <div className="thin-progress-bar h-full w-1/3 rounded-full bg-primary" />
        </div>
        <div className="space-y-0.5">
          <p className="text-xs font-medium text-foreground">{title}</p>
          <Hint>在授权页点 Allow，这里会自动继续。</Hint>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <Button
            variant="outline"
            size="xs"
            onClick={() => oauthStatus?.authorizeUrl && onReopenOAuthUrl(oauthStatus.authorizeUrl)}
          >
            <ExternalLink className="h-3 w-3" />
            <span>重新打开授权页</span>
          </Button>
          <Button
            variant="outline"
            size="xs"
            onClick={() =>
              oauthStatus?.authorizeUrl && onCopyText(oauthStatus.authorizeUrl, '已复制授权链接')
            }
          >
            <Copy className="h-3 w-3" />
            <span>复制链接</span>
          </Button>
          <Button variant="ghost" size="xs" onClick={() => void onCancelOAuth()}>
            取消
          </Button>
        </div>
      </div>
    );
  };

  const renderIdentityRow = (ident: SafeIdentity) => {
    const isBusy = busyId === ident.id;
    const isLeased = needsTakeover(ident);
    const here = currentThreadId && !isLeased && ident.target.sessionId === currentThreadId;
    const confirmingTakeover = confirmTakeoverId === ident.id;
    const confirmingDelete = confirmDeleteId === ident.id;
    const pending = ident.pendingInboxCount || 0;

    return (
      <div key={ident.id} data-identity-id={ident.id} className="px-3 py-2.5">
        <div className="flex items-center gap-2.5">
          <Avatar className="h-8 w-8 shrink-0">
            <AvatarFallback
              className="text-[11px] text-white"
              style={{ backgroundColor: avatarColor(ident.userId || ident.id) }}
            >
              {avatarInitials(ident.name)}
            </AvatarFallback>
          </Avatar>

          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="truncate text-[13px] font-medium text-foreground">
                {`@${ident.name}`}
              </span>
              {pending > 0 ? (
                <span
                  className="shrink-0 rounded-full bg-primary px-1.5 text-[10px] font-medium leading-4 text-primary-foreground"
                  title={`${pending} 条待处理消息`}
                >
                  {pending}
                </span>
              ) : null}
            </div>
            <div className="truncate text-[11px] text-muted-foreground">
              {`${ident.kind === 'bot' ? 'Bot' : '真人账号'}，${ident.teamName || ident.teamId || 'Slack'}，${ident.channelCount || 0} 个频道`}
            </div>
            {isLeased ? (
              <div className="truncate text-[11px] text-[var(--status-warn)]">正在其他对话中使用</div>
            ) : here ? (
              <div className="truncate text-[11px] text-[var(--status-ok)]">已绑定到这个对话</div>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            <Button
              size="sm"
              variant={isLeased ? 'outline' : 'default'}
              disabled={isBusy}
              onClick={() => void handleBindClick(ident, false)}
            >
              {isLeased ? '接管' : '绑定'}
            </Button>
            <Button
              size="icon-sm"
              variant={confirmingDelete ? 'destructive' : 'ghost'}
              className={cn(!confirmingDelete && 'text-muted-foreground')}
              disabled={isBusy}
              title={confirmingDelete ? '再点一次确认删除' : '删除该身份'}
              aria-label="删除身份"
              onClick={() => void handleDeleteClick(ident.id)}
            >
              {confirmingDelete ? <Check className="h-3.5 w-3.5" /> : <Trash2 className="h-3.5 w-3.5" />}
            </Button>
          </div>
        </div>

        {ident.authNotice?.message ? (
          <p className="mt-1.5 pl-[2.625rem] text-[11px] leading-relaxed text-destructive">
            {ident.authNotice.message}
          </p>
        ) : null}

        {confirmingDelete ? (
          <p className="mt-1.5 pl-[2.625rem] text-[11px] text-destructive">
            再点一次删除按钮，会从本机移除这个身份。
          </p>
        ) : null}

        {confirmingTakeover ? (
          <div className="ml-[2.625rem] mt-2 space-y-2 rounded-md bg-muted px-2.5 py-2">
            <p className="text-[11px] leading-relaxed text-foreground">
              接管后，原来的对话会解除绑定，之后的提醒只送到这里。
            </p>
            <div className="flex items-center gap-1.5">
              <Button
                size="xs"
                disabled={isBusy}
                onClick={() => void handleBindClick(ident, true)}
              >
                确认接管
              </Button>
              <Button size="xs" variant="ghost" onClick={() => setConfirmTakeoverId(null)}>
                取消
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    );
  };

  const renderFactorySetup = () => (
    <div className="space-y-3">
      <Hint>
        授权一次 Slack 配置令牌，以后输入英文名就能新建 Bot。只导入已有身份或登录真人账号，可以跳过这一步。
      </Hint>
      <div className="space-y-1.5">
        <Button
          variant="outline"
          size="sm"
          disabled={actionBusy}
          onClick={() => onOpenExternalUrl('https://api.slack.com/apps')}
        >
          <ExternalLink className="h-3.5 w-3.5" />
          <span>打开 Slack 应用页</span>
        </Button>
        <Hint>在页面底部 Your App Configuration Tokens 点 Generate Token，复制 Refresh Token。</Hint>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="inp-factory-auth-token" className="block text-xs">
          粘贴令牌
        </Label>
        <Input
          id="inp-factory-auth-token"
          type="password"
          value={factoryAuthToken}
          onChange={(e) => setFactoryAuthToken(e.target.value)}
          onKeyDown={(e) => {
            if (
              e.key === 'Enter' &&
              (factoryAuthKind === 'refresh' || factoryAuthKind === 'access') &&
              !actionBusy
            ) {
              e.preventDefault();
              void handleActivateFactory();
            }
          }}
          placeholder="xoxe-1-..."
        />
        {factoryAuthKind === 'refresh' || factoryAuthKind === 'access' ? (
          <Hint tone="ok">令牌格式正确。</Hint>
        ) : factoryAuthKind === 'bot' ? (
          <Hint tone="warn">这是一个 Bot Token（xoxb-），可以直接绑定这个 Bot。</Hint>
        ) : factoryAuthKind === 'invalid' ? (
          <Hint tone="warn">请粘贴以 xoxe-1- 开头的 Refresh Token。</Hint>
        ) : null}
      </div>
      <Button
        id="btn-activate-factory"
        className="w-full"
        disabled={actionBusy || !canActivateFactory}
        onClick={() => void handleActivateFactory()}
      >
        {actionBusy ? '正在校验...' : factoryAuthKind === 'bot' ? '直接绑定该 Bot' : '保存令牌'}
      </Button>
    </div>
  );

  // Step 1 once done: the masked token, and a way to change it.
  const renderFactoryDone = () => (
    <div className="flex items-center justify-between gap-2">
      <span className="min-w-0 truncate text-[11px] text-muted-foreground">
        {`已授权，配置令牌 ${appFactory?.refreshTokenMasked || appFactory?.configTokenMasked || ''}`}
      </span>
      <Button
        id="btn-factory-change"
        variant="ghost"
        size="xs"
        className="text-muted-foreground"
        disabled={actionBusy}
        onClick={() => void onSaveAppFactory({ clear: true })}
      >
        更换
      </Button>
    </div>
  );

  const renderFactoryCreate = () => (
    <div className="space-y-3">
      {appFactory?.authNotice?.message ? (
        <div className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive">
          {appFactory.authNotice.message}
        </div>
      ) : null}

      <div className="space-y-1.5">
        <Label htmlFor="inp-factory-bot-name" className="block">
          Bot 名称
        </Label>
        <Input
          id="inp-factory-bot-name"
          value={botName}
          onChange={(e) => selectBotName(e.target.value)}
          onKeyDown={(e) => {
            if (
              e.key === 'Enter' &&
              nameCheck.ok &&
              !matchedFactoryBot &&
              !actionBusy &&
              !oauthWaiting
            ) {
              e.preventDefault();
              void handleCreateViaFactory(false);
            }
          }}
          placeholder="英文名，例如 PM"
        />
        <div className="flex flex-wrap items-center gap-1.5">
          {ROLE_PRESETS.map((preset) => {
            const presetKey = normalizeBotNameKey(preset);
            const selected = botNameKey === presetKey;
            const exists = identities.some(
              (ident) =>
                ident.kind === 'bot' &&
                (normalizeBotNameKey(ident.name) === presetKey ||
                  normalizeBotNameKey(ident.handle || '') === presetKey)
            );
            return (
              <button
                key={preset}
                type="button"
                onClick={() => selectBotName(preset)}
                className={cn(
                  'h-6 cursor-pointer rounded-full border px-2.5 text-[11px] transition-colors',
                  selected
                    ? 'border-foreground bg-foreground text-background'
                    : 'border-border text-foreground hover:bg-accent'
                )}
              >
                {preset}
                {exists ? <span className="ml-1 opacity-60">已有</span> : null}
              </button>
            );
          })}
        </div>
        {botName.trim().length > 0 && !nameCheck.ok ? (
          <Hint tone="error" id="bot-name-error">
            {nameCheck.error}
          </Hint>
        ) : null}
      </div>

      {matchedFactoryBot ? (
        <div
          id="factory-duplicate-warning"
          className="space-y-2 rounded-md border border-amber-500/30 bg-amber-500/10 p-2.5"
        >
          <p className="text-[11px] leading-relaxed text-foreground">
            {`已经有一个叫 @${matchedFactoryBot.name} 的 Bot，直接用它就行，不必在 Slack 里再建一个。`}
          </p>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              id="btn-factory-reuse-bot"
              size="xs"
              disabled={busyId === matchedFactoryBot.id || actionBusy}
              onClick={() => {
                if (!needsTakeover(matchedFactoryBot)) {
                  void handleBindClick(matchedFactoryBot, false);
                } else if (!confirmFactoryTakeover) {
                  setConfirmFactoryTakeover(true);
                } else {
                  setConfirmFactoryTakeover(false);
                  void handleBindClick(matchedFactoryBot, true);
                }
              }}
            >
              {!needsTakeover(matchedFactoryBot)
                ? '绑定这个 Bot'
                : confirmFactoryTakeover
                  ? '确认接管'
                  : '接管这个 Bot'}
            </Button>
            <Button
              id="btn-factory-force-create"
              size="xs"
              variant="ghost"
              disabled={!nameCheck.ok || actionBusy || oauthWaiting}
              onClick={() => void handleCreateViaFactory(true)}
            >
              仍然新建
            </Button>
          </div>
        </div>
      ) : null}

      <div className="space-y-1.5">
        <Button
          id="btn-factory-create-bot"
          className="w-full"
          disabled={actionBusy || oauthWaiting || !nameCheck.ok || Boolean(matchedFactoryBot)}
          onClick={() => void handleCreateViaFactory(false)}
        >
          <Wand2 className="h-3.5 w-3.5" />
          <span>{actionBusy ? '正在创建...' : '创建 Bot'}</span>
        </Button>
        <Hint>{`会在${browserName}打开 Slack 授权页，点 Allow 即完成。`}</Hint>
      </div>
    </div>
  );

  const renderBotToken = () => (
    <div className="space-y-3">
      <div className="space-y-1.5">
        <Label htmlFor="inp-smart-token" className="sr-only">
          Bot Token
        </Label>
        <Input
          id="inp-smart-token"
          type="password"
          value={smartToken}
          onChange={(e) => setSmartToken(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && smartTokenIsBot && !actionBusy) {
              e.preventDefault();
              void handleSubmitExistingBotToken();
            }
          }}
          placeholder="xoxb-..."
        />
        {smartToken.trim() && !smartTokenIsBot ? (
          <Hint tone="warn">Bot Token 以 xoxb- 开头。</Hint>
        ) : (
          <Hint>在 Slack 应用的 OAuth &amp; Permissions 页复制 Bot User OAuth Token。</Hint>
        )}
      </div>
      <Button
        id="btn-smart-token-submit"
        className="w-full"
        disabled={actionBusy || !smartTokenIsBot}
        onClick={() => void handleSubmitExistingBotToken()}
      >
        {actionBusy ? '正在验证...' : '验证并绑定'}
      </Button>

      <div className="space-y-1.5 border-t border-border pt-2">
        <button
          id="btn-copy-manifest"
          type="button"
          disabled={actionBusy}
          onClick={() => void handleOpenPrefilledCreate()}
          className="block cursor-pointer text-left text-[11px] text-[var(--slack-link)] underline-offset-2 hover:underline"
        >
          还没有 Bot？复制配置，去 Slack 手动创建
        </button>
        {manifestYaml ? (
          <Collapsible open={manifestOpen} onOpenChange={setManifestOpen}>
            <CollapsibleTrigger asChild>
              <button
                type="button"
                className="flex w-full cursor-pointer items-center justify-between text-[11px] text-muted-foreground hover:text-foreground"
              >
                <span>查看已复制的 YAML</span>
                <ChevronDown
                  className={cn('h-3 w-3 transition-transform', manifestOpen && 'rotate-180')}
                />
              </button>
            </CollapsibleTrigger>
            <CollapsibleContent className="pt-1.5">
              <pre className="msg-code-block max-h-40 text-[10px]">{manifestYaml}</pre>
            </CollapsibleContent>
          </Collapsible>
        ) : null}
      </div>
    </div>
  );

  const renderUserLogin = () => (
    <div className="space-y-3">
      <Hint>用你自己的 Slack 账号登录。真人账号还能读私信和群聊。</Hint>
      <div className="space-y-1.5">
        <Button
          id="btn-user-oauth-login"
          variant="outline"
          className="w-full"
          disabled={userBusy || oauthWaiting}
          onClick={() => void handleUserLogin()}
        >
          <LogIn className="h-3.5 w-3.5" />
          <span>{userBusy ? '正在打开授权页...' : '用 Slack 账号登录'}</span>
        </Button>
        {!oauthWaiting ? <Hint>{`会在${browserName}打开 Slack 授权页。`}</Hint> : null}
      </div>
    </div>
  );

  return (
    <div id="onboarding-view" className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
      <header className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border px-3">
        <div className="flex min-w-0 items-center gap-2">
          <span
            title={sidecar?.running ? '后台监听运行中' : '后台监听未运行'}
            className={cn(
              'h-2 w-2 shrink-0 rounded-full',
              sidecar?.running ? 'bg-emerald-500' : 'bg-amber-500'
            )}
          />
          <span className="truncate text-[13px] font-semibold">接入 Slack</span>
        </div>
        <Button
          id="btn-onboarding-settings"
          variant="ghost"
          size="icon-sm"
          onClick={onOpenSettings}
          title="全局设置"
          aria-label="设置"
        >
          <Settings className="h-3.5 w-3.5" />
        </Button>
      </header>

      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto max-w-md space-y-5 px-4 py-4">
          <p className="text-xs leading-relaxed text-muted-foreground">
            {`给${currentThreadId ? '这个对话' : '这个面板'}绑定一个 Slack 身份。把它拉进频道后，在 Slack 里 `}
            <code className="msg-inline-code">@它</code>
            {'，这里就会收到。'}
          </p>

          <ol className="space-y-3">
            <StepCard
              id="onboarding-step-auth"
              n={1}
              title="授权配置令牌"
              note={factoryReady ? '已完成' : '新建 Bot 才需要'}
              done={factoryReady}
            >
              {factoryReady ? renderFactoryDone() : renderFactorySetup()}
            </StepCard>

            <StepCard id="onboarding-step-identity" n={2} title="新建或导入身份">
              {renderOAuthWaiting()}
              <Tabs value={addMode} onValueChange={(value) => setAddModeChoice(value as AddMode)}>
                <TabsList className="w-full">
                  <TabsTrigger id="tab-add-create" value="create">
                    新建 Bot
                  </TabsTrigger>
                  <TabsTrigger id="tab-add-import" value="import">
                    导入已有
                  </TabsTrigger>
                </TabsList>
                <TabsContent value="create" className="mt-3">
                  {factoryReady ? (
                    renderFactoryCreate()
                  ) : (
                    <Hint id="create-needs-auth">先完成第 1 步授权，才能新建 Bot。</Hint>
                  )}
                </TabsContent>
                <TabsContent value="import" className="mt-3 space-y-4">
                  {hasIdentities ? (
                    <section id="identity-pool-card" className="space-y-2">
                      <SectionTitle>{`已接入的身份（${identities.length}）`}</SectionTitle>
                      <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
                        {identities.map(renderIdentityRow)}
                      </div>
                    </section>
                  ) : null}
                  <section id="import-bot-token" className="space-y-2">
                    <SectionTitle>用 Bot Token 导入</SectionTitle>
                    {renderBotToken()}
                  </section>
                  <section id="import-user-login" className="space-y-2 border-t border-border pt-3">
                    <SectionTitle>真人账号</SectionTitle>
                    {renderUserLogin()}
                  </section>
                </TabsContent>
              </Tabs>
            </StepCard>

            <StepCard id="onboarding-step-channel" n={3} title="选择频道" ahead>
              <Hint>绑定身份后，在这里选择要进入或加入的频道。</Hint>
            </StepCard>
          </ol>

          {!currentThreadId && capabilities?.message ? (
            <div className="flex items-center justify-between gap-3 border-t border-border pt-4">
              <div className="min-w-0 space-y-0.5">
                <Label htmlFor="chk-auto-handshake" className="block cursor-pointer text-xs">
                  绑定时同步对话 ID
                </Label>
                <Hint>切走标签页后，后台唤醒仍能送进这个对话。</Hint>
              </div>
              <Switch
                id="chk-auto-handshake"
                checked={autoHandshake}
                onCheckedChange={onToggleAutoHandshake}
              />
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
