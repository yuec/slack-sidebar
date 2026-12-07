import { useEffect, useState } from 'react';
import { ChevronDown, Copy, ExternalLink, LogIn, LogOut, Trash2, X } from 'lucide-react';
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
  AuthNotice,
  OAuthStatus,
  SafeConfig,
  SelfIdentity,
  WakeupLogEntry,
} from '@/types';

interface SettingsSheetProps {
  open: boolean;
  clientUiVersion: string;
  config: SafeConfig | null;
  selfIdentity: SelfIdentity | null;
  oauthStatus: OAuthStatus | null;
  authNotice: AuthNotice | null;
  wakeupLogs: WakeupLogEntry[];
  onClose: () => void;
  onStartOAuth: () => void;
  onReopenOAuthUrl: (url: string) => void;
  onCopyOAuthUrl: (url: string) => void;
  onCancelOAuth: () => void;
  onSignOut: () => Promise<void>;
  onSaveSettings: (patch: {
    demoMode: boolean;
    pollIntervalSec: number;
    wakeup: {
      enabled: boolean;
      mode: string;
      targetConversationId: string;
      triggerOnSelfMention: boolean;
      triggerOnDirectMessage: boolean;
      triggerOnAllMessages: boolean;
      activeChannelOnly: boolean;
      watchedChannelsOnly: boolean;
      triggerKeywords: string;
      cooldownSec: number;
    };
  }) => Promise<string>;
  onClearLogs: () => Promise<void>;
}

const MODE_DESCRIPTIONS: Record<string, string> = {
  'active-pane':
    '仅当本对话右侧边栏当前选中的频道/私信收到匹配消息（含主消息与线程回复）时，精准唤醒当前对话。',
  'send-message':
    '由后台 Sidecar 通过 agentapi send-message 追加到下方指定的 Antigravity Conversation ID。',
  'new-conversation':
    '由后台 Sidecar 通过 agentapi new-conversation 为每条触发消息新建一个 Antigravity 对话。',
};

export function SettingsSheet({
  open,
  clientUiVersion,
  config,
  selfIdentity,
  oauthStatus,
  authNotice,
  wakeupLogs,
  onClose,
  onStartOAuth,
  onReopenOAuthUrl,
  onCopyOAuthUrl,
  onCancelOAuth,
  onSignOut,
  onSaveSettings,
  onClearLogs,
}: SettingsSheetProps) {
  const [wakeEnabled, setWakeEnabled] = useState(false);
  const [wakeMode, setWakeMode] = useState('active-pane');
  const [wakeConv, setWakeConv] = useState('');
  const [wakeSelfMention, setWakeSelfMention] = useState(true);
  const [wakeDm, setWakeDm] = useState(true);
  const [wakeAll, setWakeAll] = useState(false);
  const [wakeActiveOnly, setWakeActiveOnly] = useState(true);
  const [wakeWatched, setWakeWatched] = useState(false);
  const [wakeKeywords, setWakeKeywords] = useState('');
  const [wakeCooldown, setWakeCooldown] = useState('0');
  const [pollSec, setPollSec] = useState('3');
  const [demoMode, setDemoMode] = useState(true);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [syncMsg, setSyncMsg] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open || !config) return;
    const w = config.wakeup || {};
    setWakeEnabled(Boolean(w.enabled));
    setWakeMode(w.mode || 'active-pane');
    setWakeConv(w.targetConversationId || '');
    setWakeSelfMention(w.triggerOnSelfMention !== false);
    setWakeDm(w.triggerOnDirectMessage !== false);
    setWakeAll(Boolean(w.triggerOnAllMessages));
    setWakeActiveOnly(w.activeChannelOnly !== false);
    setWakeWatched(Boolean(w.watchedChannelsOnly));
    const kwList = Array.isArray(w.triggerKeywords) ? w.triggerKeywords : [];
    setWakeKeywords(kwList.join(', '));
    setWakeCooldown(String(Number(w.cooldownSec ?? 0)));
    setPollSec(String(config.pollIntervalSec || 3));
    setDemoMode(Boolean(config.demoMode));
  }, [open, config]);

  useEffect(() => {
    if (open) {
      setAdvancedOpen(false);
      setSyncMsg('');
    }
  }, [open]);

  if (!open) return null;

  const isLoggedIn = Boolean(!config?.demoMode && config?.hasUserToken);
  const oauthWaiting = oauthStatus?.status === 'waiting' || oauthStatus?.status === 'exchanging';

  const idLabel =
    selfIdentity?.displayName || selfIdentity?.name || selfIdentity?.userId || 'Slack 用户';
  const metaParts: string[] = [];
  if (selfIdentity?.userId) metaParts.push(selfIdentity.userId);
  if (config?.teamName) metaParts.push(config.teamName);
  metaParts.push(`自动同步 ${config?.pollIntervalSec || 3}s`);

  let accountBadgeVariant: 'secondary' | 'destructive' | 'success' = 'secondary';
  let accountBadgeText = '未登录 (Demo)';
  if (isLoggedIn && authNotice) {
    accountBadgeVariant = 'destructive';
    accountBadgeText = '登录已过期';
  } else if (isLoggedIn) {
    accountBadgeVariant = 'success';
    accountBadgeText = `自动同步 ${config?.pollIntervalSec || 3}s`;
  }

  let selfPillText = '当前本人账号：等待 Sidecar 同步身份...';
  if (config?.demoMode) {
    selfPillText = '当前身份：Demo 演示账号 (@you)';
  } else if (selfIdentity?.userId) {
    selfPillText = `当前本人账号：@${idLabel} (${selfIdentity.userId})`;
  }

  const parsedKwList = wakeKeywords
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const cdNum = Number(wakeCooldown || 0);
  const advParts: string[] = [];
  if (parsedKwList.length) advParts.push(`${parsedKwList.length} 个关键词`);
  if (cdNum > 0) advParts.push(`冷却 ${cdNum}s`);

  async function handleSave() {
    setSaving(true);
    try {
      const rawCooldown = wakeCooldown.trim();
      const cooldownSec = rawCooldown === '' ? 0 : Math.max(0, Number(rawCooldown) || 0);
      const resultMsg = await onSaveSettings({
        demoMode,
        pollIntervalSec: Math.max(3, Math.min(60, Number(pollSec) || 3)),
        wakeup: {
          enabled: wakeEnabled,
          mode: wakeMode,
          targetConversationId: wakeConv.trim(),
          triggerOnSelfMention: wakeSelfMention,
          triggerOnDirectMessage: wakeDm,
          triggerOnAllMessages: wakeAll,
          activeChannelOnly: wakeMode === 'active-pane' ? true : wakeActiveOnly,
          watchedChannelsOnly: wakeWatched,
          triggerKeywords: wakeKeywords,
          cooldownSec,
        },
      });
      setSyncMsg(resultMsg);
    } catch (err) {
      setSyncMsg(`保存失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  }

  async function handleSignOutClick() {
    try {
      await onSignOut();
      setSyncMsg('已退出当前 Slack 账号，可随时再次一键登录。');
    } catch {
      // handled in parent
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
        {/* Slack Account Card */}
        <Card id="settings-account-card">
          <CardHeader>
            <CardTitle>Slack 账号</CardTitle>
            <Badge id="account-transport-badge" variant={accountBadgeVariant}>
              {accountBadgeText}
            </Badge>
          </CardHeader>
          <CardContent className="space-y-2.5">
            {isLoggedIn ? (
              <div id="account-logged-in" className="space-y-2.5">
                <div className="flex items-center gap-2.5">
                  <Avatar id="account-avatar" className="h-9 w-9">
                    <AvatarFallback
                      style={{ backgroundColor: avatarColor(selfIdentity?.userId || idLabel) }}
                    >
                      {avatarInitials(idLabel)}
                    </AvatarFallback>
                  </Avatar>
                  <div className="min-w-0 flex-1">
                    <div id="account-name" className="truncate text-[13px] font-semibold">
                      {idLabel.startsWith('@') ? idLabel : `@${idLabel}`}
                    </div>
                    <div id="account-meta" className="truncate text-[11px] text-muted-foreground">
                      {metaParts.join(' / ')}
                    </div>
                  </div>
                </div>

                {authNotice?.message ? (
                  <div
                    id="account-auth-notice"
                    className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-[11px] text-destructive"
                  >
                    {authNotice.message}
                  </div>
                ) : null}

                <div className="flex items-center gap-2">
                  <Button id="btn-oauth-relogin" variant="outline" size="xs" onClick={onStartOAuth}>
                    切换 / 重新登录
                  </Button>
                  <Button
                    id="btn-sign-out"
                    variant="destructive"
                    size="xs"
                    onClick={() => void handleSignOutClick()}
                  >
                    <LogOut className="h-3 w-3" />
                    <span>退出登录</span>
                  </Button>
                </div>
              </div>
            ) : null}

            {!isLoggedIn || oauthWaiting ? (
              <div id="oauth-login-box" className="space-y-2">
                {!oauthWaiting ? (
                  <Button id="btn-oauth-login" className="w-full" onClick={onStartOAuth}>
                    <LogIn className="h-3.5 w-3.5" />
                    <span>使用 Slack 一键登录</span>
                  </Button>
                ) : null}
                <p className="text-[11px] text-muted-foreground">
                  纯用户身份 PKCE 授权，无需创建 App 或填写任何密钥。
                </p>

                {oauthWaiting ? (
                  <div
                    id="oauth-waiting-box"
                    className="space-y-2 rounded-md border border-border bg-secondary/50 p-2.5"
                  >
                    <div className="relative h-0.5 w-full overflow-hidden rounded-full bg-muted">
                      <div className="thin-progress-bar h-full w-1/3 rounded-full bg-primary" />
                    </div>
                    <div id="oauth-waiting-text" className="text-xs font-medium text-foreground">
                      {oauthStatus?.status === 'exchanging'
                        ? '已收到回调，正在换取 Slack 凭证并同步工作区...'
                        : '正在等待浏览器完成 Slack 授权...'}
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      <Button
                        id="btn-oauth-reopen"
                        variant="outline"
                        size="xs"
                        onClick={() =>
                          oauthStatus?.authorizeUrl && onReopenOAuthUrl(oauthStatus.authorizeUrl)
                        }
                      >
                        <ExternalLink className="h-3 w-3" />
                        <span>重新打开授权页</span>
                      </Button>
                      <Button
                        id="btn-oauth-copy-url"
                        variant="outline"
                        size="xs"
                        onClick={() =>
                          oauthStatus?.authorizeUrl && onCopyOAuthUrl(oauthStatus.authorizeUrl)
                        }
                      >
                        <Copy className="h-3 w-3" />
                        <span>复制链接</span>
                      </Button>
                      <Button id="btn-oauth-cancel" variant="ghost" size="xs" onClick={onCancelOAuth}>
                        取消
                      </Button>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}
          </CardContent>
        </Card>

        {/* 1. Wakeup Mode */}
        <Card>
          <CardHeader>
            <CardTitle>1. 唤醒方式</CardTitle>
            <span className="text-[11px] text-muted-foreground">选择触发目标</span>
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

            <div id="wake-config-body" className={cn('space-y-2.5', !wakeEnabled && 'opacity-55')}>
              <div className="space-y-1.5">
                <Label htmlFor="set-wake-mode">唤醒模式</Label>
                <Select value={wakeMode} onValueChange={setWakeMode}>
                  <SelectTrigger id="set-wake-mode">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="active-pane">当前对话（侧边栏联动 / 推荐）</SelectItem>
                    <SelectItem value="send-message">指定对话（后台 Sidecar / agentapi）</SelectItem>
                    <SelectItem value="new-conversation">新建对话（后台 Sidecar / agentapi）</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div
                id="wake-mode-desc"
                className="rounded-md border border-border bg-secondary/45 px-2.5 py-2 text-[11px] text-muted-foreground"
              >
                {MODE_DESCRIPTIONS[wakeMode] || MODE_DESCRIPTIONS['active-pane']}
              </div>

              {wakeMode === 'send-message' ? (
                <div id="wake-send-msg-fields" className="space-y-2.5 pt-0.5">
                  <div className="space-y-1.5">
                    <Label htmlFor="set-wake-conv">目标 Conversation ID</Label>
                    <Input
                      id="set-wake-conv"
                      value={wakeConv}
                      onChange={(e) => setWakeConv(e.target.value)}
                      placeholder="如 b7012c3b-..."
                    />
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <Label htmlFor="set-wake-active-only" className="cursor-pointer font-normal">
                      仅当右侧边栏当前选中该频道时唤醒
                    </Label>
                    <Switch
                      id="set-wake-active-only"
                      checked={wakeActiveOnly}
                      onCheckedChange={setWakeActiveOnly}
                    />
                  </div>
                </div>
              ) : null}

              {wakeMode !== 'active-pane' ? (
                <div id="wake-bg-scope-fields" className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <Label htmlFor="set-wake-watched" className="cursor-pointer font-normal">
                      仅在已加星标（★）的频道触发
                    </Label>
                    <Switch
                      id="set-wake-watched"
                      checked={wakeWatched}
                      onCheckedChange={setWakeWatched}
                    />
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    后台模式推荐开启，避免非关注群消息误触发。
                  </p>
                </div>
              ) : null}
            </div>
          </CardContent>
        </Card>

        {/* 2. Triggers */}
        <Card id="settings-card-triggers" className={cn(!wakeEnabled && 'opacity-55')}>
          <CardHeader>
            <CardTitle>2. 触发条件</CardTitle>
            <span className="text-[11px] text-muted-foreground">主消息与线程回复均生效</span>
          </CardHeader>
          <CardContent className="space-y-3">
            <div
              id="wake-self-identity-pill"
              className="rounded-md border border-border bg-secondary/50 px-2.5 py-1.5 text-[11px] font-medium text-foreground"
            >
              {selfPillText}
            </div>

            <div className="space-y-2.5">
              <div className="space-y-0.5">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="set-wake-self-mention" className="font-semibold cursor-pointer">
                    被 @我 时触发
                  </Label>
                  <Switch
                    id="set-wake-self-mention"
                    checked={wakeSelfMention}
                    onCheckedChange={setWakeSelfMention}
                  />
                </div>
                <p className="text-[11px] text-muted-foreground">
                  自动匹配你的 Slack 真实 ID 与当前昵称（群聊与线程均适用）。
                </p>
              </div>

              <div className="space-y-0.5">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="set-wake-dm" className="font-semibold cursor-pointer">
                    收到私信 (1:1 DM) 时触发
                  </Label>
                  <Switch id="set-wake-dm" checked={wakeDm} onCheckedChange={setWakeDm} />
                </div>
                <p className="text-[11px] text-muted-foreground">
                  他人私聊发送消息时，无需 @我 直接触发唤醒。
                </p>
              </div>

              <div className="space-y-0.5">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="set-wake-all" className="font-normal cursor-pointer">
                    接收当前频道的所有消息（含未 @我）
                  </Label>
                  <Switch id="set-wake-all" checked={wakeAll} onCheckedChange={setWakeAll} />
                </div>
                <p className="text-[11px] text-muted-foreground">
                  开启后，选中频道内他人发出的每条消息都会唤醒当前对话。
                </p>
              </div>
            </div>

            <Collapsible
              id="wake-advanced-details"
              open={advancedOpen}
              onOpenChange={setAdvancedOpen}
              className="rounded-md border border-border bg-secondary/35 px-2.5 py-2"
            >
              <CollapsibleTrigger asChild>
                <button
                  type="button"
                  className="flex w-full items-center justify-between text-left text-xs font-medium text-foreground cursor-pointer"
                >
                  <span id="wake-advanced-summary-text">
                    {advParts.length
                      ? `高级过滤（${advParts.join(' / ')}）`
                      : '高级过滤（关键词 / 冷却防刷屏）'}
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
                  <Label htmlFor="set-wake-keywords">
                    额外触发关键词（可选，逗号分隔，留空即可）
                  </Label>
                  <Input
                    id="set-wake-keywords"
                    value={wakeKeywords}
                    onChange={(e) => setWakeKeywords(e.target.value)}
                    placeholder="例如：urgent, 紧急（留空则不限制）"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="set-wake-cooldown">同频道唤醒冷却（秒，0 表示不冷却）</Label>
                  <Input
                    id="set-wake-cooldown"
                    type="number"
                    min={0}
                    max={3600}
                    value={wakeCooldown}
                    onChange={(e) => setWakeCooldown(e.target.value)}
                  />
                </div>
              </CollapsibleContent>
            </Collapsible>
          </CardContent>
        </Card>

        {/* 3. Sync Settings */}
        <Card>
          <CardHeader>
            <CardTitle>3. 同步设置</CardTitle>
            <span className="text-[11px] text-muted-foreground">纯用户身份轮询</span>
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

            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="set-demo-mode" className="cursor-pointer font-normal">
                启用 Demo 演示模式（关闭后使用已登录的 Slack 账号）
              </Label>
              <Switch id="set-demo-mode" checked={demoMode} onCheckedChange={setDemoMode} />
            </div>
          </CardContent>
        </Card>

        <Button
          id="btn-save-settings"
          className="w-full"
          disabled={saving}
          onClick={() => void handleSave()}
        >
          {saving ? '保存并同步中...' : '保存设置并同步'}
        </Button>

        {syncMsg ? (
          <div id="settings-sync-msg" className="text-[11px] text-muted-foreground">
            {syncMsg}
          </div>
        ) : null}

        {/* Wakeup Logs */}
        <Card>
          <CardHeader>
            <CardTitle>最近唤醒记录 (wakeup_log)</CardTitle>
            <Button
              id="btn-clear-logs"
              variant="outline"
              size="xs"
              onClick={() => void onClearLogs()}
              title="清空最近唤醒记录"
            >
              <Trash2 className="h-3 w-3" />
              <span>清空记录</span>
            </Button>
          </CardHeader>
          <CardContent>
            <div id="wakeup-logs" className="space-y-1.5">
              {wakeupLogs.length === 0 ? (
                <p className="text-[11px] text-muted-foreground">暂无唤醒记录</p>
              ) : (
                wakeupLogs.map((w, idx) => {
                  const time = new Date(w.created_at).toLocaleTimeString([], { hour12: false });
                  return (
                    <div
                      key={`${w.id ?? idx}-${w.created_at}`}
                      className="rounded-md border border-border bg-secondary/35 px-2.5 py-1.5 text-[11px]"
                    >
                      <div className="font-medium text-foreground">
                        {`[${time}] ${String(w.status || '').toUpperCase()} / ${w.channel_id} / ${w.matched_rule}`}
                      </div>
                      <div className="text-muted-foreground">
                        {`${w.command_mode}${w.detail ? ` → ${w.detail}` : ''}`}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </CardContent>
        </Card>
      </div>
    </section>
  );
}
