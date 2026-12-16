import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  applyDocumentTheme,
  applyHostStyleVariables,
  type App as McpApp,
  useApp,
  useDocumentTheme,
  useHostStyles,
} from '@modelcontextprotocol/ext-apps/react';
import { Banners } from '@/components/Banners';
import { CapabilitiesSheet } from '@/components/CapabilitiesSheet';
import { ChannelSidebar } from '@/components/ChannelSidebar';
import { IdentityOnboarding } from '@/components/IdentityOnboarding';
import { LeaveChannelBar, type LeaveChannelResult } from '@/components/LeaveChannelBar';
import { MessageComposer, type SendResult } from '@/components/MessageComposer';
import {
  AttachmentsProvider,
  type AttachmentsApi,
  type FilePreviewResult,
} from '@/components/MessageAttachments';
import { MessageList } from '@/components/MessageList';
import { MessageSearchBar } from '@/components/MessageSearchBar';
import { QuickStrip } from '@/components/QuickStrip';
import { SearchResultsPane } from '@/components/SearchResultsPane';
import { SettingsSheet } from '@/components/SettingsSheet';
import { ThreadSheet } from '@/components/ThreadSheet';
import { ToastBanner } from '@/components/ToastBanner';
import { TopBar } from '@/components/TopBar';
import { WaitChannelView } from '@/components/WaitChannelView';
import { BotScopeNotice, type BotScopeActions, type GrantAccess } from '@/components/BotScopeNotice';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { TooltipProvider } from '@/components/ui/tooltip';
import { buildQuotedPayload, buildTranscript, displayChannelTitle } from '@/lib/utils';
import type {
  ActiveView,
  AuthNotice,
  CapabilitiesCatalog,
  ConfigSchemaField,
  HostAdapterInfo,
  HostProfile,
  HostCapabilities,
  IdentityStage,
  InboxItem,
  OAuthStatus,
  PendingWakeup,
  PublicChannelOption,
  QuoteItem,
  SafeAppFactory,
  SafeConfig,
  SafeIdentity,
  SearchResultMessage,
  SelfIdentity,
  SidecarHealth,
  SlackChannel,
  SlackMessage,
  SlackUser,
  UiPayload,
} from './types';
import { classifySlackToken, isOAuthPending, type PanelCall } from '../client/panel-client';

const CLIENT_UI_VERSION = __SLACK_SIDEBAR_UI_VERSION__;
// How often, and for how long, to look for scopes while an app is installed again.
const SCOPE_POLL_MS = 5_000;
const SCOPE_WATCH_MS = 10 * 60_000;
// Uploading takes longer than the minute a tool call gets by default.
const SEND_FILES_TIMEOUT_MS = 180_000;

async function toPanelFile(file: File) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let raw = '';
  for (let i = 0; i < bytes.length; i += 0x8000) raw += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { name: file.name, data: btoa(raw) };
}

function PanelProviders({
  attachments,
  children,
}: {
  attachments: AttachmentsApi;
  children: React.ReactNode;
}) {
  return (
    <TooltipProvider delayDuration={300}>
      <AttachmentsProvider value={attachments}>{children}</AttachmentsProvider>
    </TooltipProvider>
  );
}

export function App() {
  const paneId = useMemo(
    () =>
      globalThis.crypto?.randomUUID?.() ||
      `pane-${Math.random().toString(36).slice(2)}-${Date.now()}`,
    []
  );

  const [stage, setStage] = useState<IdentityStage>('unbound');
  const [boundIdentity, setBoundIdentity] = useState<SafeIdentity | null>(null);
  const [identities, setIdentities] = useState<SafeIdentity[]>([]);
  const [appFactory, setAppFactory] = useState<SafeAppFactory | null>(null);
  const [hostProfile, setHostProfile] = useState<HostProfile | null>(null);
  const [currentThreadId, setCurrentThreadId] = useState('');
  // Before the first state arrives, keep links in the system browser.
  const useSystemBrowser = hostProfile?.opensSystemBrowser ?? true;
  const [manualUrl, setManualUrl] = useState('');
  const [hostAdapters, setHostAdapters] = useState<HostAdapterInfo[]>([]);
  const [inboxItems, setInboxItems] = useState<InboxItem[]>([]);
  const [blockedThreads, setBlockedThreads] = useState<InboxItem[]>([]);
  const [autoHandshake, setAutoHandshake] = useState(true);

  const [channels, setChannels] = useState<SlackChannel[]>([]);
  const [users, setUsers] = useState<SlackUser[]>([]);
  const [activeView, setActiveView] = useState<ActiveView>({ channelId: null, threadTs: null });
  const [activeChannel, setActiveChannel] = useState<SlackChannel | null>(null);
  const [leaveOpen, setLeaveOpen] = useState(false);
  // The scope notice over the conversation, from the press that asked for it.
  // The settings and step 3 hold their own.
  const [scopeNoticeOpen, setScopeNoticeOpen] = useState(false);
  const scopeWatchRef = useRef<number | null>(null);
  const [messages, setMessages] = useState<SlackMessage[]>([]);
  const [threadMessages, setThreadMessages] = useState<SlackMessage[]>([]);
  const [composerQuote, setComposerQuote] = useState<QuoteItem | null>(null);
  const [threadQuote, setThreadQuote] = useState<QuoteItem | null>(null);
  const [composerFocusSignal, setComposerFocusSignal] = useState(0);
  const [threadFocusSignal, setThreadFocusSignal] = useState(0);
  const [threadLoading, setThreadLoading] = useState(false);
  const [threadSyncNote, setThreadSyncNote] = useState('');
  const [oauthStatus, setOauthStatus] = useState<OAuthStatus | null>(null);
  const [authNotice, setAuthNotice] = useState<AuthNotice | null>(null);
  const [sidecar, setSidecar] = useState<SidecarHealth | null>(null);
  const [config, setConfig] = useState<SafeConfig | null>(null);
  const [configSchema, setConfigSchema] = useState<ConfigSchemaField[]>([]);
  const [capabilitiesCatalog, setCapabilitiesCatalog] = useState<CapabilitiesCatalog | null>(null);
  const [selfIdentity, setSelfIdentity] = useState<SelfIdentity | null>(null);
  const [serverPluginVersion, setServerPluginVersion] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [msgSearchOpen, setMsgSearchOpen] = useState(false);
  const [msgSearchQuery, setMsgSearchQuery] = useState('');
  const [msgSearchScope, setMsgSearchScope] = useState<'channel' | 'workspace'>('channel');
  const [msgSearchFilterOnly, setMsgSearchFilterOnly] = useState(false);
  const [msgSearchUseApi, setMsgSearchUseApi] = useState(false);
  const [msgSearchFocusSignal, setMsgSearchFocusSignal] = useState(0);
  const [activeMatchIdx, setActiveMatchIdx] = useState(0);
  const [showExtraChannelHits, setShowExtraChannelHits] = useState(false);
  const [remoteSearchResults, setRemoteSearchResults] = useState<SearchResultMessage[]>([]);
  const [remoteSearchLoading, setRemoteSearchLoading] = useState(false);
  const [remoteSearchUsedApi, setRemoteSearchUsedApi] = useState(false);
  const [remoteSearchError, setRemoteSearchError] = useState<string | undefined>(undefined);
  const [pendingJumpTs, setPendingJumpTs] = useState<string | null>(null);
  const [threadJumpTs, setThreadJumpTs] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [capsOpen, setCapsOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [bootstrapped, setBootstrapped] = useState(false);
  // Step 3 of setup: an identity bound while the panel is open, whether
  // created, imported or logged in, picks its channel before the chat opens.
  const [pickingChannel, setPickingChannel] = useState(false);
  const bootstrappedRef = useRef(false);
  const [toast, setToast] = useState<string | null>(null);
  const [hostCapabilities, setHostCapabilities] = useState<HostCapabilities>(null);

  const appRef = useRef<McpApp | null>(null);
  const hostCapsRef = useRef<HostCapabilities>(null);
  const seqRef = useRef(0);
  const boundIdentityIdRef = useRef<string | null>(null);
  const activeChannelIdRef = useRef<string | null>(null);
  const activeThreadTsRef = useRef<string | null>(null);
  const activeChannelRef = useRef<SlackChannel | null>(null);
  const autoHandshakeRef = useRef(true);
  const handshakenIdentitiesRef = useRef<Set<string>>(new Set());
  const pollingRef = useRef(false);
  const threadRequestIdRef = useRef(0);
  const searchReqIdRef = useRef(0);
  const threadSyncedAtRef = useRef<Map<string, number>>(new Map());
  const oauthPollTimerRef = useRef<number | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const threadIdRef = useRef('');

  useEffect(() => {
    autoHandshakeRef.current = autoHandshake;
  }, [autoHandshake]);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
    }, 2600);
  }, []);

  const mergePayload = useCallback((data: UiPayload | undefined | null) => {
    if (!data || typeof data !== 'object') return;
    if (data.stage) setStage(data.stage);
    if (data.currentThreadId) {
      threadIdRef.current = data.currentThreadId;
      setCurrentThreadId(data.currentThreadId);
    }
    if ('boundIdentity' in data) {
      const nextBound = data.boundIdentity ?? null;
      if (!nextBound) {
        setPickingChannel(false);
        setScopeNoticeOpen(false);
      } else if (bootstrappedRef.current && !boundIdentityIdRef.current) setPickingChannel(true);
      setBoundIdentity(nextBound);
      boundIdentityIdRef.current = nextBound?.id ?? null;
    }
    if (Array.isArray(data.identities)) setIdentities(data.identities);
    if (data.appFactory) setAppFactory(data.appFactory);
    if (data.hostProfile) setHostProfile(data.hostProfile);
    if (Array.isArray(data.hostAdapters)) setHostAdapters(data.hostAdapters);
    if (Array.isArray(data.inboxItems)) setInboxItems(data.inboxItems);
    if (Array.isArray(data.blockedThreads)) setBlockedThreads(data.blockedThreads);
    if (Array.isArray(data.channels)) setChannels(data.channels);
    if (Array.isArray(data.users)) setUsers(data.users);
    if (data.activeView) {
      setActiveView(data.activeView);
      activeChannelIdRef.current = data.activeView.channelId ?? null;
      activeThreadTsRef.current = data.activeView.threadTs ?? null;
    }
    if ('activeChannel' in data) {
      const nextCh = data.activeChannel ?? null;
      setActiveChannel(nextCh);
      activeChannelRef.current = nextCh;
      activeChannelIdRef.current = nextCh?.id ?? null;
    }
    if (Array.isArray(data.messages)) setMessages(data.messages);
    if (Array.isArray(data.threadMessages)) setThreadMessages(data.threadMessages);
    if (data.sidecar) setSidecar(data.sidecar);
    if ('authNotice' in data) setAuthNotice(data.authNotice || null);
    if (data.oauthStatus) {
      setOauthStatus(data.oauthStatus);
      const { status, authorizeUrl } = data.oauthStatus;
      if (authorizeUrl && status !== 'waiting') {
        setManualUrl((current) => current === authorizeUrl ? '' : current);
      }
    }
    if (data.config) setConfig(data.config);
    if (Array.isArray(data.configSchema)) setConfigSchema(data.configSchema);
    if (data.capabilities) setCapabilitiesCatalog(data.capabilities);
    if ('selfIdentity' in data) setSelfIdentity(data.selfIdentity ?? null);
    if (data.pluginVersion) setServerPluginVersion(data.pluginVersion);
    if (typeof data.seq === 'number') seqRef.current = data.seq;
  }, []);

  const { app, isConnected, error } = useApp({
    appInfo: { name: 'Slack Sidebar', version: CLIENT_UI_VERSION },
    capabilities: { availableDisplayModes: ['inline', 'fullscreen'] },
    autoResize: false,
    onAppCreated: (createdApp) => {
      createdApp.ontoolinput = () => {};
      createdApp.ontoolresult = (result) => {
        const data = result?.structuredContent as UiPayload | undefined;
        mergePayload(data);
      };
      createdApp.onhostcontextchanged = (ctx) => {
        if (ctx?.theme) {
          applyDocumentTheme(ctx.theme);
          document.documentElement.classList.toggle('dark', ctx.theme === 'dark');
        }
        if (ctx?.styles?.variables) {
          applyHostStyleVariables(ctx.styles.variables);
        }
      };
    },
  });

  useHostStyles(app, app?.getHostContext());
  const docTheme = useDocumentTheme();

  useEffect(() => {
    document.documentElement.classList.toggle('dark', docTheme === 'dark');
  }, [docTheme]);

  useEffect(() => {
    appRef.current = app;
    if (app) {
      const caps = (app.getHostCapabilities() as HostCapabilities) || null;
      hostCapsRef.current = caps;
      setHostCapabilities(caps);
      const ctx = app.getHostContext();
      if (ctx?.theme) {
        applyDocumentTheme(ctx.theme);
        document.documentElement.classList.toggle('dark', ctx.theme === 'dark');
      }
      if (ctx?.styles?.variables) {
        applyHostStyleVariables(ctx.styles.variables);
      }
    }
  }, [app]);

  useEffect(() => {
    return () => {
      if (oauthPollTimerRef.current) window.clearInterval(oauthPollTimerRef.current);
      if (scopeWatchRef.current) window.clearInterval(scopeWatchRef.current);
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  // Tool names and arguments are checked against the server's tool list
  // (src/client/protocol.d.ts).
  const callAppTool: PanelCall<{ applyPayload?: boolean; timeout?: number }> = useCallback(
    async (name, args, { applyPayload = true, timeout } = {}) => {
      const currentApp = appRef.current;
      if (!currentApp) throw new Error('尚未连接到 Slack Sidebar MCP Server');
      const payload: Record<string, unknown> = { ...args };
      if (name === 'app_get_bootstrap') {
        const mode = currentApp.getHostContext()?.displayMode;
        if (mode) payload.displayMode = mode;
      }
      const res = await currentApp.callServerTool({ name, arguments: payload }, timeout ? { timeout } : undefined);
      if (res?.isError) {
        const firstText = res.content?.[0] && 'text' in res.content[0] ? res.content[0].text : '';
        throw new Error(String(firstText || '操作失败'));
      }
      const sc = res?.structuredContent as UiPayload | undefined;
      if (applyPayload && sc) {
        mergePayload(sc);
      }
      return sc;
    },
    [mergePayload]
  );

  const copyTextSafe = useCallback(
    async (text: string, okMsg = '已复制到剪贴板') => {
      const content = String(text || '');
      if (!content) return false;
      try {
        if (!navigator.clipboard?.writeText) return false;
        await navigator.clipboard.writeText(content);
        if (okMsg) showToast(okMsg);
        return true;
      } catch {
        return false;
      }
    },
    [showToast]
  );

  const openExternalUrl = useCallback(
    async (url: string) => {
      const target = String(url || '').trim();
      if (!target) return false;
      if (useSystemBrowser) {
        // ChatGPT can route both ui/open-link and window.open to its built-in browser.
        setManualUrl('');
        try {
          await callAppTool('app_open_external_url', { url: target }, { applyPayload: false });
          return true;
        } catch {
          setManualUrl(target);
          return false;
        }
      }
      try {
        if (hostCapsRef.current?.openLinks && appRef.current?.openLink) {
          const res = await appRef.current.openLink({ url: target });
          if (!res?.isError) return true;
        }
      } catch {
        // fall through
      }
      try {
        const win = window.open(target, '_blank', 'noopener,noreferrer');
        if (win) return true;
      } catch {
        // fall through
      }
      const copied = await copyTextSafe(target, '未能直接拉起浏览器，已复制链接，请手动粘贴打开');
      if (!copied) showToast('无法自动打开链接，请手动复制访问');
      return false;
    },
    [callAppTool, copyTextSafe, showToast, useSystemBrowser]
  );

  const maybeSendHandshake = useCallback(
    async (identityId: string | undefined | null, prompt: string | undefined | null, forceSend = false) => {
      if (!identityId || !prompt) return;
      if (!forceSend && !autoHandshakeRef.current) return;
      if (!hostCapsRef.current?.message || !appRef.current) return;
      if (!forceSend && handshakenIdentitiesRef.current.has(identityId)) return;

      handshakenIdentitiesRef.current.add(identityId);
      try {
        await appRef.current.sendMessage({
          role: 'user',
          content: [{ type: 'text', text: prompt }],
        });
        if (forceSend) {
          showToast('已向当前对话发送身份握手同步');
        }
      } catch {
        if (!forceSend) {
          handshakenIdentitiesRef.current.delete(identityId);
        }
      }
    },
    [showToast]
  );

  const dispatchPendingWakeups = useCallback(
    async (items: PendingWakeup[]) => {
      if (!Array.isArray(items) || items.length === 0) return;
      if (!hostCapsRef.current?.message || !appRef.current) return;

      for (const item of items) {
        if (!item || item.identityId !== boundIdentityIdRef.current) continue;
        try {
          const claimRes = await callAppTool(
            'app_claim_inbox_wakeup',
            {
              paneId,
              identityId: item.identityId,
              inboxId: item.id,
            },
            { applyPayload: false }
          );
          if (!claimRes?.claimed) continue;

          const sendRes = await appRef.current.sendMessage({
            role: 'user',
            content: [{ type: 'text', text: item.prompt }],
          });

          const ok = !sendRes?.isError;
          await callAppTool('app_finish_inbox_wakeup', {
            inboxId: item.id,
            identityId: item.identityId,
            status: ok ? 'sent' : 'failed',
            detail: ok ? 'dispatched via active-pane' : 'host rejected sendMessage',
          });
          if (ok) {
            showToast('已将新 Slack 消息通知当前会话');
          }
        } catch (err) {
          try {
            await callAppTool('app_finish_inbox_wakeup', {
              inboxId: item.id,
              identityId: item.identityId,
              status: 'failed',
              detail: err instanceof Error ? err.message : 'sendMessage error',
            });
          } catch {
            // ignore
          }
        }
      }
    },
    [callAppTool, paneId, showToast]
  );

  // Initial bootstrap + recursive polling loop
  useEffect(() => {
    if (!isConnected || !app) return;
    let cancelled = false;
    let pollTimer: number | null = null;

    async function bootstrap() {
      try {
        await callAppTool('app_get_bootstrap', { paneId, refresh: false });
        return true;
      } catch (err) {
        showToast(`初始化失败: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      }
    }

    async function pollLoop() {
      if (cancelled || pollingRef.current) return;
      pollingRef.current = true;
      const reqIdentityId = boundIdentityIdRef.current || undefined;
      const reqChannelId = activeChannelIdRef.current || undefined;
      const reqThreadTs = activeThreadTsRef.current ?? null;
      try {
        const res = await callAppTool(
          'app_poll_updates',
          {
            paneId,
            identityId: reqIdentityId,
            lastSeq: seqRef.current,
            channelId: reqChannelId,
            threadTs: reqThreadTs,
          },
          { applyPayload: false }
        );
        if (cancelled || !res) return;

        if (boundIdentityIdRef.current !== (reqIdentityId ?? null)) return;
        if (res.leaseLost) {
          boundIdentityIdRef.current = null;
          activeChannelIdRef.current = null;
          activeThreadTsRef.current = null;
          activeChannelRef.current = null;
          setBoundIdentity(null);
          setChannels([]);
          setMessages([]);
          setThreadMessages([]);
          setActiveChannel(null);
          setActiveView({ channelId: null, threadTs: null });
          setMsgSearchOpen(false);
          mergePayload(res);
          showToast('当前身份已在其他会话中被接管');
          return;
        }

        if (
          (boundIdentityIdRef.current || undefined) === reqIdentityId &&
          (activeChannelIdRef.current || undefined) === reqChannelId &&
          (activeThreadTsRef.current ?? null) === reqThreadTs
        ) {
          mergePayload(res);
        }

        if (Array.isArray(res.pendingWakeups) && res.pendingWakeups.length > 0) {
          await dispatchPendingWakeups(res.pendingWakeups);
        }
      } catch {
        // ignore transient poll errors
      } finally {
        pollingRef.current = false;
      }
    }

    function scheduleNext() {
      if (cancelled) return;
      const delay = document.visibilityState === 'visible' ? 2000 : 3000;
      pollTimer = window.setTimeout(async () => {
        if (!threadIdRef.current || document.visibilityState !== 'hidden') await pollLoop();
        scheduleNext();
      }, delay);
    }

    // Hidden tabs release their live lease by expiry. Reload the server's
    // binding and cached channel when the desktop host shows this tab again.
    function resume() {
      if (!threadIdRef.current || document.visibilityState !== 'visible' || !boundIdentityIdRef.current) return;
      void callAppTool('app_get_bootstrap', { paneId, refresh: false }).catch(() => {
        showToast('未能恢复 Slack 会话，请重新打开侧栏');
      });
    }
    document.addEventListener('visibilitychange', resume);
    void bootstrap().then((ready) => {
      if (!cancelled && ready) {
        bootstrappedRef.current = true;
        setBootstrapped(true);
        scheduleNext();
      }
    });

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', resume);
      if (pollTimer) window.clearTimeout(pollTimer);
    };
  }, [isConnected, app, paneId, callAppTool, mergePayload, dispatchPendingWakeups, showToast]);

  const stopOAuthPolling = useCallback(() => {
    if (oauthPollTimerRef.current) {
      window.clearInterval(oauthPollTimerRef.current);
      oauthPollTimerRef.current = null;
    }
  }, []);

  const startOAuthPolling = useCallback(() => {
    stopOAuthPolling();
    oauthPollTimerRef.current = window.setInterval(async () => {
      try {
        const res = await callAppTool(
          'app_get_oauth_status',
          { paneId },
          { applyPayload: false }
        );
        if (!res) return;
        const status = res.oauthStatus?.status;
        if (status === 'succeeded') {
          stopOAuthPolling();
          mergePayload(res);
          if (res.boundIdentity?.id && res.handshakePrompt) {
            void maybeSendHandshake(res.boundIdentity.id, res.handshakePrompt);
          }
          const note = res.oauthStatus?.note;
          const done = note ? `Slack 授权成功，${note}` : 'Slack 授权并绑定成功';
          showToast(res.boundIdentity ? done : '身份绑定已变更，请重新选择');
        } else if (status === 'failed' || status === 'expired' || status === 'cancelled' || status === 'idle') {
          stopOAuthPolling();
          mergePayload(res);
          if (res.oauthStatus?.error) showToast(res.oauthStatus.error);
        } else {
          mergePayload(res);
        }
      } catch {
        // ignore transient poll errors
      }
    }, 1500);
  }, [callAppTool, maybeSendHandshake, mergePayload, paneId, showToast, stopOAuthPolling]);

  useEffect(() => {
    if (isOAuthPending(oauthStatus?.status) &&
        oauthPollTimerRef.current === null) startOAuthPolling();
  }, [oauthStatus?.status, startOAuthPolling]);

  const cleanMsgSearchQuery = msgSearchQuery.trim();
  const qLower = cleanMsgSearchQuery.toLowerCase();

  const loadedMatchTsList = useMemo(() => {
    if (!msgSearchOpen || !cleanMsgSearchQuery) return [];
    return messages
      .filter(
        (m) =>
          String(m.text || '').toLowerCase().includes(qLower) ||
          String(m.user_name || '').toLowerCase().includes(qLower)
      )
      .map((m) => m.ts);
  }, [msgSearchOpen, cleanMsgSearchQuery, qLower, messages]);

  const extraChannelHits = useMemo(() => {
    if (!msgSearchOpen || msgSearchScope !== 'channel' || !cleanMsgSearchQuery || !activeChannel?.id) {
      return [];
    }
    const loadedSet = new Set(messages.map((m) => m.ts));
    return remoteSearchResults.filter(
      (r) => r.channel_id === activeChannel.id && !loadedSet.has(r.ts)
    );
  }, [msgSearchOpen, msgSearchScope, cleanMsgSearchQuery, activeChannel?.id, messages, remoteSearchResults]);

  const resolvedMatchIdx = useMemo(() => {
    if (!loadedMatchTsList.length) return 0;
    if (pendingJumpTs) {
      const idx = loadedMatchTsList.indexOf(pendingJumpTs);
      if (idx >= 0) return idx;
    }
    return Math.min(activeMatchIdx, loadedMatchTsList.length - 1);
  }, [loadedMatchTsList, pendingJumpTs, activeMatchIdx]);

  const activeChannelMatchTs =
    msgSearchOpen && msgSearchScope === 'channel' && !showExtraChannelHits && loadedMatchTsList.length > 0
      ? loadedMatchTsList[resolvedMatchIdx] ?? null
      : null;

  const closeMsgSearch = useCallback(() => {
    searchReqIdRef.current += 1;
    setMsgSearchOpen(false);
    setMsgSearchQuery('');
    setMsgSearchFilterOnly(false);
    setShowExtraChannelHits(false);
    setPendingJumpTs(null);
    setThreadJumpTs(null);
    setRemoteSearchResults([]);
    setRemoteSearchLoading(false);
    setRemoteSearchUsedApi(false);
    setRemoteSearchError(undefined);
  }, []);

  // Debounced app_search_messages
  useEffect(() => {
    const identId = boundIdentity?.id;
    if (!msgSearchOpen || !cleanMsgSearchQuery || !identId || stage !== 'active') {
      searchReqIdRef.current += 1;
      setRemoteSearchResults([]);
      setRemoteSearchLoading(false);
      setRemoteSearchUsedApi(false);
      setRemoteSearchError(undefined);
      return;
    }

    const reqId = ++searchReqIdRef.current;
    setRemoteSearchLoading(true);
    const timer = window.setTimeout(async () => {
      try {
        const res = await callAppTool(
          'app_search_messages',
          {
            identityId: identId,
            query: cleanMsgSearchQuery,
            channelId: msgSearchScope === 'channel' ? activeChannel?.id || undefined : undefined,
            limit: msgSearchScope === 'channel' ? 50 : 40,
            useSlackApi:
              msgSearchScope === 'workspace' && Boolean(boundIdentity?.canRemoteSearch)
                ? msgSearchUseApi
                : false,
          },
          { applyPayload: false }
        );
        if (reqId !== searchReqIdRef.current) return;
        setRemoteSearchResults(Array.isArray(res?.results) ? res.results : []);
        setRemoteSearchUsedApi(Boolean(res?.usedSlackApi));
        setRemoteSearchError(res?.apiError);
      } catch (err) {
        if (reqId !== searchReqIdRef.current) return;
        setRemoteSearchError(err instanceof Error ? err.message : String(err));
      } finally {
        if (reqId === searchReqIdRef.current) {
          setRemoteSearchLoading(false);
        }
      }
    }, 260);

    return () => {
      window.clearTimeout(timer);
    };
  }, [
    msgSearchOpen,
    cleanMsgSearchQuery,
    msgSearchScope,
    msgSearchUseApi,
    activeChannel?.id,
    boundIdentity?.id,
    boundIdentity?.canRemoteSearch,
    stage,
    callAppTool,
  ]);

  // Global Cmd/Ctrl+F & Escape
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') {
        if (!settingsOpen && !capsOpen && stage === 'active') {
          e.preventDefault();
          setMsgSearchOpen(true);
          setMsgSearchFocusSignal((n) => n + 1);
        }
        return;
      }
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (capsOpen) {
        setCapsOpen(false);
        return;
      }
      if (settingsOpen) {
        setSettingsOpen(false);
        return;
      }
      if (activeView.threadTs) {
        threadRequestIdRef.current += 1;
        setThreadLoading(false);
        setThreadSyncNote('');
        setThreadQuote(null);
        setThreadJumpTs(null);
        const chId = activeChannelIdRef.current;
        const identId = boundIdentityIdRef.current;
        if (chId && identId) {
          activeThreadTsRef.current = null;
          setActiveView({ channelId: chId, threadTs: null });
          void callAppTool('app_select_view', {
            paneId,
            identityId: identId,
            channelId: chId,
            threadTs: null,
            refresh: false,
          }).catch((err) => showToast(err instanceof Error ? err.message : String(err)));
        }
        return;
      }
      if (msgSearchOpen) {
        closeMsgSearch();
        return;
      }
      if (drawerOpen) {
        setDrawerOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    capsOpen,
    settingsOpen,
    stage,
    activeView.threadTs,
    msgSearchOpen,
    drawerOpen,
    closeMsgSearch,
    callAppTool,
    paneId,
    showToast,
  ]);

  const selectChannel = useCallback(
    async (channelId: string): Promise<SlackMessage[] | undefined> => {
      const identId = boundIdentityIdRef.current;
      if (!identId) return undefined;
      setDrawerOpen(false);
      setComposerQuote(null);
      setThreadQuote(null);
      setShowExtraChannelHits(false);
      setPendingJumpTs(null);
      setThreadJumpTs(null);

      const matched = channels.find((c) => c.id === channelId);
      if (matched) {
        const optimistic = { ...matched, unread_count: 0 };
        activeChannelRef.current = optimistic;
        activeChannelIdRef.current = channelId;
        activeThreadTsRef.current = null;
        threadRequestIdRef.current += 1;
        setActiveChannel(optimistic);
        setActiveView({ channelId, threadTs: null });
        setThreadLoading(false);
        setThreadSyncNote('');
      }

      try {
        const res = await callAppTool('app_select_view', {
          paneId,
          identityId: identId,
          channelId,
          threadTs: null,
          refresh: false,
        });
        return res?.messages;
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
        return undefined;
      }
    },
    [channels, callAppTool, paneId, showToast]
  );

  const openThread = useCallback(
    async (threadTs: string, { forceSync = false }: { forceSync?: boolean } = {}) => {
      const currentCh = activeChannelRef.current;
      const identId = boundIdentityIdRef.current;
      if (!currentCh || !threadTs || !identId) return;

      const channelId = currentCh.id;
      const cacheKey = `${identId}:${channelId}:${threadTs}`;
      const reqId = ++threadRequestIdRef.current;
      const sameThread =
        activeChannelIdRef.current === channelId && activeThreadTsRef.current === threadTs;

      activeChannelIdRef.current = channelId;
      activeThreadTsRef.current = threadTs;
      setActiveView({ channelId, threadTs });

      const parentMsg = messages.find((m) => m.ts === threadTs);
      if (!sameThread) {
        setThreadMessages(parentMsg ? [parentMsg] : []);
        setThreadQuote(null);
      }
      setThreadLoading(true);
      setThreadSyncNote('');

      try {
        const selectRes = await callAppTool(
          'app_select_view',
          {
            paneId,
            identityId: identId,
            channelId,
            threadTs,
            refresh: false,
          },
          { applyPayload: false }
        );
        if (reqId !== threadRequestIdRef.current) return;
        if (selectRes) mergePayload(selectRes);

        const cachedList = Array.isArray(selectRes?.threadMessages)
          ? selectRes.threadMessages
          : parentMsg
            ? [parentMsg]
            : [];
        const expectedTotal = Number(parentMsg?.reply_count || 0) + (parentMsg ? 1 : 0);
        const lastSynced = threadSyncedAtRef.current.get(cacheKey) || 0;
        const stale = Date.now() - lastSynced > 10000;
        const missingReplies = expectedTotal > cachedList.length;

        if (forceSync || missingReplies || stale) {
          setThreadSyncNote('同步最新回复...');
          const syncRes = await callAppTool(
            'app_sync_thread',
            { identityId: identId, channelId, threadTs },
            { applyPayload: false }
          );
          if (reqId !== threadRequestIdRef.current) return;
          if (syncRes) mergePayload(syncRes);

          if (syncRes?.synced) {
            threadSyncedAtRef.current.set(cacheKey, Date.now());
            setThreadSyncNote('');
          } else if (syncRes?.rateLimited) {
            setThreadSyncNote('已显示缓存（Slack 限流）');
          } else if (syncRes?.syncError) {
            setThreadSyncNote('已显示缓存（同步超时）');
          }
        } else {
          setThreadSyncNote('');
        }
      } catch (err) {
        if (reqId === threadRequestIdRef.current) {
          setThreadSyncNote('');
          showToast(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (reqId === threadRequestIdRef.current) {
          setThreadLoading(false);
        }
      }
    },
    [messages, callAppTool, mergePayload, paneId, showToast]
  );

  const closeThread = useCallback(() => {
    threadRequestIdRef.current += 1;
    setThreadLoading(false);
    setThreadSyncNote('');
    setThreadQuote(null);
    setThreadJumpTs(null);
    const chId = activeChannelRef.current?.id || activeChannelIdRef.current;
    const identId = boundIdentityIdRef.current;
    activeThreadTsRef.current = null;
    if (chId && identId) {
      setActiveView({ channelId: chId, threadTs: null });
      void callAppTool('app_select_view', {
        paneId,
        identityId: identId,
        channelId: chId,
        threadTs: null,
        refresh: false,
      }).catch((err) => showToast(err instanceof Error ? err.message : String(err)));
    } else {
      setActiveView((prev) => ({ ...prev, threadTs: null }));
    }
  }, [callAppTool, paneId, showToast]);

  const sendMessage = useCallback(
    async (rawText: string, threadTs: string | null, files: File[]): Promise<SendResult> => {
      const ch = activeChannelRef.current;
      const identId = boundIdentityIdRef.current;
      if (!ch || !identId) return {};
      const isThread = Boolean(threadTs);
      const quote = isThread ? threadQuote : composerQuote;
      const finalText = quote ? buildQuotedPayload(quote, rawText) : rawText;

      const setQuote = isThread ? setThreadQuote : setComposerQuote;
      setQuote(null);

      try {
        const res = await callAppTool(
          'app_send_message',
          {
            paneId,
            identityId: identId,
            channelId: ch.id,
            text: finalText,
            threadTs,
            ...(files.length > 0 ? { files: await Promise.all(files.map(toPanelFile)) } : {}),
          },
          files.length > 0 ? { timeout: SEND_FILES_TIMEOUT_MS } : {}
        );
        if (res?.missingScope) {
          setQuote(quote);
          return { missingScope: true };
        }
        if (res?.sent === null) showToast('附件已发出，Slack 处理完就会显示');
        if (threadTs) {
          threadSyncedAtRef.current.set(`${identId}:${ch.id}:${threadTs}`, Date.now());
        }
        return {};
      } catch (err) {
        setQuote(quote);
        showToast(`发送失败: ${err instanceof Error ? err.message : String(err)}`);
        throw err;
      }
    },
    [composerQuote, threadQuote, callAppTool, paneId, showToast]
  );

  const deleteMessageItem = useCallback(
    async (m: SlackMessage) => {
      const identId = boundIdentityIdRef.current;
      const channelId = m.channel_id || activeChannelRef.current?.id;
      if (!identId || !channelId) return;
      try {
        const res = await callAppTool('app_delete_message', {
          identityId: identId,
          channelId,
          ts: m.ts,
          threadTs: activeThreadTsRef.current || null,
        });
        const kept = res?.filesKept || [];
        showToast(kept.length > 0 ? `已撤回消息，但附件还在 Slack 里：${kept.join('、')}` : '已撤回消息');
      } catch (err) {
        showToast(`撤回失败: ${err instanceof Error ? err.message : String(err)}`);
        throw err;
      }
    },
    [callAppTool, showToast]
  );

  const attachMessagesToPrompt = useCallback(
    async (msgs: SlackMessage[], label = '已附带当前会话到下次提问') => {
      if (!hostCapsRef.current?.updateModelContext || !appRef.current) {
        showToast('当前视图不支持附带上下文');
        return;
      }
      const ch = activeChannelRef.current;
      const content: Array<
        | { type: 'text'; text: string }
        | { type: 'resource_link'; uri: string; name: string; mimeType: string }
      > = [{ type: 'text', text: buildTranscript(ch, msgs) }];
      if (ch?.id) {
        content.push({
          type: 'resource_link',
          uri: `slack://channel/${ch.id}`,
          name: `Slack: ${ch.name}`,
          mimeType: 'text/plain',
        });
      }
      await appRef.current.updateModelContext({ content });
      showToast(label);
    },
    [showToast]
  );

  const askAgentAbout = useCallback(
    async (promptText: string, contextMessages: SlackMessage[]) => {
      if (!hostCapsRef.current?.message || !appRef.current) {
        showToast('当前视图不支持直接发消息给 Agent');
        return;
      }
      if (hostCapsRef.current?.updateModelContext && contextMessages.length > 0) {
        await appRef.current.updateModelContext({
          content: [
            { type: 'text', text: buildTranscript(activeChannelRef.current, contextMessages) },
          ],
        });
      }
      await appRef.current.sendMessage({
        role: 'user',
        content: [{ type: 'text', text: promptText }],
      });
      showToast('已发送给左侧对话 Agent');
    },
    [showToast]
  );

  const handleBindIdentity = useCallback(
    async (identityId: string, force = false) => {
      try {
        const res = await callAppTool(
          'app_bind_pane_identity',
          { paneId, identityId, force },
          { applyPayload: false }
        );
        if (!res) return;
        if (res.bound === false && res.conflict) {
          mergePayload(res);
          showToast('该身份正在其他会话中使用');
          return;
        }
        mergePayload(res);
        setSettingsOpen(false);
        if (res.boundIdentity?.id && res.handshakePrompt) {
          void maybeSendHandshake(res.boundIdentity.id, res.handshakePrompt);
        }
        showToast(`已绑定 @${res.boundIdentity?.name || identityId}`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
      }
    },
    [callAppTool, maybeSendHandshake, mergePayload, paneId, showToast]
  );

  const handleUnbindIdentity = useCallback(
    async (opts?: { clearBoundConversation?: boolean }) => {
      closeMsgSearch();
      setDrawerOpen(false);
      setSettingsOpen(false);
      setCapsOpen(false);
      const targetId = boundIdentityIdRef.current || undefined;
      try {
        await callAppTool('app_unbind_pane_identity', {
          paneId,
          identityId: targetId,
          clearBoundConversation: Boolean(opts?.clearBoundConversation),
        });
        if (opts?.clearBoundConversation) {
          if (targetId) {
            handshakenIdentitiesRef.current.delete(targetId);
          }
          showToast('已退出并停用该身份的后台唤醒');
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
      }
    },
    [callAppTool, closeMsgSearch, paneId, showToast]
  );

  const handleRemoveIdentity = useCallback(
    async (identityId: string) => {
      try {
        await callAppTool('app_remove_identity', { paneId, identityId });
        handshakenIdentitiesRef.current.delete(identityId);
        setSettingsOpen(false);
        showToast('已删除身份');
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
      }
    },
    [callAppTool, paneId, showToast]
  );

  const handleSaveAppFactory = useCallback(
    async (payload: { configToken?: string; configRefreshToken?: string; clear?: boolean }) => {
      try {
        await callAppTool('app_save_app_factory', payload);
        showToast(payload.clear ? '已清空 Bot 工厂凭证' : 'Bot 工厂凭证已验证并保存');
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
        throw err;
      }
    },
    [callAppTool, showToast]
  );

  const handleCreateBotViaFactory = useCallback(
    async (
      name: string,
      allowDuplicate = false
    ): Promise<{ duplicate?: boolean; existingIdentity?: SafeIdentity | null } | void> => {
      try {
        const res = await callAppTool(
          'app_create_bot_via_factory',
          { paneId, name, allowDuplicate },
          { applyPayload: false }
        );
        if (res?.duplicate) {
          mergePayload(res);
          showToast(
            `本地身份池已存在同名 Bot @${res.existingIdentity?.name || name}，建议直接复用`
          );
          return {
            duplicate: true,
            existingIdentity: res.existingIdentity || null,
          };
        }
        if (res) mergePayload(res);
        const authUrl = res?.oauthStatus?.authorizeUrl;
        if (authUrl) {
          await openExternalUrl(authUrl);
        }
        startOAuthPolling();
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
        throw err;
      }
    },
    [callAppTool, mergePayload, openExternalUrl, paneId, showToast, startOAuthPolling]
  );

  const handleGetBotManifest = useCallback(
    async (name: string) => {
      try {
        const res = await callAppTool(
          'app_get_bot_manifest',
          { name },
          { applyPayload: false }
        );
        if (res?.yaml && res?.createAppUrl) {
          return { yaml: res.yaml, createAppUrl: res.createAppUrl };
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
      }
      return undefined;
    },
    [callAppTool, showToast]
  );

  const handleAddBotToken = useCallback(
    async (name: string, botToken: string, existingIdentityId?: string) => {
      try {
        const res = await callAppTool('app_add_bot_token', {
          paneId,
          name: name || undefined,
          botToken,
          existingIdentityId: existingIdentityId || undefined,
        });
        if (res?.boundIdentity?.id && res.handshakePrompt) {
          void maybeSendHandshake(res.boundIdentity.id, res.handshakePrompt);
        }
        showToast(`已绑定 Bot @${res?.boundIdentity?.name || 'Slack Bot'}`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
        throw err;
      }
    },
    [callAppTool, maybeSendHandshake, paneId, showToast]
  );

  const handleStartUserOAuth = useCallback(async () => {
    try {
      const res = await callAppTool(
        'app_start_user_oauth',
        { paneId },
        { applyPayload: false }
      );
      if (res) mergePayload(res);
      const authUrl = res?.oauthStatus?.authorizeUrl;
      if (authUrl) {
        await openExternalUrl(authUrl);
      }
      startOAuthPolling();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
      throw err;
    }
  }, [callAppTool, mergePayload, openExternalUrl, paneId, showToast, startOAuthPolling]);

  const handleReauthIdentity = useCallback(
    async (identityId: string) => {
      try {
        const res = await callAppTool(
          'app_reauth_identity_oauth',
          { paneId, identityId },
          { applyPayload: false }
        );
        if (res) mergePayload(res);
        const authUrl = res?.oauthStatus?.authorizeUrl;
        if (authUrl) {
          await openExternalUrl(authUrl);
        }
        startOAuthPolling();
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
      }
    },
    [callAppTool, mergePayload, openExternalUrl, paneId, showToast, startOAuthPolling]
  );

  // The scopes a Bot added by its token lacks (src/shared/bot-scopes.mjs).
  // Only a changed gap is kept: the settings form starts over with each new
  // identity object.
  const askBotScopes = useCallback(
    async (tool: 'app_check_bot_scopes' | 'app_prepare_bot_scopes', identityId: string, byHand = false) => {
      const res = await callAppTool(tool, byHand ? { identityId, byHand } : { identityId }, { applyPayload: false });
      const next = res?.boundIdentity;
      if (!next) return null;
      const gap = next.scopeGap ?? null;
      setBoundIdentity((cur) =>
        cur?.id === next.id && JSON.stringify(cur.scopeGap ?? null) !== JSON.stringify(gap) ? next : cur
      );
      return gap;
    },
    [callAppTool]
  );

  const stopScopeWatch = useCallback(() => {
    if (scopeWatchRef.current) window.clearInterval(scopeWatchRef.current);
    scopeWatchRef.current = null;
  }, []);

  const finishScopes = useCallback(() => {
    stopScopeWatch();
    setScopeNoticeOpen(false);
    showToast('权限已经齐了');
  }, [showToast, stopScopeWatch]);

  // Looks for the new scopes while the person allows or installs the app in the
  // browser.
  const watchScopes = useCallback(
    (identityId: string) => {
      stopScopeWatch();
      const until = Date.now() + SCOPE_WATCH_MS;
      scopeWatchRef.current = window.setInterval(() => {
        if (Date.now() > until || boundIdentityIdRef.current !== identityId) {
          stopScopeWatch();
          return;
        }
        void askBotScopes('app_check_bot_scopes', identityId).then(
          (gap) => {
            if (!gap && scopeWatchRef.current) finishScopes();
          },
          () => {
            // Asked again on the next tick.
          }
        );
      }, SCOPE_POLL_MS);
    },
    [askBotScopes, finishScopes, stopScopeWatch]
  );

  const scopeIdentityId =
    boundIdentity?.kind === 'bot' && !boundIdentity.hasClientCredentials ? boundIdentity.id : '';

  const prepareScopes = useCallback(
    async (byHand = false) => {
      setScopeNoticeOpen(true);
      try {
        const gap = await askBotScopes('app_prepare_bot_scopes', scopeIdentityId, byHand);
        if (!gap) {
          finishScopes();
        } else if (gap.pageUrl) {
          watchScopes(scopeIdentityId);
          await openExternalUrl(gap.pageUrl);
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
      }
    },
    [askBotScopes, finishScopes, openExternalUrl, scopeIdentityId, showToast, watchScopes]
  );

  const scopeActions = useMemo<BotScopeActions>(
    () => ({
      onPrepare: prepareScopes,
      onCheck: async () => {
        try {
          if (await askBotScopes('app_check_bot_scopes', scopeIdentityId)) {
            showToast('还没检测到新权限，请先在打开的 Slack 页面上完成');
          } else {
            finishScopes();
          }
        } catch (err) {
          showToast(err instanceof Error ? err.message : String(err));
        }
      },
      onOpenPage: (url) => {
        watchScopes(scopeIdentityId);
        void openExternalUrl(url);
      },
      onGetConfigToken: () => void openExternalUrl('https://api.slack.com/apps'),
      onSaveConfigToken: async (token) => {
        const isRefresh = classifySlackToken(token) === 'refresh';
        try {
          await handleSaveAppFactory(isRefresh ? { configRefreshToken: token } : { configToken: token });
        } catch {
          // Already reported.
          return;
        }
        await prepareScopes();
      },
      onPasteToken: (token) =>
        // A refused token was already reported.
        handleAddBotToken(boundIdentity?.name || '', token, scopeIdentityId).catch(() => {}),
    }),
    [
      askBotScopes,
      boundIdentity?.name,
      finishScopes,
      handleAddBotToken,
      handleSaveAppFactory,
      openExternalUrl,
      prepareScopes,
      scopeIdentityId,
      showToast,
      watchScopes,
    ]
  );

  // The settings show what is missing, also for a Bot added before this check.
  useEffect(() => {
    if (settingsOpen && scopeIdentityId) void askBotScopes('app_check_bot_scopes', scopeIdentityId).catch(() => {});
  }, [askBotScopes, scopeIdentityId, settingsOpen]);

  const grantAccess = useMemo<GrantAccess | null>(() => {
    const identityId = boundIdentity?.id;
    if (!identityId) return null;
    if (scopeIdentityId) return { kind: 'scopes', run: () => void scopeActions.onPrepare() };
    return { kind: 'reauth', run: () => void handleReauthIdentity(identityId) };
  }, [boundIdentity?.id, handleReauthIdentity, scopeActions, scopeIdentityId]);

  // Thumbnails for the files in the open messages, one request per file and
  // identity. A new authorization changes updatedAt or the missing scopes,
  // which drops what the previous token could not read.
  const previewCacheRef = useRef(new Map<string, Promise<FilePreviewResult>>());
  const missingScopes = boundIdentity?.scopeGap?.missing.join(',') || '';
  const attachmentsApi = useMemo<AttachmentsApi>(() => {
    const identityId = boundIdentity?.id || '';
    const cachePrefix = `${identityId}:${boundIdentity?.updatedAt || 0}:${missingScopes}:`;
    return {
      loadPreview: (fileId) => {
        if (!identityId) return Promise.resolve({ status: 'none' });
        const key = cachePrefix + fileId;
        const cache = previewCacheRef.current;
        const cached = cache.get(key);
        if (cached) return cached;
        const pending = callAppTool(
          'app_get_file_preview',
          { identityId, fileId },
          { applyPayload: false }
        ).then(
          (res): FilePreviewResult => {
            const preview = res?.filePreview;
            if (preview?.data) {
              return { status: 'ok', mimetype: preview.mimetype, data: preview.data };
            }
            return { status: res?.missingScope ? 'missing_scope' : 'none' };
          },
          (): FilePreviewResult => {
            cache.delete(key);
            return { status: 'none' };
          }
        );
        cache.set(key, pending);
        return pending;
      },
      openLink: (href) => void openExternalUrl(href),
      grant: grantAccess,
    };
  }, [
    boundIdentity?.id,
    boundIdentity?.updatedAt,
    callAppTool,
    grantAccess,
    missingScopes,
    openExternalUrl,
  ]);

  const handleRefreshChannels = useCallback(async () => {
    const identId = boundIdentityIdRef.current;
    if (!identId) return;
    setRefreshing(true);
    try {
      await callAppTool('app_refresh_channels', { paneId, identityId: identId });
      showToast('已刷新已入群频道');
    } catch (err) {
      showToast(`检测失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setRefreshing(false);
    }
  }, [callAppTool, paneId, showToast]);

  const handleListPublicChannels = useCallback(async (): Promise<{
    channels: PublicChannelOption[];
    error: string;
  }> => {
    const identId = boundIdentityIdRef.current;
    if (!identId) return { channels: [], error: '' };
    try {
      const res = await callAppTool(
        'app_list_public_channels',
        { identityId: identId },
        { applyPayload: false }
      );
      return {
        channels: res?.publicChannels || [],
        error: res?.publicChannelsError || '',
      };
    } catch (err) {
      return {
        channels: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }, [callAppTool]);

  const handleJoinPublicChannel = useCallback(
    async (
      channelId: string,
      channelName?: string
    ): Promise<{ joined: boolean; missingScope?: boolean; inviteCommand?: string }> => {
      const identId = boundIdentityIdRef.current;
      if (!identId) return { joined: false };
      try {
        const res = await callAppTool(
          'app_join_public_channel',
          { paneId, identityId: identId, channelId },
          { applyPayload: false }
        );
        if (res?.missingScope) {
          const cmd = res.inviteCommand || '/invite @bot';
          void copyTextSafe(
            cmd,
            `当前 Bot 缺少 channels:join 权限，已复制 ${cmd}，请发到 #${channelName || channelId}`
          );
          return {
            joined: false,
            missingScope: true,
            inviteCommand: cmd,
          };
        }
        if (res?.joined) {
          mergePayload(res);
          setDrawerOpen(false);
          showToast(`已加入 #${channelName || channelId}`);
          return { joined: true };
        }
        showToast(res?.apiError || '加入频道失败');
        return { joined: false };
      } catch (err) {
        showToast(`加入失败: ${err instanceof Error ? err.message : String(err)}`);
        return { joined: false };
      }
    },
    [callAppTool, copyTextSafe, mergePayload, paneId, showToast]
  );

  const handleRefresh = useCallback(async () => {
    const identId = boundIdentityIdRef.current;
    if (!identId) return;
    setRefreshing(true);
    try {
      const ch = activeChannelRef.current;
      if (ch) {
        await callAppTool('app_select_view', {
          paneId,
          identityId: identId,
          channelId: ch.id,
          threadTs: activeThreadTsRef.current || null,
          refresh: true,
        });
      } else {
        await callAppTool('app_refresh_channels', { paneId, identityId: identId });
      }
      showToast('已刷新');
    } catch (err) {
      showToast(`刷新失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setRefreshing(false);
    }
  }, [callAppTool, paneId, showToast]);

  // The confirmation closes when another channel opens, as after leaving.
  useEffect(() => {
    setLeaveOpen(false);
  }, [activeChannel?.id, boundIdentity?.id]);

  const handleLeaveChannel = useCallback(
    async (channel: SlackChannel): Promise<LeaveChannelResult> => {
      const identId = boundIdentityIdRef.current;
      if (!identId) return { left: false, error: '没有绑定身份' };
      try {
        const res = await callAppTool(
          'app_leave_channel',
          { paneId, identityId: identId, channelId: channel.id },
          { applyPayload: false }
        );
        if (res?.left) {
          mergePayload(res);
          showToast(`已退出 #${displayChannelTitle(channel)}`);
          return { left: true };
        }
        return {
          left: false,
          missingScope: Boolean(res?.missingScope),
          error: res?.apiError || '退出频道失败',
        };
      } catch (err) {
        return { left: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    [callAppTool, mergePayload, paneId, showToast]
  );

  const handleToggleMute = useCallback(async () => {
    const ch = activeChannelRef.current;
    const identId = boundIdentityIdRef.current;
    if (!ch || !identId) return;
    try {
      const nextMuted = !ch.muted;
      await callAppTool('app_toggle_mute_channel', {
        identityId: identId,
        channelId: ch.id,
        muted: nextMuted,
      });
      showToast(nextMuted ? '已静音该频道的自动唤醒' : '已恢复该频道监听');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  }, [callAppTool, showToast]);

  const handleToggleWatch = useCallback(async () => {
    const ch = activeChannelRef.current;
    const identId = boundIdentityIdRef.current;
    if (!ch || !identId) return;
    try {
      await callAppTool('app_toggle_watch_channel', {
        identityId: identId,
        channelId: ch.id,
        watched: !ch.watched,
      });
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  }, [callAppTool, showToast]);

  const handleToggleQuickWakeup = useCallback(async () => {
    const ident = boundIdentity;
    if (!ident) return;
    const nextEnabled = !ident.wakeup?.enabled;
    try {
      await callAppTool('app_save_identity_settings', {
        paneId,
        identityId: ident.id,
        wakeup: { enabled: nextEnabled },
      });
      showToast(nextEnabled ? '已开启当前身份事件唤醒' : '已暂停当前身份事件唤醒');
    } catch (err) {
      showToast(`切换失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [boundIdentity, callAppTool, paneId, showToast]);

  const handleJumpToSearchResult = useCallback(
    async (result: SearchResultMessage) => {
      let loadedMsgs = messages;
      if (result.channel_id && result.channel_id !== activeChannelIdRef.current) {
        const fetched = await selectChannel(result.channel_id);
        if (fetched) loadedMsgs = fetched;
      }

      setMsgSearchScope('channel');
      setShowExtraChannelHits(false);
      setMsgSearchFilterOnly(false);

      if (result.thread_ts && result.thread_ts !== result.ts) {
        setThreadJumpTs(result.ts);
        await openThread(result.thread_ts);
        return;
      }

      const foundInLoaded = loadedMsgs.some((m) => m.ts === result.ts);
      if (foundInLoaded) {
        setPendingJumpTs(result.ts);
      } else {
        showToast('已切换到对应频道（该条为更早历史消息）');
      }
    },
    [messages, selectChannel, openThread, showToast]
  );

  const openSettings = useCallback(() => {
    setCapsOpen(false);
    setSettingsOpen(true);
    if (isOAuthPending(oauthStatus?.status)) {
      startOAuthPolling();
    }
  }, [oauthStatus?.status, startOAuthPolling]);

  if (error) {
    return (
      <div className="flex h-full items-center justify-center p-4 text-center text-xs text-destructive">
        {`初始化异常: ${error.message}`}
      </div>
    );
  }

  return (
    <PanelProviders attachments={attachmentsApi}>
      <div
        id="root-shell"
        className="app-shell flex h-full w-full flex-col overflow-hidden bg-background text-foreground"
      >
        {/* Step 3 has its own header. */}
        {stage === 'active' && !pickingChannel ? (
          <>
            <TopBar
              boundIdentity={boundIdentity}
              activeChannel={activeChannel}
              sidecar={sidecar}
              authNotice={authNotice}
              capabilities={hostCapabilities}
              refreshing={refreshing}
              searchOpen={msgSearchOpen}
              onSwitchIdentity={() => void handleUnbindIdentity()}
              onToggleDrawer={() => setDrawerOpen((prev) => !prev)}
              onToggleMute={() => void handleToggleMute()}
              onToggleWatch={() => void handleToggleWatch()}
              onLeaveChannel={() => setLeaveOpen((prev) => !prev)}
              onRefresh={() => void handleRefresh()}
              onToggleSearch={() => {
                if (msgSearchOpen) {
                  closeMsgSearch();
                } else {
                  setMsgSearchOpen(true);
                  setMsgSearchFocusSignal((n) => n + 1);
                }
              }}
              onAttachChannel={() => void attachMessagesToPrompt(messages)}
              onAskAgent={() =>
                void askAgentAbout(
                  `请读取我在侧边栏打开的 Slack 会话（${activeChannel?.name || ''}，当前身份 @${boundIdentity?.name || ''}），总结重点并告诉我需要处理什么。`,
                  messages
                )
              }
              onOpenSettings={openSettings}
            />

            <QuickStrip
              boundIdentity={boundIdentity}
              config={config}
              sidecar={sidecar}
              hostAdapters={hostAdapters}
              authNotice={authNotice}
              onToggleWakeup={() => void handleToggleQuickWakeup()}
              onOpenSettings={openSettings}
              onOpenCapabilities={() => {
                setSettingsOpen(false);
                setCapsOpen(true);
              }}
            />

            {leaveOpen && activeChannel && boundIdentity ? (
              <LeaveChannelBar
                key={activeChannel.id}
                channel={activeChannel}
                identity={boundIdentity}
                onLeave={handleLeaveChannel}
                grant={grantAccess}
                onCopy={(text, msg) => void copyTextSafe(text, msg)}
                onClose={() => setLeaveOpen(false)}
              />
            ) : null}

            {scopeNoticeOpen && !settingsOpen && boundIdentity?.scopeGap ? (
              <BotScopeNotice
                gap={boundIdentity.scopeGap}
                className="shrink-0 rounded-none border-x-0 border-t-0"
                {...scopeActions}
                onClose={() => setScopeNoticeOpen(false)}
              />
            ) : null}

            <Banners
              serverPluginVersion={serverPluginVersion}
              clientUiVersion={CLIENT_UI_VERSION}
              authNotice={authNotice}
              blockedThreads={blockedThreads}
              onOpenSettings={openSettings}
              onDismissBlocked={async (ids) => {
                if (!boundIdentity?.id || ids.length === 0) return;
                await callAppTool('app_dismiss_inbox', {
                  identityId: boundIdentity.id,
                  ids,
                });
              }}
            />
          </>
        ) : null}

        <main className="relative flex min-h-0 flex-1 overflow-hidden">
          {stage === 'unbound' ? (
            <IdentityOnboarding
              identities={identities}
              currentThreadId={currentThreadId}
              threadAdapter={hostProfile?.threadAdapter ?? ''}
              useSystemBrowser={useSystemBrowser}
              appFactory={appFactory}
              oauthStatus={oauthStatus}
              sidecar={sidecar}
              capabilities={hostCapabilities}
              autoHandshake={autoHandshake}
              onToggleAutoHandshake={setAutoHandshake}
              onBindIdentity={handleBindIdentity}
              onRemoveIdentity={handleRemoveIdentity}
              onSaveAppFactory={handleSaveAppFactory}
              onCreateBotViaFactory={handleCreateBotViaFactory}
              onGetBotManifest={handleGetBotManifest}
              onAddBotToken={(name, token) => handleAddBotToken(name, token)}
              onStartUserOAuth={handleStartUserOAuth}
              onReopenOAuthUrl={(url) => void openExternalUrl(url)}
              onCopyText={(txt, msg) => void copyTextSafe(txt, msg)}
              onCancelOAuth={async () => {
                stopOAuthPolling();
                setManualUrl('');
                const res = await callAppTool('app_cancel_oauth', { paneId }, { applyPayload: false });
                if (res) mergePayload(res);
                showToast('已取消授权');
              }}
              onOpenExternalUrl={(url) => void openExternalUrl(url)}
              onOpenSettings={openSettings}
            />
          ) : (stage === 'wait_channel' || pickingChannel) && boundIdentity ? (
            <WaitChannelView
              identity={boundIdentity}
              channels={stage === 'wait_channel' ? [] : channels}
              onOpenChannel={(cid) => {
                setPickingChannel(false);
                void selectChannel(cid);
              }}
              authNotice={authNotice}
              sidecar={sidecar}
              hostAdapters={hostAdapters}
              refreshing={refreshing}
              onListPublicChannels={handleListPublicChannels}
              onJoinPublicChannel={handleJoinPublicChannel}
              onRefreshChannels={handleRefreshChannels}
              onCopyInvite={(txt) => void copyTextSafe(txt, '已复制 /invite 命令，请在目标 Slack 频道发送')}
              onSwitchIdentity={handleUnbindIdentity}
              onOpenSettings={openSettings}
              scopeActions={scopeActions}
            />
          ) : (
            <>
              <ChannelSidebar
                channels={channels}
                activeChannelId={activeChannel?.id ?? null}
                searchQuery={searchQuery}
                drawerOpen={drawerOpen}
                canBrowsePublicChannels={Boolean(
                  boundIdentity && boundIdentity.hasAccessToken
                )}
                onListPublicChannels={handleListPublicChannels}
                onJoinPublicChannel={handleJoinPublicChannel}
                onSearchChange={setSearchQuery}
                onSelectChannel={(cid) => void selectChannel(cid)}
                onCloseDrawer={() => setDrawerOpen(false)}
              />

              <section className="flex min-w-0 flex-1 flex-col overflow-hidden">
                <MessageSearchBar
                  open={msgSearchOpen}
                  query={msgSearchQuery}
                  scope={msgSearchScope}
                  filterOnly={msgSearchFilterOnly}
                  useSlackApi={msgSearchUseApi}
                  canUseSlackApi={Boolean(
                    boundIdentity?.canRemoteSearch && boundIdentity.hasAccessToken
                  )}
                  searching={remoteSearchLoading}
                  matchCount={
                    msgSearchScope === 'channel' && !showExtraChannelHits
                      ? loadedMatchTsList.length
                      : msgSearchScope === 'channel'
                        ? extraChannelHits.length
                        : remoteSearchResults.length
                  }
                  activeMatchIdx={resolvedMatchIdx}
                  extraChannelHitsCount={extraChannelHits.length}
                  showExtraChannelHits={showExtraChannelHits}
                  focusSignal={msgSearchFocusSignal}
                  onQueryChange={(nextQ) => {
                    setPendingJumpTs(null);
                    setMsgSearchQuery(nextQ);
                    const trimmed = nextQ.trim().toLowerCase();
                    if (!trimmed) {
                      setActiveMatchIdx(0);
                      setShowExtraChannelHits(false);
                    } else {
                      const cnt = messages.filter(
                        (m) =>
                          String(m.text || '').toLowerCase().includes(trimmed) ||
                          String(m.user_name || '').toLowerCase().includes(trimmed)
                      ).length;
                      setActiveMatchIdx(Math.max(0, cnt - 1));
                    }
                  }}
                  onScopeChange={(nextScope) => {
                    setMsgSearchScope(nextScope);
                    setShowExtraChannelHits(false);
                    setPendingJumpTs(null);
                  }}
                  onToggleFilterOnly={() => setMsgSearchFilterOnly((v) => !v)}
                  onToggleUseSlackApi={() => setMsgSearchUseApi((v) => !v)}
                  onToggleExtraHits={() => setShowExtraChannelHits((v) => !v)}
                  onPrevMatch={() => {
                    if (!loadedMatchTsList.length) return;
                    setPendingJumpTs(null);
                    setActiveMatchIdx(
                      (resolvedMatchIdx - 1 + loadedMatchTsList.length) % loadedMatchTsList.length
                    );
                  }}
                  onNextMatch={() => {
                    if (!loadedMatchTsList.length) return;
                    setPendingJumpTs(null);
                    setActiveMatchIdx((resolvedMatchIdx + 1) % loadedMatchTsList.length);
                  }}
                  onClose={closeMsgSearch}
                />

                {msgSearchOpen && (msgSearchScope === 'workspace' || showExtraChannelHits) ? (
                  <SearchResultsPane
                    query={msgSearchQuery}
                    scope={msgSearchScope}
                    showingExtraChannelHits={showExtraChannelHits}
                    results={
                      msgSearchScope === 'workspace' ? remoteSearchResults : extraChannelHits
                    }
                    searching={remoteSearchLoading}
                    usedSlackApi={msgSearchScope === 'workspace' ? remoteSearchUsedApi : false}
                    apiError={msgSearchScope === 'workspace' ? remoteSearchError : undefined}
                    selfIdentity={selfIdentity}
                    onJumpToResult={(r) => void handleJumpToSearchResult(r)}
                    onBackToStream={() => setShowExtraChannelHits(false)}
                    onOpenLink={(href) => void openExternalUrl(href)}
                  />
                ) : (
                  <MessageList
                    messages={messages}
                    activeChannelId={activeChannel?.id ?? null}
                    loadingInitial={!isConnected || !bootstrapped}
                    selfIdentity={selfIdentity}
                    capabilities={hostCapabilities}
                    highlightQuery={msgSearchOpen ? msgSearchQuery : ''}
                    activeMatchTs={activeChannelMatchTs}
                    filterOnly={msgSearchOpen && msgSearchFilterOnly}
                    onOpenThread={(ts) => void openThread(ts)}
                    onQuote={(m) => {
                      setComposerQuote({
                        ts: m.ts,
                        user_id: m.user_id,
                        user_name: m.user_name || m.user_id || 'Unknown',
                        text: m.text || '',
                      });
                      setComposerFocusSignal((n) => n + 1);
                    }}
                    onAttachMessage={(m) => void attachMessagesToPrompt([m], '已附带该条消息')}
                    onAskAboutMessage={(m) => {
                      const author = m.user_name || m.user_id || 'Unknown';
                      void askAgentAbout(
                        `请帮我分析并处理这条 Slack 消息（${activeChannel?.name || ''}，当前身份 @${boundIdentity?.name || ''}）：\n${author}: ${m.text}`,
                        messages
                      );
                    }}
                    onDeleteMessage={deleteMessageItem}
                    onOpenLink={(href) => void openExternalUrl(href)}
                  />
                )}

                <MessageComposer
                  mode="main"
                  users={users}
                  selfIdentity={selfIdentity}
                  senderLabel={boundIdentity?.name}
                  quote={composerQuote}
                  focusSignal={composerFocusSignal}
                  disabled={!activeChannel}
                  onClearQuote={() => setComposerQuote(null)}
                  onSend={(t, files) => sendMessage(t, null, files)}
                />
              </section>

              <ThreadSheet
                threadTs={activeView.threadTs}
                channelMessages={messages}
                threadMessages={threadMessages}
                threadLoading={threadLoading}
                threadSyncNote={threadSyncNote}
                users={users}
                selfIdentity={selfIdentity}
                capabilities={hostCapabilities}
                highlightQuery={msgSearchOpen ? msgSearchQuery : ''}
                activeMatchTs={threadJumpTs}
                threadQuote={threadQuote}
                focusSignal={threadFocusSignal}
                onRefresh={() => {
                  if (activeView.threadTs) void openThread(activeView.threadTs, { forceSync: true });
                }}
                onAttachThread={() =>
                  void attachMessagesToPrompt(threadMessages, '已附带 Thread 讨论')
                }
                onClose={closeThread}
                onQuote={(m) => {
                  setThreadQuote({
                    ts: m.ts,
                    user_id: m.user_id,
                    user_name: m.user_name || m.user_id || 'Unknown',
                    text: m.text || '',
                  });
                  setThreadFocusSignal((n) => n + 1);
                }}
                onClearQuote={() => setThreadQuote(null)}
                onAttachMessage={(m) => void attachMessagesToPrompt([m], '已附带该条消息')}
                onAskAboutMessage={(m) => {
                  const author = m.user_name || m.user_id || 'Unknown';
                  void askAgentAbout(
                    `请帮我分析并处理这条 Slack Thread 回复（${activeChannel?.name || ''}，当前身份 @${boundIdentity?.name || ''}）：\n${author}: ${m.text}`,
                    threadMessages
                  );
                }}
                onDeleteMessage={deleteMessageItem}
                onSendReply={(t, files) => sendMessage(t, activeView.threadTs, files)}
                onOpenLink={(href) => void openExternalUrl(href)}
              />
            </>
          )}

          <SettingsSheet
            open={settingsOpen}
            clientUiVersion={CLIENT_UI_VERSION}
            boundIdentity={boundIdentity}
            config={config}
            appFactory={appFactory}
            threadManaged={Boolean(currentThreadId)}
            hostAdapters={hostAdapters}
            oauthStatus={oauthStatus}
            authNotice={authNotice}
            inboxItems={inboxItems}
            capabilities={hostCapabilities}
            onClose={() => setSettingsOpen(false)}
            onSwitchIdentity={handleUnbindIdentity}
            onSendHandshake={async (identityId) => {
              const res = await callAppTool(
                'app_get_handshake_prompt',
                { identityId },
                { applyPayload: false }
              );
              if (res?.prompt) {
                await maybeSendHandshake(identityId, res.prompt, true);
              }
            }}
            onReauthIdentity={handleReauthIdentity}
            onReplaceBotToken={(identityId, name, botToken) =>
              handleAddBotToken(name, botToken, identityId)
            }
            scopeActions={scopeActions}
            onRemoveIdentity={handleRemoveIdentity}
            onSaveAppFactory={handleSaveAppFactory}
            onSaveSettings={async (patch) => {
              await callAppTool('app_save_identity_settings', {
                paneId,
                ...patch,
              });
              showToast('设置已保存');
              return '配置已安全保存并同步！';
            }}
            onClearLogs={async (identityId) => {
              try {
                await callAppTool('app_dismiss_inbox', {
                  identityId,
                  clearAll: true,
                });
                setInboxItems([]);
                showToast('已清空投递记录');
              } catch (err) {
                showToast(`清空失败: ${err instanceof Error ? err.message : String(err)}`);
              }
            }}
          />

          <CapabilitiesSheet
            open={capsOpen}
            config={config}
            configSchema={configSchema}
            capabilitiesCatalog={capabilitiesCatalog}
            onClose={() => setCapsOpen(false)}
            onGoToSettings={openSettings}
          />
        </main>

        {manualUrl && (
          <div
            role="alert"
            className="fixed inset-x-2 bottom-2 z-[80] space-y-2 rounded-md border bg-background p-3 text-xs shadow-lg"
          >
            <p>未能打开系统浏览器。请复制链接，粘贴到浏览器中打开。</p>
            <div className="flex items-center gap-1.5">
              <Input
                aria-label="待复制的链接"
                readOnly
                value={manualUrl}
                onFocus={(event) => event.currentTarget.select()}
                className="min-w-0"
              />
              <Button
                size="xs"
                onClick={async () => {
                  if (await copyTextSafe(manualUrl, '已复制链接')) setManualUrl('');
                  else showToast('请选中链接并手动复制');
                }}
              >
                复制
              </Button>
              <Button size="xs" variant="ghost" onClick={() => setManualUrl('')}>
                关闭
              </Button>
            </div>
          </div>
        )}
        <ToastBanner message={toast} />
      </div>
    </PanelProviders>
  );
}
