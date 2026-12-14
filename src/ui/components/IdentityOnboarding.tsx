import { useState } from 'react';
import {
  Bot,
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
  LogIn,
  Plus,
  Settings,
  Trash2,
  User,
  Wand2,
} from 'lucide-react';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { avatarColor, avatarInitials, cn } from '@/lib/utils';
import type {
  HostCapabilities,
  OAuthStatus,
  SafeAppFactory,
  SafeIdentity,
  SidecarHealth,
} from '@/types';

interface IdentityOnboardingProps {
  identities: SafeIdentity[];
  currentThreadId: string;
  threadAdapter: 'codex' | 'claude-code' | 'claude-desktop';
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

  const [addOpen, setAddOpen] = useState(() => identities.length === 0);
  const [factoryAuthToken, setFactoryAuthToken] = useState('');
  const [moreOpen, setMoreOpen] = useState(false);
  const [botName, setBotName] = useState('');
  const [serverDuplicateBot, setServerDuplicateBot] = useState<SafeIdentity | null>(null);
  const [confirmFactoryTakeover, setConfirmFactoryTakeover] = useState(false);

  const [smartToken, setSmartToken] = useState('');

  const [manifestYaml, setManifestYaml] = useState('');
  const [manifestOpen, setManifestOpen] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [userBusy, setUserBusy] = useState(false);

  const oauthWaiting = oauthStatus?.status === 'waiting' || oauthStatus?.status === 'exchanging';
  const factoryReady = Boolean(appFactory?.configured);
  const isAddExpanded = identities.length === 0 || addOpen || oauthWaiting;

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
  const factoryAuthKind = !trimmedFactoryAuth
    ? 'empty'
    : trimmedFactoryAuth.startsWith('xoxe-1-')
      ? 'refresh'
      : trimmedFactoryAuth.startsWith('xoxe.xoxp-')
        ? 'access'
        : trimmedFactoryAuth.startsWith('xoxb-')
          ? 'bot'
          : 'invalid';
  const canActivateFactory =
    factoryAuthKind === 'refresh' || factoryAuthKind === 'access' || factoryAuthKind === 'bot';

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
    if (!clean) return;
    if (
      !clean.startsWith('xoxe-1-') &&
      !clean.startsWith('xoxe.xoxp-') &&
      !clean.startsWith('xoxb-')
    ) {
      return;
    }
    setActionBusy(true);
    try {
      if (clean.startsWith('xoxb-')) {
        await onAddBotToken('', clean);
      } else if (clean.startsWith('xoxe-1-')) {
        await onSaveAppFactory({ configRefreshToken: clean });
      } else {
        await onSaveAppFactory({ configToken: clean });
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
    if (!cleanToken.startsWith('xoxb-')) return;
    setActionBusy(true);
    try {
      await onAddBotToken('', cleanToken);
      setSmartToken('');
    } finally {
      setActionBusy(false);
    }
  }

  const renderOAuthWaitingBox = () => {
    if (!oauthWaiting) return null;
    return (
      <div
        id="onboarding-oauth-waiting"
        className="space-y-2 rounded-md border border-border bg-secondary/50 p-2.5"
      >
        <div className="relative h-0.5 w-full overflow-hidden rounded-full bg-muted">
          <div className="thin-progress-bar h-full w-1/3 rounded-full bg-primary" />
        </div>
        <div className="text-xs font-medium text-foreground">
          {oauthStatus?.status === 'exchanging'
            ? '已收到回调，正在换取 Slack 凭证并绑定当前会话...'
            : oauthStatus?.kind === 'bot'
              ? `正在等待浏览器完成 Bot「${oauthStatus.requestedName || 'Slack Bot'}」授权...`
              : '正在等待浏览器完成 Slack 账号授权...'}
        </div>
        <div className="flex flex-wrap gap-1.5">
          <Button
            variant="outline"
            size="xs"
            onClick={() => oauthStatus?.authorizeUrl && onReopenOAuthUrl(oauthStatus.authorizeUrl)}
          >
            <ExternalLink className="h-3 w-3" />
            <span>{useSystemBrowser ? '用系统浏览器打开' : '打开授权页'}</span>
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

  return (
    <div id="onboarding-view" className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
      <header className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border px-3">
        <div className="flex items-center gap-2 min-w-0">
          <span
            className={cn(
              'h-2 w-2 shrink-0 rounded-full',
              sidecar?.running ? 'bg-emerald-500' : 'bg-amber-500'
            )}
          />
          <span className="truncate text-[13px] font-semibold">Slack 会话绑定</span>
          <Badge variant="outline" className="text-[10px]">
            {currentThreadId ? '按对话独立绑定' : '对等单活模式'}
          </Badge>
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

      <div className="flex-1 space-y-3 overflow-y-auto p-3">
        {identities.length === 0 ? (
          <div className="rounded-lg border border-border bg-secondary/40 px-3 py-2 text-xs text-muted-foreground">
            新建或选择 Slack Bot，自动授权拿到 Token 后选群加入，在群里{' '}
            <code className="msg-inline-code">@它</code> {threadAdapter === 'claude-desktop' ? '即可在此查看提醒。' : '即可唤醒本会话。'}
          </div>
        ) : null}

        {currentThreadId ? (
          <p className="text-[11px] text-muted-foreground">
            {currentThreadId.startsWith('view-')
              ? 'Claude 未提供独立的对话环境。请从本条消息重新打开侧栏，恢复绑定。'
              : '授权后自动绑定到此对话。切走后继续监听，返回时恢复原来的频道。'}
          </p>
        ) : capabilities?.message ? (
          <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2">
            <div className="min-w-0">
              <Label htmlFor="chk-auto-handshake" className="text-xs font-medium cursor-pointer">
                绑定时自动同步对话 ID（支持后台唤醒）
              </Label>
              <p className="text-[11px] text-muted-foreground">
                切走标签页后仍可通过 agentapi 唤醒本对话
              </p>
            </div>
            <Switch
              id="chk-auto-handshake"
              checked={autoHandshake}
              onCheckedChange={onToggleAutoHandshake}
            />
          </div>
        ) : null}

        {/* Existing Identity Pool */}
        <Card id="identity-pool-card">
          <CardHeader>
            <CardTitle>{`本地身份池 (${identities.length})`}</CardTitle>
            <CardDescription>点击绑定即可接管到当前侧边栏</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            {identities.length === 0 ? (
              <p className="rounded-md border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">
                暂无已保存的 Slack Bot 或账号，请在下方创建一个身份开始使用。
              </p>
            ) : (
              identities.map((ident) => {
                const isBusy = busyId === ident.id;
                const isLeased = needsTakeover(ident);
                const here = currentThreadId && !isLeased && ident.target.sessionId === currentThreadId;
                const confirmingTakeover = confirmTakeoverId === ident.id;
                const confirmingDelete = confirmDeleteId === ident.id;

                return (
                  <div
                    key={ident.id}
                    data-identity-id={ident.id}
                    className="space-y-2 rounded-lg border border-border bg-background p-2.5"
                  >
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
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-xs font-semibold text-foreground">
                            {`@${ident.name}`}
                          </span>
                          <Badge variant={ident.kind === 'bot' ? 'accent' : 'secondary'} className="text-[10px]">
                            {ident.kind === 'bot' ? 'Bot' : '真人'}
                          </Badge>
                          <Badge variant={isLeased ? 'warning' : 'success'} className="text-[10px]">
                            {here ? '当前对话' : isLeased ? '其他对话使用中' : '空闲'}
                          </Badge>
                          {ident.target.sessionId ? (
                            <Badge variant="outline" className="text-[10px]">
                              后台就绪
                            </Badge>
                          ) : null}
                          {(ident.pendingInboxCount || 0) > 0 ? (
                            <Badge variant="default" className="text-[10px]">
                              {`待处理 ${ident.pendingInboxCount}`}
                            </Badge>
                          ) : null}
                        </div>
                        <div className="truncate text-[11px] text-muted-foreground">
                          {`${ident.teamName || ident.teamId || 'Slack'} / 已入群 ${ident.channelCount || 0} 个频道`}
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          size="xs"
                          variant={isLeased ? 'outline' : 'default'}
                          disabled={isBusy}
                          onClick={() => void handleBindClick(ident, false)}
                        >
                          {isLeased ? '接管' : '绑定'}
                        </Button>
                        <Button
                          size="icon-xs"
                          variant={confirmingDelete ? 'destructive' : 'ghost'}
                          disabled={isBusy}
                          title={confirmingDelete ? '再次点击确认删除' : '删除该身份'}
                          aria-label="删除身份"
                          onClick={() => void handleDeleteClick(ident.id)}
                        >
                          {confirmingDelete ? <Check className="h-3 w-3" /> : <Trash2 className="h-3 w-3" />}
                        </Button>
                      </div>
                    </div>

                    {confirmingTakeover ? (
                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px]">
                        <span className="text-foreground">
                          接管后，原对话将失去该身份的绑定。确认转到当前对话？
                        </span>
                        <div className="flex items-center gap-1">
                          <Button
                            size="xs"
                            variant="default"
                            disabled={isBusy}
                            onClick={() => void handleBindClick(ident, true)}
                          >
                            确认接管
                          </Button>
                          <Button
                            size="xs"
                            variant="ghost"
                            onClick={() => setConfirmTakeoverId(null)}
                          >
                            取消
                          </Button>
                        </div>
                      </div>
                    ) : null}

                    {ident.authNotice?.message ? (
                      <div className="rounded-md border border-destructive/30 bg-destructive/10 px-2 py-1 text-[11px] text-destructive">
                        {ident.authNotice.message}
                      </div>
                    ) : null}
                  </div>
                );
              })
            )}
          </CardContent>
        </Card>

        {/* Add / Authorize New Bot Wizard */}
        <Card id="identity-add-card">
          {identities.length > 0 ? (
            <button
              id="btn-toggle-add-identity"
              type="button"
              aria-expanded={isAddExpanded}
              onClick={() => setAddOpen((prev) => !prev)}
              className="flex w-full items-center justify-between gap-2 px-4 py-3 text-left transition-colors hover:bg-secondary/40 cursor-pointer"
            >
              <span className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                <Plus className="h-3.5 w-3.5" />
                <span>新建 Bot</span>
              </span>
              <span className="flex items-center gap-2 text-[10px] text-muted-foreground">
                <span>已有可直接点上方绑定</span>
                <ChevronDown
                  className={cn('h-3.5 w-3.5 transition-transform', isAddExpanded && 'rotate-180')}
                />
              </span>
            </button>
          ) : (
            <CardHeader>
              <CardTitle>新建 Slack Bot</CardTitle>
              <CardDescription>一次授权后，后续只需填英文名即可自动创建并拿 Token</CardDescription>
            </CardHeader>
          )}

          {isAddExpanded ? (
            <CardContent className={cn('space-y-3', identities.length > 0 && 'pt-0')}>
              {/* 3-Step Indicator Bar */}
              <div className="flex items-center justify-between gap-1 rounded-md border border-border bg-secondary/35 px-2.5 py-1.5 text-[11px]">
                <span
                  className={cn(
                    'flex items-center gap-1 font-medium',
                    factoryReady ? 'text-emerald-600 dark:text-emerald-400' : 'text-foreground'
                  )}
                >
                  {factoryReady ? (
                    <Check className="h-3 w-3" />
                  ) : (
                    <span className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-primary text-[10px] text-primary-foreground">
                      1
                    </span>
                  )}
                  <span>一次性授权</span>
                </span>
                <span className="text-muted-foreground">{'->'}</span>
                <span
                  className={cn(
                    'flex items-center gap-1',
                    factoryReady ? 'font-medium text-foreground' : 'text-muted-foreground'
                  )}
                >
                  <span
                    className={cn(
                      'inline-flex h-4 w-4 items-center justify-center rounded-full text-[10px]',
                      factoryReady
                        ? 'bg-primary text-primary-foreground'
                        : 'bg-muted text-muted-foreground'
                    )}
                  >
                    2
                  </span>
                  <span>填英文名创建</span>
                </span>
                <span className="text-muted-foreground">{'->'}</span>
                <span className="flex items-center gap-1 text-muted-foreground">
                  <span className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-muted text-[10px]">
                    3
                  </span>
                  <span>选群加入</span>
                </span>
              </div>

              {!factoryReady ? (
                <div className="space-y-2.5">
                  <p className="text-[11px] leading-relaxed text-muted-foreground">
                    首次需授权开启自动建 Bot（Slack 不支持回调获取此凭证，仅需粘 1 次；后续新建 Bot 均由本地回调自动拿 Token）。
                  </p>
                  <Button
                    variant="outline"
                    className="w-full"
                    disabled={actionBusy}
                    onClick={() => onOpenExternalUrl('https://api.slack.com/apps')}
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                    <span>1. 打开 Slack 获取配置凭证</span>
                  </Button>
                  <p className="text-[10px] leading-relaxed text-muted-foreground">
                    {'滑到页面底部 Your App Configuration Tokens -> Generate Token -> 复制 Refresh Token (xoxe-1-...)'}
                  </p>
                  <div className="space-y-1.5">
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
                      placeholder="2. 粘贴 Refresh Token (xoxe-1-...)"
                    />
                    {factoryAuthKind === 'refresh' || factoryAuthKind === 'access' ? (
                      <p className="text-[11px] text-emerald-600 dark:text-emerald-400">
                        已识别为工厂配置凭证，点击下方完成授权
                      </p>
                    ) : factoryAuthKind === 'bot' ? (
                      <p className="text-[11px] text-amber-600 dark:text-amber-400">
                        这是已有 Bot Token (xoxb-)，可直接点下方「直接绑定该 Bot」或展开「已有 Bot 或其他接入方式」
                      </p>
                    ) : factoryAuthKind === 'invalid' ? (
                      <p className="text-[11px] text-amber-600 dark:text-amber-400">
                        请粘贴以 xoxe-1- 开头的 Refresh Token
                      </p>
                    ) : null}
                  </div>
                  <Button
                    id="btn-activate-factory"
                    className="w-full"
                    disabled={actionBusy || !canActivateFactory}
                    onClick={() => void handleActivateFactory()}
                  >
                    <Wand2 className="h-3.5 w-3.5" />
                    <span>
                      {actionBusy
                        ? '校验授权中...'
                        : factoryAuthKind === 'bot'
                          ? '直接绑定该 Bot'
                          : '完成授权，下一步'}
                    </span>
                  </Button>
                </div>
              ) : (
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between gap-2 rounded-md border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-1.5 text-[11px]">
                    <span className="truncate font-medium text-foreground">
                      {`已授权自动创建 (${appFactory?.refreshTokenMasked || appFactory?.configTokenMasked})`}
                    </span>
                    <Button
                      variant="ghost"
                      size="xs"
                      disabled={actionBusy}
                      onClick={() => void onSaveAppFactory({ clear: true })}
                    >
                      更换
                    </Button>
                  </div>

                  {appFactory?.authNotice?.message ? (
                    <div className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive">
                      {appFactory.authNotice.message}
                    </div>
                  ) : null}

                  <div className="space-y-1.5">
                    <Label htmlFor="inp-factory-bot-name">Bot 英文名称</Label>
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
                      placeholder="例如：PM、Lead、Coder"
                    />
                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                      {ROLE_PRESETS.map((preset) => {
                        const presetKey = normalizeBotNameKey(preset);
                        const selected = botNameKey === presetKey;
                        const exists = identities.some((ident) => {
                          if (ident.kind !== 'bot') return false;
                          return (
                            normalizeBotNameKey(ident.name) === presetKey ||
                            normalizeBotNameKey(ident.handle || '') === presetKey
                          );
                        });
                        return (
                          <Button
                            key={preset}
                            type="button"
                            size="xs"
                            variant={selected ? 'default' : 'outline'}
                            onClick={() => selectBotName(preset)}
                          >
                            <span>{preset}</span>
                            {exists ? (
                              <span className="ml-1 text-[10px] opacity-75">(已有)</span>
                            ) : null}
                          </Button>
                        );
                      })}
                    </div>
                    {botName.trim().length > 0 && !nameCheck.ok ? (
                      <p id="bot-name-error" className="text-[11px] text-destructive">
                        {nameCheck.error}
                      </p>
                    ) : botName.trim().length === 0 ? (
                      <p className="text-[11px] text-muted-foreground">
                        仅支持英文、数字、空格及 - _ .（2 到 35 位），避免 Slack 校验报错。
                      </p>
                    ) : null}
                  </div>

                  {matchedFactoryBot ? (
                    <div
                      id="factory-duplicate-warning"
                      className="space-y-2 rounded-md border border-amber-500/35 bg-amber-500/10 p-2.5 text-[11px]"
                    >
                      <div className="text-foreground">
                        {`本地身份池已存在同名 Bot「@${matchedFactoryBot.name}」，建议直接复用，避免在 Slack 重复创建 App。`}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button
                          id="btn-factory-reuse-bot"
                          size="xs"
                          variant="default"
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
                            ? '直接复用并绑定'
                            : confirmFactoryTakeover
                              ? '确认接管已有 Bot'
                              : '接管已有 Bot'}
                        </Button>
                        <Button
                          id="btn-factory-force-create"
                          size="xs"
                          variant="outline"
                          disabled={!nameCheck.ok || actionBusy || oauthWaiting}
                          onClick={() => void handleCreateViaFactory(true)}
                        >
                          仍要新建同名 Bot
                        </Button>
                      </div>
                    </div>
                  ) : null}

                  <Button
                    id="btn-factory-create-bot"
                    className="w-full"
                    disabled={
                      actionBusy ||
                      oauthWaiting ||
                      !nameCheck.ok ||
                      Boolean(matchedFactoryBot)
                    }
                    onClick={() => void handleCreateViaFactory(false)}
                  >
                    <Wand2 className="h-3.5 w-3.5" />
                    <span>{actionBusy ? '正在创建 Slack App...' : '立即创建并授权 Bot'}</span>
                  </Button>
                  <p className="text-[11px] text-muted-foreground">
                    点击后会在{useSystemBrowser ? '系统默认浏览器' : '浏览器'}中打开 Slack 授权页，点 Allow 后即可选群。
                  </p>

                  {renderOAuthWaitingBox()}
                </div>
              )}

              {/* Existing Bot xoxb- & Human PKCE Login */}
              <div className="space-y-2 border-t border-border pt-2">
                <button
                  id="btn-toggle-more-methods"
                  type="button"
                  onClick={() => setMoreOpen((v) => !v)}
                  className="flex w-full items-center justify-between text-[11px] text-muted-foreground hover:text-foreground cursor-pointer"
                >
                  <span>已有 Bot 或其他接入方式</span>
                  <ChevronDown
                    className={cn('h-3 w-3 transition-transform', moreOpen && 'rotate-180')}
                  />
                </button>

                {moreOpen ? (
                  <div className="space-y-3 rounded-md border border-border bg-secondary/25 p-2.5">
                    <div className="space-y-1.5">
                      <Label htmlFor="inp-smart-token">导入已有 Bot (xoxb-...)</Label>
                      <Input
                        id="inp-smart-token"
                        type="password"
                        value={smartToken}
                        onChange={(e) => setSmartToken(e.target.value)}
                        onKeyDown={(e) => {
                          if (
                            e.key === 'Enter' &&
                            smartToken.trim().startsWith('xoxb-') &&
                            !actionBusy
                          ) {
                            e.preventDefault();
                            void handleSubmitExistingBotToken();
                          }
                        }}
                        placeholder="粘贴已有 Bot Token (xoxb-...)"
                      />
                      {smartToken.trim() && !smartToken.trim().startsWith('xoxb-') ? (
                        <p className="text-[11px] text-amber-600 dark:text-amber-400">
                          Bot Token 需以 xoxb- 开头
                        </p>
                      ) : null}
                      <Button
                        id="btn-smart-token-submit"
                        variant="outline"
                        className="w-full"
                        disabled={actionBusy || !smartToken.trim().startsWith('xoxb-')}
                        onClick={() => void handleSubmitExistingBotToken()}
                      >
                        <Bot className="h-3.5 w-3.5" />
                        <span>{actionBusy ? '处理中...' : '验证并绑定已有 Bot'}</span>
                      </Button>

                      <button
                        id="btn-copy-manifest"
                        type="button"
                        disabled={actionBusy}
                        onClick={() => void handleOpenPrefilledCreate()}
                        className="block text-[11px] text-[var(--slack-link)] underline-offset-2 hover:underline cursor-pointer"
                      >
                        手动用 Slack 预填页创建并复制 YAML
                      </button>

                      {manifestYaml ? (
                        <Collapsible open={manifestOpen} onOpenChange={setManifestOpen}>
                          <CollapsibleTrigger asChild>
                            <button
                              type="button"
                              className="flex w-full items-center justify-between text-[11px] text-muted-foreground hover:text-foreground cursor-pointer"
                            >
                              <span>查看已生成的 YAML Manifest</span>
                              <ChevronDown
                                className={cn(
                                  'h-3 w-3 transition-transform',
                                  manifestOpen && 'rotate-180'
                                )}
                              />
                            </button>
                          </CollapsibleTrigger>
                          <CollapsibleContent className="pt-1.5">
                            <pre className="msg-code-block max-h-40 text-[10px]">{manifestYaml}</pre>
                          </CollapsibleContent>
                        </Collapsible>
                      ) : null}
                    </div>

                    <div className="space-y-1.5 border-t border-border pt-2">
                      <Button
                        id="btn-user-oauth-login"
                        variant="outline"
                        className="w-full"
                        disabled={userBusy || oauthWaiting}
                        onClick={async () => {
                          setUserBusy(true);
                          try {
                            await onStartUserOAuth();
                          } finally {
                            setUserBusy(false);
                          }
                        }}
                      >
                        <LogIn className="h-3.5 w-3.5" />
                        <span>{userBusy ? '正在拉起授权...' : '使用 Slack 真人账号一键登录'}</span>
                      </Button>
                      {useSystemBrowser && !oauthWaiting && (
                        <p className="text-[11px] text-muted-foreground">授权页将在系统默认浏览器中打开。</p>
                      )}
                      {!factoryReady ? renderOAuthWaitingBox() : null}
                    </div>
                  </div>
                ) : null}
              </div>
            </CardContent>
          ) : null}
        </Card>
      </div>
    </div>
  );
}
