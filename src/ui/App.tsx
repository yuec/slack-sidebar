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
import { MessageComposer } from '@/components/MessageComposer';
import { MessageList } from '@/components/MessageList';
import { MessageSearchBar } from '@/components/MessageSearchBar';
import { QuickStrip } from '@/components/QuickStrip';
import { SearchResultsPane } from '@/components/SearchResultsPane';
import { SettingsSheet } from '@/components/SettingsSheet';
import { ThreadSheet } from '@/components/ThreadSheet';
import { ToastBanner } from '@/components/ToastBanner';
import { TopBar } from '@/components/TopBar';
import { TooltipProvider } from '@/components/ui/tooltip';
import { buildQuotedPayload, buildTranscript } from '@/lib/utils';
import type {
  ActiveView,
  AuthNotice,
  CapabilitiesCatalog,
  ConfigSchemaField,
  HostCapabilities,
  OAuthStatus,
  PendingWakeup,
  QuoteItem,
  SafeConfig,
  SearchResultMessage,
  SelfIdentity,
  SidecarHealth,
  SlackChannel,
  SlackMessage,
  SlackUser,
  UiPayload,
  WakeupLogEntry,
} from './types';

const CLIENT_UI_VERSION =
  typeof __SLACK_SIDEBAR_UI_VERSION__ !== 'undefined' ? __SLACK_SIDEBAR_UI_VERSION__ : '2.1.0';

export function App() {
  const paneId = useMemo(
    () =>
      globalThis.crypto?.randomUUID?.() ||
      `pane-${Math.random().toString(36).slice(2)}-${Date.now()}`,
    []
  );

  const [channels, setChannels] = useState<SlackChannel[]>([]);
  const [users, setUsers] = useState<SlackUser[]>([]);
  const [activeView, setActiveView] = useState<ActiveView>({ channelId: null, threadTs: null });
  const [activeChannel, setActiveChannel] = useState<SlackChannel | null>(null);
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
  const [wakeupLogs, setWakeupLogs] = useState<WakeupLogEntry[]>([]);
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
  const [toast, setToast] = useState<string | null>(null);
  const [hostCapabilities, setHostCapabilities] = useState<HostCapabilities>(null);

  const appRef = useRef<McpApp | null>(null);
  const hostCapsRef = useRef<HostCapabilities>(null);
  const seqRef = useRef(0);
  const activeChannelIdRef = useRef<string | null>(null);
  const activeThreadTsRef = useRef<string | null>(null);
  const activeChannelRef = useRef<SlackChannel | null>(null);
  const paneBaselineTsRef = useRef<string | null>(null);
  const pollingRef = useRef(false);
  const threadRequestIdRef = useRef(0);
  const searchReqIdRef = useRef(0);
  const threadSyncedAtRef = useRef<Map<string, number>>(new Map());
  const oauthPollTimerRef = useRef<number | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const initializedRef = useRef(false);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
    }, 2600);
  }, []);

  const mergePayload = useCallback((data: UiPayload | undefined | null) => {
    if (!data || typeof data !== 'object') return;
    if (Array.isArray(data.channels)) setChannels(data.channels);
    if (Array.isArray(data.users)) setUsers(data.users);
    if (data.activeView) {
      setActiveView(data.activeView);
      activeChannelIdRef.current = data.activeView.channelId ?? activeChannelIdRef.current;
      activeThreadTsRef.current = data.activeView.threadTs ?? null;
    }
    if ('activeChannel' in data) {
      const nextCh = data.activeChannel ?? null;
      setActiveChannel(nextCh);
      activeChannelRef.current = nextCh;
      if (nextCh?.id) activeChannelIdRef.current = nextCh.id;
    }
    if (Array.isArray(data.messages)) setMessages(data.messages);
    if (Array.isArray(data.threadMessages)) setThreadMessages(data.threadMessages);
    if (data.sidecar) setSidecar(data.sidecar);
    if ('authNotice' in data) setAuthNotice(data.authNotice || null);
    if (data.oauthStatus) setOauthStatus(data.oauthStatus);
    if (data.config) setConfig(data.config);
    if (Array.isArray(data.configSchema)) setConfigSchema(data.configSchema);
    if (data.capabilities) setCapabilitiesCatalog(data.capabilities);
    if ('selfIdentity' in data && data.selfIdentity) setSelfIdentity(data.selfIdentity);
    if (data.pluginVersion) setServerPluginVersion(data.pluginVersion);
    if (Array.isArray(data.wakeupLogs)) setWakeupLogs(data.wakeupLogs);
    if (typeof data.seq === 'number') seqRef.current = data.seq;
  }, []);

  const { app, isConnected, error } = useApp({
    appInfo: { name: 'Slack Sidebar', version: CLIENT_UI_VERSION },
    capabilities: {},
    autoResize: false,
    onAppCreated: (createdApp) => {
      createdApp.ontoolinput = () => {};
      createdApp.ontoolresult = (result) => {
        if (result?.structuredContent) {
          mergePayload(result.structuredContent as UiPayload);
        }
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
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  const callAppTool = useCallback(
    async (
      name: string,
      args: Record<string, unknown> = {},
      { applyPayload = true }: { applyPayload?: boolean } = {}
    ): Promise<UiPayload | undefined> => {
      const currentApp = appRef.current;
      if (!currentApp) throw new Error('尚未连接到 Slack Sidebar MCP Server');
      const res = await currentApp.callServerTool({ name, arguments: args });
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
        await navigator.clipboard?.writeText?.(content);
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
    [copyTextSafe, showToast]
  );

  const dispatchPendingWakeups = useCallback(
    async (items: PendingWakeup[]) => {
      if (!Array.isArray(items) || items.length === 0) return;
      if (!hostCapsRef.current?.message || !appRef.current) return;

      for (const item of items) {
        if (!item || item.channelId !== activeChannelIdRef.current) continue;
        try {
          const claimRes = await callAppTool('app_claim_pane_wakeup', {
            paneId,
            channelId: item.channelId,
            ts: item.ts,
            matchedRule: item.matchedRule,
          });
          if (!claimRes?.claimed) continue;

          const sendRes = await appRef.current.sendMessage({
            role: 'user',
            content: [{ type: 'text', text: item.prompt }],
          });

          const ok = !sendRes?.isError;
          await callAppTool('app_finish_pane_wakeup', {
            paneId,
            channelId: item.channelId,
            ts: item.ts,
            status: ok ? 'sent' : 'failed',
            detail: ok ? 'dispatched via active-pane' : 'host rejected sendMessage',
          });
          if (ok) {
            showToast('已将新 Slack 消息通知当前会话');
          }
        } catch (err) {
          try {
            await callAppTool('app_finish_pane_wakeup', {
              paneId,
              channelId: item.channelId,
              ts: item.ts,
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
      if (initializedRef.current) return;
      initializedRef.current = true;
      try {
        const boot = await callAppTool('app_get_bootstrap', { refresh: false, paneId });
        paneBaselineTsRef.current =
          boot?.latestChannelTs && boot.latestChannelTs !== '0'
            ? boot.latestChannelTs
            : String((Date.now() / 1000).toFixed(6));
      } catch (err) {
        showToast(`初始化失败: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        if (!cancelled) setBootstrapped(true);
      }
    }

    async function pollLoop() {
      if (cancelled || pollingRef.current) return;
      pollingRef.current = true;
      const reqChannelId = activeChannelIdRef.current || undefined;
      const reqThreadTs = activeThreadTsRef.current ?? null;
      try {
        const res = await callAppTool(
          'app_poll_updates',
          {
            paneId,
            lastSeq: seqRef.current,
            channelId: reqChannelId,
            threadTs: reqThreadTs,
            wakeupSinceTs: paneBaselineTsRef.current || undefined,
          },
          { applyPayload: false }
        );
        if (cancelled) return;
        if (
          res &&
          (activeChannelIdRef.current || undefined) === reqChannelId &&
          (activeThreadTsRef.current ?? null) === reqThreadTs
        ) {
          mergePayload(res);
        }
        if (Array.isArray(res?.pendingWakeups) && res.pendingWakeups.length > 0) {
          await dispatchPendingWakeups(res.pendingWakeups);
        }
        if (
          res?.latestChannelTs &&
          res.latestChannelTs !== '0' &&
          (!paneBaselineTsRef.current || res.latestChannelTs > paneBaselineTsRef.current)
        ) {
          paneBaselineTsRef.current = res.latestChannelTs;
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
        await pollLoop();
        scheduleNext();
      }, delay);
    }

    void bootstrap().then(() => {
      if (!cancelled) scheduleNext();
    });

    return () => {
      cancelled = true;
      if (pollTimer) window.clearTimeout(pollTimer);
    };
  }, [isConnected, app, paneId, callAppTool, mergePayload, dispatchPendingWakeups, showToast]);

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

  // Debounced app_search_messages for cached history, thread replies, and workspace/API search
  useEffect(() => {
    if (!msgSearchOpen || !cleanMsgSearchQuery) {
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
            query: cleanMsgSearchQuery,
            channelId: msgSearchScope === 'channel' ? activeChannel?.id || undefined : undefined,
            limit: msgSearchScope === 'channel' ? 50 : 40,
            useSlackApi: msgSearchScope === 'workspace' ? msgSearchUseApi : false,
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
  }, [msgSearchOpen, cleanMsgSearchQuery, msgSearchScope, msgSearchUseApi, activeChannel?.id, callAppTool]);

  // Global Cmd/Ctrl+F opens message search; Escape closes topmost overlay
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') {
        if (!settingsOpen && !capsOpen) {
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
        if (chId) {
          activeThreadTsRef.current = null;
          setActiveView({ channelId: chId, threadTs: null });
          void callAppTool('app_select_view', {
            channelId: chId,
            threadTs: null,
            refresh: false,
            paneId,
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
          channelId,
          threadTs: null,
          refresh: false,
          paneId,
        });
        paneBaselineTsRef.current =
          res?.latestChannelTs && res.latestChannelTs !== '0'
            ? res.latestChannelTs
            : String((Date.now() / 1000).toFixed(6));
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
      if (!currentCh || !threadTs) return;

      const channelId = currentCh.id;
      const cacheKey = `${channelId}:${threadTs}`;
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
            channelId,
            threadTs,
            refresh: false,
            paneId,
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

        if (!config?.demoMode && (forceSync || missingReplies || stale)) {
          setThreadSyncNote('同步最新回复...');
          const syncRes = await callAppTool(
            'app_sync_thread',
            { channelId, threadTs },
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
    [messages, config?.demoMode, callAppTool, mergePayload, paneId, showToast]
  );

  const closeThread = useCallback(() => {
    threadRequestIdRef.current += 1;
    setThreadLoading(false);
    setThreadSyncNote('');
    setThreadQuote(null);
    setThreadJumpTs(null);
    const chId = activeChannelRef.current?.id || activeChannelIdRef.current;
    activeThreadTsRef.current = null;
    if (chId) {
      setActiveView({ channelId: chId, threadTs: null });
      void callAppTool('app_select_view', {
        channelId: chId,
        threadTs: null,
        refresh: false,
        paneId,
      }).catch((err) => showToast(err instanceof Error ? err.message : String(err)));
    } else {
      setActiveView((prev) => ({ ...prev, threadTs: null }));
    }
  }, [callAppTool, paneId, showToast]);

  const sendMessage = useCallback(
    async (rawText: string, threadTs: string | null) => {
      const ch = activeChannelRef.current;
      if (!ch) return;
      const isThread = Boolean(threadTs);
      const quote = isThread ? threadQuote : composerQuote;
      const finalText = quote ? buildQuotedPayload(quote, rawText) : rawText;

      if (isThread) setThreadQuote(null);
      else setComposerQuote(null);

      try {
        await callAppTool('app_send_message', {
          channelId: ch.id,
          text: finalText,
          threadTs,
        });
        if (threadTs) {
          threadSyncedAtRef.current.set(`${ch.id}:${threadTs}`, Date.now());
        }
      } catch (err) {
        if (isThread) setThreadQuote(quote);
        else setComposerQuote(quote);
        showToast(`发送失败: ${err instanceof Error ? err.message : String(err)}`);
        throw err;
      }
    },
    [composerQuote, threadQuote, callAppTool, showToast]
  );

  const deleteMessageItem = useCallback(
    async (m: SlackMessage) => {
      try {
        await callAppTool('app_delete_message', {
          channelId: m.channel_id || activeChannelRef.current?.id,
          ts: m.ts,
          threadTs: activeThreadTsRef.current || null,
        });
        showToast('已撤回消息');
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
          content: [{ type: 'text', text: buildTranscript(activeChannelRef.current, contextMessages) }],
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
        const res = await callAppTool('app_get_oauth_status', {}, { applyPayload: false });
        if (!res) return;
        const status = res.oauthStatus?.status;
        if (status === 'succeeded') {
          stopOAuthPolling();
          mergePayload(res);
          if (res.latestChannelTs && res.latestChannelTs !== '0') {
            paneBaselineTsRef.current = res.latestChannelTs;
          }
          showToast('Slack 一键登录成功');
        } else if (status === 'failed' || status === 'expired' || status === 'cancelled') {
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
  }, [callAppTool, mergePayload, showToast, stopOAuthPolling]);

  const openSettings = useCallback(() => {
    setCapsOpen(false);
    setSettingsOpen(true);
    if (oauthStatus?.status === 'waiting' || oauthStatus?.status === 'exchanging') {
      startOAuthPolling();
    }
  }, [oauthStatus?.status, startOAuthPolling]);

  const startOneClickOAuth = useCallback(async () => {
    setCapsOpen(false);
    setSettingsOpen(true);
    try {
      const res = await callAppTool('app_start_oauth', {}, { applyPayload: false });
      if (res) mergePayload(res);
      const authUrl = res?.oauthStatus?.authorizeUrl;
      if (authUrl) {
        await openExternalUrl(authUrl);
      }
      startOAuthPolling();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  }, [callAppTool, mergePayload, openExternalUrl, showToast, startOAuthPolling]);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const ch = activeChannelRef.current;
      if (ch) {
        await callAppTool('app_select_view', {
          channelId: ch.id,
          threadTs: activeThreadTsRef.current || null,
          refresh: true,
          paneId,
        });
      } else {
        await callAppTool('app_get_bootstrap', { refresh: true, paneId });
      }
      showToast('已刷新');
    } catch (err) {
      showToast(`刷新失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setRefreshing(false);
    }
  }, [callAppTool, paneId, showToast]);

  const handleToggleWatch = useCallback(async () => {
    const ch = activeChannelRef.current;
    if (!ch) return;
    try {
      await callAppTool('app_toggle_watch_channel', {
        channelId: ch.id,
        watched: !ch.watched,
      });
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  }, [callAppTool, showToast]);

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

  const handleToggleQuickWakeup = useCallback(async () => {
    const nextEnabled = !config?.wakeup?.enabled;
    try {
      await callAppTool('app_save_settings', { wakeup: { enabled: nextEnabled } });
      showToast(nextEnabled ? '已开启消息事件唤醒' : '已关闭消息事件唤醒');
    } catch (err) {
      showToast(`切换失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [callAppTool, config?.wakeup?.enabled, showToast]);

  if (error) {
    return (
      <div className="flex h-full items-center justify-center p-4 text-center text-xs text-destructive">
        {`初始化异常: ${error.message}`}
      </div>
    );
  }

  return (
    <TooltipProvider delayDuration={300}>
      <div id="root-shell" className="app-shell flex h-full w-full flex-col overflow-hidden bg-background text-foreground">
        <TopBar
          activeChannel={activeChannel}
          sidecar={sidecar}
          config={config}
          authNotice={authNotice}
          capabilities={hostCapabilities}
          refreshing={refreshing}
          searchOpen={msgSearchOpen}
          onToggleDrawer={() => setDrawerOpen((prev) => !prev)}
          onToggleWatch={() => void handleToggleWatch()}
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
              `请读取我在侧边栏打开的 Slack 会话（${activeChannel?.name || ''}），总结重点并告诉我需要处理什么。`,
              messages
            )
          }
          onOpenSettings={openSettings}
        />

        <QuickStrip
          config={config}
          sidecar={sidecar}
          authNotice={authNotice}
          onToggleWakeup={() => void handleToggleQuickWakeup()}
          onOpenSettings={openSettings}
          onOpenCapabilities={() => {
            setSettingsOpen(false);
            setCapsOpen(true);
          }}
        />

        <Banners
          serverPluginVersion={serverPluginVersion}
          clientUiVersion={CLIENT_UI_VERSION}
          demoMode={Boolean(config?.demoMode)}
          onOneClickLogin={() => void startOneClickOAuth()}
          onSimulateMessage={async () => {
            try {
              await callAppTool('app_simulate_demo_message', {
                channelId: activeChannel?.id,
                triggerWakeup: false,
              });
              showToast('已模拟一条实时来信');
            } catch (err) {
              showToast(err instanceof Error ? err.message : String(err));
            }
          }}
          onSimulateWakeup={async () => {
            try {
              await callAppTool('app_simulate_demo_message', {
                channelId: activeChannel?.id,
                triggerWakeup: true,
              });
              showToast('已注入 @我 唤醒测试消息');
            } catch (err) {
              showToast(err instanceof Error ? err.message : String(err));
            }
          }}
        />

        <main className="relative flex min-h-0 flex-1 overflow-hidden">
          <ChannelSidebar
            channels={channels}
            activeChannelId={activeChannel?.id ?? null}
            searchQuery={searchQuery}
            drawerOpen={drawerOpen}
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
              canUseSlackApi={Boolean(!config?.demoMode && config?.hasUserToken)}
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
                results={msgSearchScope === 'workspace' ? remoteSearchResults : extraChannelHits}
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
                    `请帮我分析并处理这条 Slack 消息（${activeChannel?.name || ''}）：\n${author}: ${m.text}`,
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
              quote={composerQuote}
              focusSignal={composerFocusSignal}
              disabled={!activeChannel}
              onClearQuote={() => setComposerQuote(null)}
              onSend={(t) => sendMessage(t, null)}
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
            onAttachThread={() => void attachMessagesToPrompt(threadMessages, '已附带 Thread 讨论')}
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
                `请帮我分析并处理这条 Slack 消息（${activeChannel?.name || ''}）：\n${author}: ${m.text}`,
                messages
              );
            }}
            onDeleteMessage={deleteMessageItem}
            onSendReply={(t) => sendMessage(t, activeView.threadTs)}
            onOpenLink={(href) => void openExternalUrl(href)}
          />

          <SettingsSheet
            open={settingsOpen}
            clientUiVersion={CLIENT_UI_VERSION}
            config={config}
            selfIdentity={selfIdentity}
            oauthStatus={oauthStatus}
            authNotice={authNotice}
            wakeupLogs={wakeupLogs}
            onClose={() => setSettingsOpen(false)}
            onStartOAuth={() => void startOneClickOAuth()}
            onReopenOAuthUrl={(url) => void openExternalUrl(url)}
            onCopyOAuthUrl={(url) => void copyTextSafe(url, '已复制授权链接')}
            onCancelOAuth={async () => {
              stopOAuthPolling();
              try {
                const res = await callAppTool('app_cancel_oauth', {}, { applyPayload: false });
                if (res) mergePayload(res);
                showToast('已取消登录');
              } catch (err) {
                showToast(err instanceof Error ? err.message : String(err));
              }
            }}
            onSignOut={async () => {
              stopOAuthPolling();
              try {
                await callAppTool('app_sign_out', {});
                showToast('已退出登录');
              } catch (err) {
                showToast(`退出失败: ${err instanceof Error ? err.message : String(err)}`);
                throw err;
              }
            }}
            onSaveSettings={async (patch) => {
              const res = await callAppTool('app_save_settings', patch);
              showToast('设置已保存');
              return res?.syncError
                ? `配置已保存，但 Slack 同步报错：${res.syncError}`
                : '配置已安全保存并完成同步！';
            }}
            onClearLogs={async () => {
              try {
                await callAppTool('app_clear_wakeup_logs', {});
                setWakeupLogs([]);
                showToast('已清空唤醒记录');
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

        <ToastBanner message={toast} />
      </div>
    </TooltipProvider>
  );
}
