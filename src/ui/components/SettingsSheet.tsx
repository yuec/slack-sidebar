import { useEffect, useState } from 'react';
import {
  ArrowLeftRight,
  Bot,
  ChevronDown,
  KeyRound,
  RefreshCw,
  Trash2,
  User,
  Wand2,
  X,
} from 'lucide-react';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { avatarColor, avatarInitials, cn } from '@/lib/utils';
import type {
  AgentApiInfo,
  AuthNotice,
  HostAdapterInfo,
  HostCapabilities,
  HostPermissionMode,
  HostSandboxMode,
  InboxItem,
  ListenScope,
  OAuthStatus,
  SafeAppFactory,
  SafeConfig,
  SafeIdentity,
} from '@/types';

const FALLBACK_HOST_ADAPTERS: HostAdapterInfo[] = [
  {
    id: 'antigravity',
    label: 'Antigravity',
    capabilities: { livePane: true, autoCreateSession: false, customCwd: false },
    bin: 'agentapi',
    found: false,
    source: 'fallback',
  },
  {
    id: 'claude-code',
    label: 'Claude Code',
    capabilities: { livePane: true, autoCreateSession: true, customCwd: true, permissionMode: true, model: true },
    bin: 'claude',
    found: false,
    source: 'fallback',
  },
  {
    id: 'codex',
    label: 'Codex CLI',
    capabilities: { livePane: true, autoCreateSession: true, customCwd: true, sandbox: true, model: true },
    bin: 'codex',
    found: false,
    source: 'fallback',
  },
];

interface SettingsSheetProps {
  open: boolean;
  clientUiVersion: string;
  boundIdentity: SafeIdentity | null;
  config: SafeConfig | null;
  appFactory: SafeAppFactory | null;
  agentApi: AgentApiInfo | null;
  activeHostId?: string;
  threadManaged?: boolean;
  hostAdapters?: HostAdapterInfo[];
  oauthStatus: OAuthStatus | null;
  authNotice: AuthNotice | null;
  inboxItems: InboxItem[];
  capabilities: HostCapabilities;
  onClose: () => void;
  onSwitchIdentity: (opts?: { clearBoundConversation?: boolean }) => Promise<void>;
  onSendHandshake: (identityId: string) => Promise<void>;
  onReauthIdentity: (identityId: string) => Promise<void>;
  onReplaceBotToken: (identityId: string, name: string, botToken: string) => Promise<void>;
  onRemoveIdentity: (identityId: string) => Promise<void>;
  onSaveAppFactory: (payload: {
    configToken?: string;
    configRefreshToken?: string;
    clear?: boolean;
  }) => Promise<void>;
  onSaveSettings: (patch: {
    identityId?: string;
    name?: string;
    aliases?: string;
    enabled?: boolean;
    listenScope?: ListenScope;
    pollIntervalSec: number;
    clearBoundConversation?: boolean;
    target?: {
      adapter?: string;
      sessionId?: string;
      cwd?: string;
      model?: string;
      autoCreateSession?: boolean;
      permissionMode?: HostPermissionMode;
      sandbox?: HostSandboxMode;
    };
    wakeup?: {
      enabled: boolean;
      triggerOnMention: boolean;
      triggerOnDirectMessage: boolean;
      triggerOnAllMessages: boolean;
      triggerKeywords: string;
      maxAutomatedHops: number;
      cooldownSec: number;
      autoHandshake: boolean;
    };
  }) => Promise<string>;
  onClearLogs: (identityId: string) => Promise<void>;
}

const LISTEN_SCOPE_DESC: Record<ListenScope, string> = {
  all_joined: '监听所有未静音的已加入频道。',
  active_only: '仅监听当前侧边栏正在查看的频道及加星标（★）的频道（真人账号推荐）。',
};

export function SettingsSheet({
  open,
  clientUiVersion,
  boundIdentity,
  config,
  appFactory,
  agentApi,
  activeHostId,
  threadManaged,
  hostAdapters,
  oauthStatus,
  authNotice,
  inboxItems,
  capabilities,
  onClose,
  onSwitchIdentity,
  onSendHandshake,
  onReauthIdentity,
  onReplaceBotToken,
  onRemoveIdentity,
  onSaveAppFactory,
  onSaveSettings,
  onClearLogs,
}: SettingsSheetProps) {
  const [identName, setIdentName] = useState('');
  const [aliases, setAliases] = useState('');
  const [listenScope, setListenScope] = useState<ListenScope>('all_joined');
  const [targetAdapter, setTargetAdapter] = useState('antigravity');
  const [targetSessionId, setTargetSessionId] = useState('');
  const [targetCwd, setTargetCwd] = useState('');
  const [targetModel, setTargetModel] = useState('');
  const [targetAutoCreateSession, setTargetAutoCreateSession] = useState(false);
  const [targetPermissionMode, setTargetPermissionMode] = useState<HostPermissionMode>('dontAsk');
  const [targetSandbox, setTargetSandbox] = useState<HostSandboxMode>('workspace-write');
  const [wakeEnabled, setWakeEnabled] = useState(true);
  const [wakeMention, setWakeMention] = useState(true);
  const [wakeDm, setWakeDm] = useState(true);
  const [wakeAll, setWakeAll] = useState(false);
  const [wakeKeywords, setWakeKeywords] = useState('');
  const [maxHops, setMaxHops] = useState('10');
  const [cooldown, setCooldown] = useState('0');
  const [autoHandshake, setAutoHandshake] = useState(true);
  const [pollSec, setPollSec] = useState('3');

  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [factoryOpen, setFactoryOpen] = useState(false);
  const [replaceTokenOpen, setReplaceTokenOpen] = useState(false);
  const [newBotToken, setNewBotToken] = useState('');
  const [factoryRefreshInput, setFactoryRefreshInput] = useState('');
  const [factoryTokenInput, setFactoryTokenInput] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [syncMsg, setSyncMsg] = useState('');
  const [saving, setSaving] = useState(false);

  const availableAdapters = (() => {
    if (hostAdapters && hostAdapters.length > 0) return hostAdapters;
    if (activeHostId && activeHostId !== 'all') {
      const matched = FALLBACK_HOST_ADAPTERS.filter((a) => a.id === activeHostId);
      if (matched.length > 0) return matched;
    }
    return FALLBACK_HOST_ADAPTERS;
  })();
  const singleHostMode = availableAdapters.length === 1;

  useEffect(() => {
    if (!open) return;
    setPollSec(String(config?.pollIntervalSec || 3));
    if (boundIdentity) {
      setIdentName(boundIdentity.name || '');
      setAliases((boundIdentity.aliases || []).join(', '));
      setListenScope(boundIdentity.listenScope || 'all_joined');
      const curTarget = boundIdentity.target;
      const defaultAdapterId = availableAdapters[0]?.id || 'antigravity';
      const curAdapter = curTarget?.adapter || defaultAdapterId;
      setTargetAdapter(curAdapter);
      setTargetSessionId(curTarget?.sessionId ?? '');
      setTargetCwd(curTarget?.cwd || '');
      setTargetModel(curTarget?.model || '');
      setTargetAutoCreateSession(
        typeof curTarget?.autoCreateSession === 'boolean'
          ? curTarget.autoCreateSession
          : curAdapter !== 'antigravity'
      );
      setTargetPermissionMode(curTarget?.permissionMode || 'dontAsk');
      setTargetSandbox(curTarget?.sandbox || 'workspace-write');
      setWakeEnabled(Boolean(boundIdentity.wakeup?.enabled));
      setWakeMention(boundIdentity.wakeup?.triggerOnMention !== false);
      setWakeDm(boundIdentity.kind === 'user' && boundIdentity.wakeup?.triggerOnDirectMessage !== false);
      setWakeAll(Boolean(boundIdentity.wakeup?.triggerOnAllMessages));
      setWakeKeywords((boundIdentity.wakeup?.triggerKeywords || []).join(', '));
      setMaxHops(String(Number(boundIdentity.wakeup?.maxAutomatedHops ?? 10)));
      setCooldown(String(Number(boundIdentity.wakeup?.cooldownSec ?? 0)));
      setAutoHandshake(boundIdentity.wakeup?.autoHandshake !== false);
    }
    setConfirmDelete(false);
    setReplaceTokenOpen(false);
    setNewBotToken('');
    setSyncMsg('');
  }, [open, boundIdentity, config?.pollIntervalSec]);

  if (!open) return null;

  const isRealIdentity = Boolean(boundIdentity);
  const isBot = boundIdentity?.kind === 'bot';
  const oauthWaiting = oauthStatus?.status === 'waiting' || oauthStatus?.status === 'exchanging';
  const selectedAdapterInfo =
    availableAdapters.find((a) => a.id === targetAdapter) || availableAdapters[0];
  const inClaudeChat = activeHostId === 'claude-desktop';
  const hideCliSettings = inClaudeChat ||
    singleHostMode &&
    selectedAdapterInfo?.id === 'antigravity' &&
    !selectedAdapterInfo?.capabilities?.customCwd &&
    !selectedAdapterInfo?.capabilities?.autoCreateSession;
  const selectedAdapterFound =
    selectedAdapterInfo?.id === 'antigravity'
      ? Boolean(selectedAdapterInfo?.found ?? agentApi?.found)
      : Boolean(selectedAdapterInfo?.found);

  const parsedKwList = wakeKeywords
    .split(/[,，\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
  const parsedAliasList = aliases
    .split(/[,，\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
  const cdNum = Number(cooldown || 0);
  const hopsNum = Number(maxHops || 10);
  const advParts: string[] = [];
  if (parsedAliasList.length) advParts.push(`${parsedAliasList.length} 个别名`);
  if (parsedKwList.length) advParts.push(`${parsedKwList.length} 个关键词`);
  if (hopsNum > 0) advParts.push(`防环 ${hopsNum}`);
  if (cdNum > 0) advParts.push(`冷却 ${cdNum}s`);

  async function handleSave() {
    setSaving(true);
    try {
      const cleanCooldown = cooldown.trim();
      const cleanHops = maxHops.trim();
      const msg = await onSaveSettings({
        identityId: isRealIdentity ? boundIdentity?.id : undefined,
        name: identName.trim() || undefined,
        aliases,
        listenScope,
        pollIntervalSec: Math.max(3, Math.min(60, Number(pollSec) || 3)),
        ...(isRealIdentity && !hideCliSettings
          ? {
              target: {
                adapter: selectedAdapterInfo?.id || targetAdapter,
                sessionId: targetSessionId.trim(),
                cwd: targetCwd.trim(),
                model: targetModel.trim(),
                autoCreateSession: targetAutoCreateSession,
                permissionMode: targetPermissionMode,
                sandbox: targetSandbox,
              },
            }
          : {}),
        wakeup: {
          enabled: wakeEnabled,
          triggerOnMention: wakeMention,
          triggerOnDirectMessage: boundIdentity?.kind === 'user' && wakeDm,
          triggerOnAllMessages: wakeAll,
          triggerKeywords: wakeKeywords,
          maxAutomatedHops:
            cleanHops === '' ? 10 : Math.max(0, Math.min(100, Number(cleanHops) || 0)),
          cooldownSec:
            cleanCooldown === '' ? 0 : Math.max(0, Math.min(3600, Number(cleanCooldown) || 0)),
          autoHandshake,
        },
      });
      setSyncMsg(msg);
    } catch (err) {
      setSyncMsg(`保存失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  }

  return (
    <section
      id="settings-pane"
      className="absolute inset-y-0 right-0 z-40 flex w-full flex-col border-l border-border bg-background shadow-2xl sm:w-[440px]"
    >
      <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border px-3">
        <div className="flex items-center gap-2">
          <span className="text-[13px] font-semibold">设置</span>
          <Badge id="settings-version-badge" variant="accent">
            {`v${clientUiVersion}`}
          </Badge>
        </div>
        <Button
          id="btn-settings-close"
          variant="ghost"
          size="icon-sm"
          onClick={onClose}
          title="关闭设置"
          aria-label="关闭"
        >
          <X className="h-4 w-4" />
        </Button>
      </div>

      <div className="flex-1 space-y-3 overflow-y-auto p-3">
        {/* 1. Bound Identity Card */}
        {boundIdentity ? (
          <Card id="settings-identity-card">
            <CardHeader>
              <CardTitle>当前绑定身份</CardTitle>
              <Badge variant={isBot ? 'accent' : 'secondary'}>
                {isBot ? 'Bot' : '真人账号'}
              </Badge>
            </CardHeader>
            <CardContent className="space-y-2.5">
              <div className="flex items-center gap-2.5">
                <Avatar className="h-9 w-9">
                  <AvatarFallback
                    className="text-xs text-white"
                    style={{
                      backgroundColor: avatarColor(boundIdentity.userId || boundIdentity.id),
                    }}
                  >
                    {avatarInitials(boundIdentity.name)}
                  </AvatarFallback>
                </Avatar>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    {isBot ? (
                      <Bot className="h-3.5 w-3.5 shrink-0 text-primary" />
                    ) : (
                      <User className="h-3.5 w-3.5 shrink-0 text-primary" />
                    )}
                    <span className="truncate text-[13px] font-semibold">
                      {`@${boundIdentity.name}`}
                    </span>
                  </div>
                  <div className="truncate text-[11px] text-muted-foreground">
                    {`${boundIdentity.id} / ${boundIdentity.teamName || boundIdentity.teamId || 'Slack'}`}
                  </div>
                </div>
              </div>

              {isRealIdentity ? (
                <div className="space-y-1 rounded-md border border-border bg-secondary/45 px-2.5 py-2 text-[11px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground">后台对话绑定</span>
                    <span className="font-mono text-foreground">
                      {(inClaudeChat && boundIdentity.target.sessionId
                        ? boundIdentity.target.sessionId.startsWith('view-') ? '独立面板' : '本对话'
                        : boundIdentity.target.sessionId) ||
                        (boundIdentity.target?.autoCreateSession
                          ? '未登记 (首次唤醒自动创建)'
                          : '未登记')}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground">
                      {inClaudeChat ? 'Claude Desktop 后台监听' : `${selectedAdapterInfo?.label || 'Antigravity'} 离线唤醒`}
                    </span>
                    <span
                      className="text-foreground"
                      title={selectedAdapterInfo?.bin || ''}
                    >
                      {inClaudeChat ? '回到面板查看消息' : selectedAdapterFound ? '可用' : '未检测到可执行文件'}
                    </span>
                  </div>
                </div>
              ) : null}

              {authNotice?.message ? (
                <div className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-[11px] text-destructive">
                  {authNotice.message}
                </div>
              ) : null}

              <div className="flex flex-wrap items-center gap-1.5">
                <Button variant="outline" size="xs" onClick={() => void onSwitchIdentity()}>
                  <ArrowLeftRight className="h-3 w-3" />
                  <span>切换身份</span>
                </Button>

                {isRealIdentity && boundIdentity.target.sessionId ? (
                  <Button
                    id="btn-unbind-clear-bg"
                    variant="outline"
                    size="xs"
                    onClick={() => void onSwitchIdentity({ clearBoundConversation: true })}
                  >
                    退出并停用后台
                  </Button>
                ) : null}

                {isRealIdentity && !threadManaged && capabilities?.message ? (
                  <Button
                    id="btn-sync-handshake"
                    variant="outline"
                    size="xs"
                    onClick={() => void onSendHandshake(boundIdentity.id)}
                  >
                    <RefreshCw className="h-3 w-3" />
                    <span>同步身份到本对话</span>
                  </Button>
                ) : null}

                {isRealIdentity && !threadManaged && boundIdentity.target.sessionId ? (
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={async () => {
                      await onSaveSettings({
                        identityId: boundIdentity.id,
                        pollIntervalSec: Math.max(3, Math.min(60, Number(pollSec) || 3)),
                        clearBoundConversation: true,
                      });
                    }}
                  >
                    仅清除后台绑定
                  </Button>
                ) : null}

                {isRealIdentity && (!isBot || boundIdentity.hasClientCredentials) ? (
                  <Button
                    variant="outline"
                    size="xs"
                    disabled={oauthWaiting}
                    onClick={() => void onReauthIdentity(boundIdentity.id)}
                  >
                    重新授权
                  </Button>
                ) : null}

                {isRealIdentity && isBot ? (
                  <Button
                    variant="outline"
                    size="xs"
                    onClick={() => setReplaceTokenOpen((v) => !v)}
                  >
                    <KeyRound className="h-3 w-3" />
                    <span>更换 xoxb-</span>
                  </Button>
                ) : null}

                {isRealIdentity ? (
                  <Button
                    id="btn-remove-identity"
                    variant={confirmDelete ? 'destructive' : 'ghost'}
                    size="xs"
                    onClick={() => {
                      if (!confirmDelete) {
                        setConfirmDelete(true);
                      } else {
                        void onRemoveIdentity(boundIdentity.id);
                      }
                    }}
                  >
                    <Trash2 className="h-3 w-3" />
                    <span>{confirmDelete ? '确认删除身份?' : '删除身份'}</span>
                  </Button>
                ) : null}
              </div>

              {replaceTokenOpen && isRealIdentity && isBot ? (
                <div className="space-y-2 rounded-md border border-border bg-secondary/40 p-2.5">
                  <Label htmlFor="inp-replace-bot-token">粘贴新的 Bot Token (xoxb-...)</Label>
                  <div className="flex items-center gap-1.5">
                    <Input
                      id="inp-replace-bot-token"
                      type="password"
                      value={newBotToken}
                      onChange={(e) => setNewBotToken(e.target.value)}
                      placeholder="xoxb-..."
                    />
                    <Button
                      size="xs"
                      disabled={!newBotToken.trim().startsWith('xoxb-')}
                      onClick={async () => {
                        await onReplaceBotToken(boundIdentity.id, identName, newBotToken.trim());
                        setReplaceTokenOpen(false);
                        setNewBotToken('');
                      }}
                    >
                      更新
                    </Button>
                  </div>
                </div>
              ) : null}
            </CardContent>
          </Card>
        ) : null}

        {/* 2. Per-Identity Listen Scope & Triggers */}
        {isRealIdentity && boundIdentity ? (
          <>
            <Card>
              <CardHeader>
                <CardTitle>1. 监听范围与唤醒</CardTitle>
                <span className="text-[11px] text-muted-foreground">按当前身份独立生效</span>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="set-wake-enabled" className="text-xs font-semibold cursor-pointer">
                    启用消息事件唤醒
                  </Label>
                  <Switch
                    id="set-wake-enabled"
                    checked={wakeEnabled}
                    onCheckedChange={setWakeEnabled}
                  />
                </div>

                <div className={cn('space-y-2.5', !wakeEnabled && 'opacity-55')}>
                  <div className="space-y-1.5">
                    <Label htmlFor="set-listen-scope">频道监听范围</Label>
                    <Select
                      value={listenScope}
                      onValueChange={(v) => setListenScope(v as ListenScope)}
                    >
                      <SelectTrigger id="set-listen-scope">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all_joined">全部已加入未静音频道 (Bot 推荐)</SelectItem>
                        <SelectItem value="active_only">仅当前激活及星标频道 (真人推荐)</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="rounded-md border border-border bg-secondary/45 px-2.5 py-2 text-[11px] text-muted-foreground">
                    {listenScope === 'all_joined' && boundIdentity.kind === 'user'
                      ? '监听所有未静音的已加入频道和私信。'
                      : LISTEN_SCOPE_DESC[listenScope]}
                  </div>

                  {!hideCliSettings ? (
                    <div className="space-y-2.5 border-t border-border/70 pt-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <Label
                          htmlFor={singleHostMode ? 'set-target-session' : 'set-target-adapter'}
                          className="text-xs font-semibold"
                        >
                          {singleHostMode
                            ? `离线唤醒配置 (${selectedAdapterInfo?.label || targetAdapter})`
                            : '离线唤醒客户端'}
                        </Label>
                        <span className="text-[11px] text-muted-foreground">
                          {selectedAdapterFound ? 'CLI 已就绪' : '未检测到 CLI'}
                        </span>
                      </div>

                      {!singleHostMode && !threadManaged ? (
                        <div className="space-y-1.5">
                          <Label htmlFor="set-target-adapter">目标客户端适配器</Label>
                          <Select
                            value={targetAdapter}
                            onValueChange={(nextId) => {
                              setTargetAdapter(nextId);
                              const info = availableAdapters.find((a) => a.id === nextId);
                              setTargetAutoCreateSession(
                                typeof info?.capabilities?.autoCreateSession === 'boolean'
                                  ? info.capabilities.autoCreateSession
                                  : nextId !== 'antigravity'
                              );
                            }}
                          >
                            <SelectTrigger id="set-target-adapter">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {availableAdapters.map((a) => (
                                <SelectItem key={a.id} value={a.id}>
                                  {`${a.label}${a.found ? '' : ' (未检测到)'}`}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                      ) : null}

                      <div className="space-y-1.5">
                        <Label htmlFor="set-target-session">
                          {threadManaged ? '当前对话 ID（自动绑定）' : '会话 / Thread ID（留空时由自动创建或握手填写）'}
                        </Label>
                        <Input
                          id="set-target-session"
                          readOnly={threadManaged}
                          value={targetSessionId}
                          onChange={(e) => setTargetSessionId(e.target.value)}
                          placeholder={
                            targetAutoCreateSession
                              ? '留空：首次唤醒自动创建并回写'
                              : '填写目标会话 ID'
                          }
                        />
                      </div>

                      {!threadManaged && selectedAdapterInfo?.capabilities?.autoCreateSession ? (
                        <div className="flex items-center justify-between gap-2">
                          <Label htmlFor="set-target-autocreate" className="font-normal cursor-pointer">
                            首次无 ID 时自动创建会话
                          </Label>
                          <Switch
                            id="set-target-autocreate"
                            checked={targetAutoCreateSession}
                            onCheckedChange={setTargetAutoCreateSession}
                          />
                        </div>
                      ) : null}

                      {selectedAdapterInfo?.capabilities?.customCwd ? (
                        <div className="space-y-1.5">
                          <Label htmlFor="set-target-cwd">工作目录 (cwd，可选)</Label>
                          <Input
                            id="set-target-cwd"
                            value={targetCwd}
                            onChange={(e) => setTargetCwd(e.target.value)}
                            placeholder="/path/to/repo"
                          />
                        </div>
                      ) : null}

                      {selectedAdapterInfo?.capabilities?.model ? (
                        <div className="space-y-1.5">
                          <Label htmlFor="set-target-model">指定模型 (可选)</Label>
                          <Input
                            id="set-target-model"
                            value={targetModel}
                            onChange={(e) => setTargetModel(e.target.value)}
                            placeholder="留空使用客户端默认模型"
                          />
                        </div>
                      ) : null}

                      {selectedAdapterInfo?.capabilities?.permissionMode ? (
                        <div className="space-y-1.5">
                          <Label htmlFor="set-target-perm">Claude 权限模式</Label>
                          <Select
                            value={targetPermissionMode}
                            onValueChange={(v) => setTargetPermissionMode(v as HostPermissionMode)}
                          >
                            <SelectTrigger id="set-target-perm">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="dontAsk">dontAsk（无头安全拒绝需审批项，推荐）</SelectItem>
                              <SelectItem value="acceptEdits">acceptEdits（自动放行文件编辑）</SelectItem>
                              <SelectItem value="plan">plan（只读规划模式）</SelectItem>
                              <SelectItem value="default">default</SelectItem>
                              <SelectItem value="bypassPermissions">bypassPermissions（跳过权限校验）</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                      ) : null}

                      {selectedAdapterInfo?.capabilities?.sandbox ? (
                        <div className="space-y-1.5">
                          <Label htmlFor="set-target-sandbox">Codex 沙箱策略</Label>
                          <Select
                            value={targetSandbox}
                            onValueChange={(v) => setTargetSandbox(v as HostSandboxMode)}
                          >
                            <SelectTrigger id="set-target-sandbox">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="workspace-write">workspace-write（工作区可写，推荐）</SelectItem>
                              <SelectItem value="read-only">read-only（只读分析）</SelectItem>
                              <SelectItem value="danger-full-access">danger-full-access（完全访问）</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </CardContent>
            </Card>

            <Card className={cn(!wakeEnabled && 'opacity-55')}>
              <CardHeader>
                <CardTitle>2. 触发条件与防环熔断</CardTitle>
                <span className="text-[11px] text-muted-foreground">主消息与线程均生效</span>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <Label htmlFor="set-wake-mention" className="font-semibold cursor-pointer">
                        {`被 @${boundIdentity.name} 时触发`}
                      </Label>
                      <p className="text-[11px] text-muted-foreground">
                        自动匹配 Slack ID、用户名及下方配置的别名
                      </p>
                    </div>
                    <Switch
                      id="set-wake-mention"
                      checked={wakeMention}
                      onCheckedChange={setWakeMention}
                    />
                  </div>

                  {boundIdentity.kind === 'user' ? (
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <Label htmlFor="set-wake-dm" className="font-semibold cursor-pointer">
                          收到私信 (1:1 DM) 时触发
                        </Label>
                        <p className="text-[11px] text-muted-foreground">
                          私聊发送消息时无需 @ 直接唤醒
                        </p>
                      </div>
                      <Switch id="set-wake-dm" checked={wakeDm} onCheckedChange={setWakeDm} />
                    </div>
                  ) : null}

                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <Label htmlFor="set-wake-all" className="font-normal cursor-pointer">
                        接收范围频道内所有他人/其他 Bot 消息
                      </Label>
                      <p className="text-[11px] text-muted-foreground">
                        多 Bot 同群时不建议开启，以免一句话同时唤醒全部 Agent
                      </p>
                    </div>
                    <Switch id="set-wake-all" checked={wakeAll} onCheckedChange={setWakeAll} />
                  </div>

                  {!threadManaged && <div className="flex items-center justify-between gap-2">
                    <Label htmlFor="set-auto-handshake" className="font-normal cursor-pointer">
                      绑定侧边栏时自动同步 Conversation ID
                    </Label>
                    <Switch
                      id="set-auto-handshake"
                      checked={autoHandshake}
                      onCheckedChange={setAutoHandshake}
                    />
                  </div>}
                </div>

                <Collapsible
                  open={advancedOpen}
                  onOpenChange={setAdvancedOpen}
                  className="rounded-md border border-border bg-secondary/35 px-2.5 py-2"
                >
                  <CollapsibleTrigger asChild>
                    <button
                      type="button"
                      className="flex w-full items-center justify-between text-left text-xs font-medium text-foreground cursor-pointer"
                    >
                      <span>
                        {advParts.length
                          ? `高级参数（${advParts.join(' / ')}）`
                          : '高级参数（名称 / 别名 / 关键词 / 防环 / 冷却）'}
                      </span>
                      <ChevronDown
                        className={cn(
                          'h-3.5 w-3.5 text-muted-foreground transition-transform',
                          advancedOpen && 'rotate-180'
                        )}
                      />
                    </button>
                  </CollapsibleTrigger>
                  <CollapsibleContent className="space-y-2.5 pt-2.5">
                    <div className="space-y-1.5">
                      <Label htmlFor="set-ident-name">身份显示名称</Label>
                      <Input
                        id="set-ident-name"
                        value={identName}
                        onChange={(e) => setIdentName(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="set-ident-aliases">@提及别名（逗号分隔，例如：主控, pm）</Label>
                      <Input
                        id="set-ident-aliases"
                        value={aliases}
                        onChange={(e) => setAliases(e.target.value)}
                        placeholder="例如：主控, tech-lead"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="set-wake-keywords">额外触发关键词（逗号分隔，留空不限制）</Label>
                      <Input
                        id="set-wake-keywords"
                        value={wakeKeywords}
                        onChange={(e) => setWakeKeywords(e.target.value)}
                        placeholder="例如：urgent, 审批"
                      />
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div className="space-y-1.5">
                        <Label htmlFor="set-max-hops">线程防互 @ 熔断跳数</Label>
                        <Input
                          id="set-max-hops"
                          type="number"
                          min={0}
                          max={100}
                          value={maxHops}
                          onChange={(e) => setMaxHops(e.target.value)}
                        />
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor="set-wake-cooldown">同频道冷却（秒）</Label>
                        <Input
                          id="set-wake-cooldown"
                          type="number"
                          min={0}
                          max={3600}
                          value={cooldown}
                          onChange={(e) => setCooldown(e.target.value)}
                        />
                      </div>
                    </div>
                  </CollapsibleContent>
                </Collapsible>
              </CardContent>
            </Card>
          </>
        ) : null}

        {/* 3. Global Sync & App Factory */}
        <Card>
          <CardHeader>
            <CardTitle>3. 全局轮询与 Bot 工厂</CardTitle>
            <span className="text-[11px] text-muted-foreground">合并频道去重拉取</span>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="set-poll-sec">消息轮询间隔（秒，3~60）</Label>
              <Input
                id="set-poll-sec"
                type="number"
                min={3}
                max={60}
                value={pollSec}
                onChange={(e) => setPollSec(e.target.value)}
              />
            </div>

            <Collapsible
              open={factoryOpen}
              onOpenChange={setFactoryOpen}
              className="rounded-md border border-border bg-secondary/35 px-2.5 py-2"
            >
              <CollapsibleTrigger asChild>
                <button
                  type="button"
                  className="flex w-full items-center justify-between text-left text-xs font-medium text-foreground cursor-pointer"
                >
                  <span className="flex items-center gap-1.5">
                    <Wand2 className="h-3.5 w-3.5 text-primary" />
                    <span>
                      {appFactory?.configured
                        ? `App Factory 凭证（已配置 ${appFactory.refreshTokenMasked || appFactory.configTokenMasked}）`
                        : 'App Factory 凭证（未配置）'}
                    </span>
                  </span>
                  <ChevronDown
                    className={cn(
                      'h-3.5 w-3.5 text-muted-foreground transition-transform',
                      factoryOpen && 'rotate-180'
                    )}
                  />
                </button>
              </CollapsibleTrigger>
              <CollapsibleContent className="space-y-2 pt-2.5">
                <div className="space-y-1.5">
                  <Label htmlFor="set-factory-refresh">App Configuration Refresh Token (xoxe-1-...)</Label>
                  <Input
                    id="set-factory-refresh"
                    type="password"
                    value={factoryRefreshInput}
                    onChange={(e) => setFactoryRefreshInput(e.target.value)}
                    placeholder="xoxe-1-..."
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="set-factory-token">Config Access Token（可选）</Label>
                  <Input
                    id="set-factory-token"
                    type="password"
                    value={factoryTokenInput}
                    onChange={(e) => setFactoryTokenInput(e.target.value)}
                    placeholder="xoxe.xoxp-..."
                  />
                </div>
                <div className="flex items-center gap-1.5">
                  <Button
                    size="xs"
                    disabled={!factoryRefreshInput.trim() && !factoryTokenInput.trim()}
                    onClick={async () => {
                      await onSaveAppFactory({
                        configRefreshToken: factoryRefreshInput.trim() || undefined,
                        configToken: factoryTokenInput.trim() || undefined,
                      });
                      setFactoryRefreshInput('');
                      setFactoryTokenInput('');
                    }}
                  >
                    保存凭证
                  </Button>
                  {appFactory?.configured ? (
                    <Button
                      variant="ghost"
                      size="xs"
                      onClick={() => void onSaveAppFactory({ clear: true })}
                    >
                      清空
                    </Button>
                  ) : null}
                </div>
              </CollapsibleContent>
            </Collapsible>
          </CardContent>
        </Card>

        <Button
          id="btn-save-settings"
          className="w-full"
          disabled={saving}
          onClick={() => void handleSave()}
        >
          {saving ? '保存中...' : '保存设置'}
        </Button>

        {syncMsg ? (
          <div id="settings-sync-msg" className="text-[11px] text-muted-foreground">
            {syncMsg}
          </div>
        ) : null}

        {/* 4. Identity Inbox / Wakeup Logs */}
        {boundIdentity ? (
          <Card>
            <CardHeader>
              <CardTitle>投递记录 (identity_inbox)</CardTitle>
              <Button
                id="btn-clear-logs"
                variant="outline"
                size="xs"
                onClick={() => void onClearLogs(boundIdentity.id)}
                title="清空投递记录"
              >
                <Trash2 className="h-3 w-3" />
                <span>清空记录</span>
              </Button>
            </CardHeader>
            <CardContent>
              <div id="wakeup-logs" className="space-y-1.5">
                {inboxItems.length === 0 ? (
                  <p className="text-[11px] text-muted-foreground">暂无唤醒记录</p>
                ) : (
                  inboxItems.map((w) => {
                    const time = new Date(w.created_at).toLocaleTimeString([], { hour12: false });
                    return (
                      <div
                        key={w.id}
                        className="rounded-md border border-border bg-secondary/35 px-2.5 py-1.5 text-[11px]"
                      >
                        <div className="font-medium text-foreground">
                          {`[${time}] ${String(w.status || '').toUpperCase()} / ${w.channel_id} / ${w.matched_rule}`}
                        </div>
                        <div className="text-muted-foreground">
                          {`${w.delivery_mode || 'queue'}${w.detail ? ` -> ${w.detail}` : ''}`}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </CardContent>
          </Card>
        ) : null}
      </div>
    </section>
  );
}
