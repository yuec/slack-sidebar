import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const CLIENT_UI_VERSION =
  typeof __SLACK_SIDEBAR_UI_VERSION__ !== 'undefined' ? __SLACK_SIDEBAR_UI_VERSION__ : '1.10.0';

const app = new App({ name: 'Slack Sidebar', version: CLIENT_UI_VERSION }, {});

const PANE_ID =
  globalThis.crypto?.randomUUID?.() ||
  `pane-${Math.random().toString(36).slice(2)}-${Date.now()}`;

const state = {
  channels: [],
  users: [],
  activeView: { channelId: null, threadTs: null },
  activeChannel: null,
  messages: [],
  threadMessages: [],
  composerQuote: null,
  threadQuote: null,
  threadLoading: false,
  threadSyncNote: '',
  threadRequestId: 0,
  threadSyncedAt: new Map(),
  manifestYaml: '',
  manifestCreateUrl: '',
  oauthStatus: null,
  oauthPollTimer: null,
  showLoginWizard: false,
  sidecar: null,
  config: null,
  configSchema: [],
  capabilitiesCatalog: null,
  selfIdentity: null,
  serverPluginVersion: null,
  paneBaselineTs: null,
  wakeupLogs: [],
  seq: 0,
  searchQuery: '',
  polling: false,
  drawerOpen: false,
  settingsOpen: false,
  capsOpen: false,
  capabilities: null,
};

const el = (id) => document.getElementById(id);

function showToast(msg) {
  const t = el('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => t.classList.add('hidden'), 2600);
}

async function copyTextSafe(text, okMsg = '已复制到剪贴板') {
  const content = String(text || '');
  if (!content) return false;
  try {
    await navigator.clipboard?.writeText?.(content);
    if (okMsg) showToast(okMsg);
    return true;
  } catch {
    return false;
  }
}

async function openExternalUrl(url) {
  const target = String(url || '').trim();
  if (!target) return false;
  try {
    if (state.capabilities?.openLinks && typeof app.openLink === 'function') {
      const res = await app.openLink({ url: target });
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

function avatarColor(seed) {
  const str = String(seed || 'U');
  let hash = 0;
  for (let i = 0; i < str.length; i += 1) {
    hash = (hash * 31 + str.charCodeAt(i)) | 0;
  }
  return AVATAR_PALETTE[Math.abs(hash) % AVATAR_PALETTE.length];
}

function avatarInitials(name) {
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

function dayKey(ts) {
  const sec = Number(String(ts || '').split('.')[0]);
  if (!Number.isFinite(sec) || sec <= 0) return '';
  const d = new Date(sec * 1000);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

function formatDateDivider(ts) {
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

function formatTs(ts) {
  const sec = Number(String(ts || '').split('.')[0]);
  if (!Number.isFinite(sec) || sec <= 0) return '';
  return new Date(sec * 1000).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function channelGlyph(kind) {
  if (kind === 'im') return '@';
  if (kind === 'mpim') return '◈';
  if (kind === 'private_channel') return '●';
  return '#';
}

function displayChannelTitle(ch) {
  if (!ch) return '未选择频道';
  if (ch.kind === 'im') return String(ch.name || '').replace(/^DM:\s*/i, '');
  return ch.name || ch.id;
}

function createReplySvg() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('width', '13');
  svg.setAttribute('height', '13');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z');
  svg.appendChild(path);
  return svg;
}

function decodeSlackEntities(str) {
  return str.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}

function createExternalLink(href, label) {
  const a = document.createElement('a');
  a.className = 'msg-link';
  a.href = href;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.textContent = label;
  a.addEventListener('click', (e) => {
    if (state.capabilities?.openLinks) {
      e.preventDefault();
      openExternalUrl(href);
    }
  });
  return a;
}

function appendInlineSlack(parent, line, selfHandles) {
  const tokenRe =
    /`([^`\n]+)`|<(https?:\/\/[^|>\s]+)\|([^>]+)>|<(https?:\/\/[^>\s]+)>|<#[A-Z0-9_]+\|([^>]+)>|(https?:\/\/[^\s<>()]+)|(?<![A-Za-z0-9_])\*([^*\n]+?)\*(?![A-Za-z0-9_])|(?<![A-Za-z0-9_])_([^_\n]+?)_(?![A-Za-z0-9_])|(?<![A-Za-z0-9_])~([^~\n]+?)~(?![A-Za-z0-9_])|(?<![\w.@])@([A-Za-z0-9._\-\u4e00-\u9fa5]+)/g;
  let lastIndex = 0;
  for (const match of line.matchAll(tokenRe)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      parent.appendChild(
        document.createTextNode(decodeSlackEntities(line.slice(lastIndex, idx)))
      );
    }
    if (match[1] !== undefined) {
      const code = document.createElement('code');
      code.className = 'msg-inline-code';
      code.textContent = decodeSlackEntities(match[1]);
      parent.appendChild(code);
    } else if (match[2] !== undefined) {
      parent.appendChild(createExternalLink(match[2], decodeSlackEntities(match[3])));
    } else if (match[4] !== undefined) {
      parent.appendChild(createExternalLink(match[4], match[4]));
    } else if (match[5] !== undefined) {
      const chTag = document.createElement('span');
      chTag.className = 'msg-mention';
      chTag.textContent = `#${decodeSlackEntities(match[5])}`;
      parent.appendChild(chTag);
    } else if (match[6] !== undefined) {
      parent.appendChild(createExternalLink(match[6], match[6]));
    } else if (match[7] !== undefined) {
      const strong = document.createElement('strong');
      strong.textContent = decodeSlackEntities(match[7]);
      parent.appendChild(strong);
    } else if (match[8] !== undefined) {
      const em = document.createElement('em');
      em.textContent = decodeSlackEntities(match[8]);
      parent.appendChild(em);
    } else if (match[9] !== undefined) {
      const del = document.createElement('del');
      del.textContent = decodeSlackEntities(match[9]);
      parent.appendChild(del);
    } else if (match[10] !== undefined) {
      const handle = match[10];
      const mention = document.createElement('span');
      const lowerHandle = handle.toLowerCase();
      const isSelf =
        selfHandles.has(lowerHandle) ||
        lowerHandle === 'here' ||
        lowerHandle === 'channel' ||
        lowerHandle === 'everyone';
      mention.className = isSelf ? 'msg-mention msg-mention-self' : 'msg-mention';
      mention.textContent = `@${handle}`;
      parent.appendChild(mention);
    }
    lastIndex = idx + match[0].length;
  }
  if (lastIndex < line.length) {
    parent.appendChild(document.createTextNode(decodeSlackEntities(line.slice(lastIndex))));
  }
}

function renderSlackRichText(text, selfIdentity) {
  const frag = document.createDocumentFragment();
  const selfHandles = new Set(['you']);
  if (selfIdentity) {
    for (const key of [selfIdentity.name, selfIdentity.displayName, selfIdentity.realName]) {
      const clean = String(key || '').trim().toLowerCase();
      if (clean) selfHandles.add(clean);
    }
  }

  const raw = String(text || '');
  const parts = raw.split(/(```[\s\S]*?```)/g);
  for (const part of parts) {
    if (!part) continue;
    if (part.startsWith('```') && part.endsWith('```') && part.length >= 6) {
      let inner = part.slice(3, -3);
      inner = inner.replace(/^[a-zA-Z0-9_-]+\n/, '');
      inner = inner.replace(/^\n/, '').replace(/\n$/, '');
      const pre = document.createElement('pre');
      pre.className = 'msg-code-block';
      const code = document.createElement('code');
      code.textContent = decodeSlackEntities(inner);
      pre.appendChild(code);
      frag.appendChild(pre);
      continue;
    }

    const lines = part.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const ln = lines[i];
      const quoteMatch = ln.match(/^(?:&gt;|>)\s?(.*)$/);
      if (quoteMatch) {
        const q = document.createElement('div');
        q.className = 'msg-quote';
        appendInlineSlack(q, quoteMatch[1], selfHandles);
        frag.appendChild(q);
      } else {
        appendInlineSlack(frag, ln, selfHandles);
        if (i < lines.length - 1) {
          frag.appendChild(document.createElement('br'));
        }
      }
    }
  }
  return frag;
}

function applyThemeContext(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.setAttribute('data-theme', ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

function mergePayload(data) {
  if (!data || typeof data !== 'object') return;
  if (Array.isArray(data.channels)) state.channels = data.channels;
  if (Array.isArray(data.users)) state.users = data.users;
  if (data.activeView) state.activeView = data.activeView;
  if ('activeChannel' in data) state.activeChannel = data.activeChannel;
  if (Array.isArray(data.messages)) state.messages = data.messages;
  if (Array.isArray(data.threadMessages)) state.threadMessages = data.threadMessages;
  if (data.sidecar) state.sidecar = data.sidecar;
  if (typeof data.manifestYaml === 'string') state.manifestYaml = data.manifestYaml;
  if (typeof data.manifestCreateUrl === 'string') state.manifestCreateUrl = data.manifestCreateUrl;
  if (data.oauthStatus) state.oauthStatus = data.oauthStatus;
  if (data.config) state.config = data.config;
  if (Array.isArray(data.configSchema)) state.configSchema = data.configSchema;
  if (data.capabilities) state.capabilitiesCatalog = data.capabilities;
  if ('selfIdentity' in data && data.selfIdentity) state.selfIdentity = data.selfIdentity;
  if (data.pluginVersion) state.serverPluginVersion = data.pluginVersion;
  if (Array.isArray(data.wakeupLogs)) state.wakeupLogs = data.wakeupLogs;
  if (typeof data.seq === 'number') state.seq = data.seq;
}

function buildTranscript(messages, limit = 25) {
  const chName = state.activeChannel?.name || state.activeView?.channelId || 'Slack';
  const slice = (messages || []).slice(-limit);
  const lines = slice.map((m) => `[${formatTs(m.ts)}] ${m.user_name}: ${m.text}`);
  return `Slack (${chName}, ${state.activeChannel?.id || ''}):\n${lines.join('\n')}`;
}

async function attachMessagesToPrompt(messages, label = '已附带当前会话到下次提问') {
  if (!state.capabilities?.updateModelContext) {
    showToast('当前视图不支持附带上下文');
    return;
  }
  const channelId = state.activeChannel?.id;
  const content = [{ type: 'text', text: buildTranscript(messages) }];
  if (channelId) {
    content.push({
      type: 'resource_link',
      uri: `slack://channel/${channelId}`,
      name: `Slack: ${state.activeChannel.name}`,
      mimeType: 'text/plain',
    });
  }
  await app.updateModelContext({ content });
  showToast(label);
}

async function askAgentAbout(promptText, contextMessages) {
  if (!state.capabilities?.message) {
    showToast('当前视图不支持直接发消息给 Agent');
    return;
  }
  if (state.capabilities?.updateModelContext && contextMessages?.length) {
    await app.updateModelContext({
      content: [{ type: 'text', text: buildTranscript(contextMessages) }],
    });
  }
  await app.sendMessage({
    role: 'user',
    content: [{ type: 'text', text: promptText }],
  });
  showToast('已发送给左侧对话 Agent');
}

function renderTopbar() {
  const ch = state.activeChannel;
  el('active-channel-title').textContent = ch
    ? `${channelGlyph(ch.kind)} ${displayChannelTitle(ch)}`
    : '未选择频道';
  const topicText = ch?.topic ? String(ch.topic).trim() : '';
  el('channel-topic').textContent = topicText;
  el('channel-topic').title = topicText;

  const watchBtn = el('btn-watch');
  watchBtn.classList.toggle('active', Boolean(ch?.watched));

  const sc = state.sidecar;
  const dot = el('status-dot');
  const badge = el('sidecar-badge');
  dot.className = 'status-dot';

  if (state.config?.demoMode) {
    dot.classList.add('demo');
    badge.textContent = sc?.running ? 'Demo / Sidecar 在线' : 'Demo 模式';
  } else if (sc?.running) {
    dot.classList.add('live');
    if (sc.socketConnected && sc.socketIdentityMode === 'user') {
      badge.textContent = '实时推送 (用户身份)';
    } else if (sc.socketConnected) {
      badge.textContent = '实时推送 (Socket)';
    } else if (sc.userPollerActive) {
      badge.textContent = '在线 (用户轮询)';
    } else {
      badge.textContent = '实时在线 (待机)';
    }
  } else {
    dot.classList.add('err');
    badge.textContent = sc?.status === 'not_started' ? 'Sidecar 未开启' : `Sidecar: ${sc?.status || '离线'}`;
  }

  el('demo-banner').classList.toggle('hidden', !state.config?.demoMode);
  el('btn-attach').classList.toggle('hidden', !state.capabilities?.updateModelContext);
  el('btn-ask').classList.toggle('hidden', !state.capabilities?.message);

  renderVersionBanner();
  renderQuickStrip();
}

function renderVersionBanner() {
  const banner = el('version-banner');
  const textEl = el('version-banner-text');
  if (!banner || !textEl) return;
  const mismatch =
    Boolean(state.serverPluginVersion) && state.serverPluginVersion !== CLIENT_UI_VERSION;
  banner.classList.toggle('hidden', !mismatch);
  if (mismatch) {
    textEl.textContent = `⚠️ 插件已升级至 v${state.serverPluginVersion}（当前标签页为 v${CLIENT_UI_VERSION} 缓存），请点右侧 Slack 标签上的 × 关闭，再点 + → Slack 重新打开以启用最新设置与功能。`;
  }
}

function renderQuickStrip() {
  const cfg = state.config;
  const wakeBtn = el('btn-quick-wakeup');
  const policyBtn = el('btn-quick-policy');
  if (!cfg) return;

  const wakeOn = Boolean(cfg.wakeup?.enabled);
  const modeLabelMap = {
    'active-pane': '本对话',
    'send-message': '指定对话',
    'new-conversation': '新对话',
  };
  const modeShort = modeLabelMap[cfg.wakeup?.mode || 'active-pane'] || '本对话';
  const scopeTag = [modeShort];
  if (cfg.wakeup?.triggerOnSelfMention !== false) scopeTag.push('@我');
  if (cfg.wakeup?.triggerOnDirectMessage !== false) scopeTag.push('私信');
  if (cfg.wakeup?.triggerOnAllMessages) scopeTag.push('全消息');
  wakeBtn.textContent = wakeOn ? `唤醒: 开 (${scopeTag.join(' / ')})` : '唤醒: 关';
  wakeBtn.classList.toggle('on', wakeOn);

  const sendAsLabel = cfg.sendAs === 'user' ? '本人' : cfg.sendAs === 'bot' ? 'Bot' : '自动';
  const kwCount = Array.isArray(cfg.wakeup?.triggerKeywords) ? cfg.wakeup.triggerKeywords.length : 0;
  const kwText = kwCount ? ` / 关键词 ${kwCount}` : '';
  const watchedText =
    cfg.wakeup?.mode !== 'active-pane' && cfg.wakeup?.watchedChannelsOnly ? ' / 仅星标频道' : '';
  let transportText = `轮询 ${cfg.pollIntervalSec}s`;
  if (cfg.demoMode) {
    transportText = 'Demo 演示';
  } else if (state.sidecar?.socketConnected) {
    const idLabel = state.sidecar.socketIdentityMode === 'user' ? '用户实时' : 'Socket 实时';
    transportText = `${idLabel} / 兜底 ${cfg.pollIntervalSec}s`;
  }
  policyBtn.textContent = `${transportText} / 身份: ${sendAsLabel}${kwText}${watchedText}`;
}

function renderChannels() {
  const container = el('channel-list');
  container.textContent = '';

  const q = state.searchQuery.trim().toLowerCase();
  const filtered = state.channels.filter((c) => !q || c.name.toLowerCase().includes(q));

  const groups = [
    { title: '已关注 (Watched)', items: filtered.filter((c) => c.watched) },
    {
      title: '频道 (Channels)',
      items: filtered.filter((c) => !c.watched && (c.kind === 'public_channel' || c.kind === 'private_channel')),
    },
    {
      title: '私信与群聊 (DMs)',
      items: filtered.filter((c) => !c.watched && (c.kind === 'im' || c.kind === 'mpim')),
    },
  ];

  for (const g of groups) {
    if (g.items.length === 0) continue;
    const h = document.createElement('div');
    h.className = 'channel-group-title';
    h.textContent = g.title;
    container.appendChild(h);

    for (const c of g.items) {
      const btn = document.createElement('button');
      btn.className = 'channel-item';
      if (state.activeChannel?.id === c.id) btn.classList.add('active');

      const left = document.createElement('span');
      left.className = 'channel-item-label';

      const glyph = document.createElement('span');
      glyph.className = 'channel-kind-glyph';
      glyph.textContent = channelGlyph(c.kind);
      left.appendChild(glyph);

      const nameEl = document.createElement('span');
      nameEl.className = 'channel-name-text';
      nameEl.textContent = displayChannelTitle(c);
      left.appendChild(nameEl);

      if (c.watched) {
        const star = document.createElement('span');
        star.className = 'channel-star-dot';
        star.textContent = '★';
        left.appendChild(star);
      }
      btn.appendChild(left);

      if (c.unread_count > 0) {
        const badge = document.createElement('span');
        badge.className = 'badge unread';
        badge.textContent = String(c.unread_count);
        btn.appendChild(badge);
      }

      btn.addEventListener('click', () => selectChannel(c.id, null));
      container.appendChild(btn);
    }
  }

  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = '无匹配频道';
    container.appendChild(empty);
  }
}

function createMessageCard(m, { isThreadView = false, compact = false } = {}) {
  const card = document.createElement('div');
  card.className = compact ? 'msg-card msg-compact' : 'msg-card';

  const authorName = m.user_name || m.user_id || 'Unknown';
  const gutter = document.createElement('div');
  gutter.className = 'msg-gutter';
  if (compact) {
    const compactTime = document.createElement('span');
    compactTime.className = 'msg-compact-time';
    compactTime.textContent = formatTs(m.ts);
    gutter.appendChild(compactTime);
  } else {
    const av = document.createElement('div');
    av.className = 'msg-avatar';
    av.style.backgroundColor = avatarColor(m.user_id || authorName);
    av.textContent = avatarInitials(authorName);
    gutter.appendChild(av);
  }

  const content = document.createElement('div');
  content.className = 'msg-content';

  if (!compact) {
    const head = document.createElement('div');
    head.className = 'msg-head';

    const author = document.createElement('span');
    author.className = 'msg-author';
    author.textContent = authorName;

    const time = document.createElement('span');
    time.className = 'msg-time';
    time.textContent = formatTs(m.ts);

    head.append(author, time);
    content.appendChild(head);
  }

  const actions = document.createElement('div');
  actions.className = 'msg-actions';

  if (!isThreadView) {
    const replyBtn = document.createElement('button');
    replyBtn.className = 'msg-action-btn';
    replyBtn.textContent = '回复';
    replyBtn.addEventListener('click', () => openThread(m.thread_ts || m.ts));
    actions.appendChild(replyBtn);
  }

  const quoteBtn = document.createElement('button');
  quoteBtn.className = 'msg-action-btn';
  quoteBtn.textContent = '引用';
  quoteBtn.addEventListener('click', () => setQuote(isThreadView ? 'thread' : 'main', m));
  actions.appendChild(quoteBtn);

  if (state.capabilities?.updateModelContext) {
    const attBtn = document.createElement('button');
    attBtn.className = 'msg-action-btn';
    attBtn.textContent = '附带';
    attBtn.addEventListener('click', () => attachMessagesToPrompt([m], '已附带该条消息'));
    actions.appendChild(attBtn);
  }

  if (state.capabilities?.message) {
    const askBtn = document.createElement('button');
    askBtn.className = 'msg-action-btn';
    askBtn.textContent = '问 Agent';
    askBtn.addEventListener('click', () =>
      askAgentAbout(
        `请帮我分析并处理这条 Slack 消息（${state.activeChannel?.name || ''}）：\n${authorName}: ${m.text}`,
        state.messages
      )
    );
    actions.appendChild(askBtn);
  }

  if (isOwnMessage(m)) {
    const delBtn = document.createElement('button');
    delBtn.className = 'msg-action-btn';
    delBtn.textContent = '撤回';
    let confirmTimer = null;
    delBtn.addEventListener('click', async () => {
      if (delBtn.dataset.confirming !== '1') {
        delBtn.dataset.confirming = '1';
        delBtn.textContent = '确认撤回?';
        delBtn.classList.add('msg-action-danger');
        clearTimeout(confirmTimer);
        confirmTimer = setTimeout(() => {
          delBtn.dataset.confirming = '';
          delBtn.textContent = '撤回';
          delBtn.classList.remove('msg-action-danger');
        }, 3500);
        return;
      }
      clearTimeout(confirmTimer);
      delBtn.disabled = true;
      delBtn.textContent = '撤回中...';
      try {
        await callAppTool('app_delete_message', {
          channelId: m.channel_id || state.activeChannel?.id,
          ts: m.ts,
          threadTs: state.activeView?.threadTs || null,
        });
        showToast('已撤回消息');
      } catch (err) {
        delBtn.disabled = false;
        delBtn.dataset.confirming = '';
        delBtn.textContent = '撤回';
        delBtn.classList.remove('msg-action-danger');
        showToast(`撤回失败: ${err.message}`);
      }
    });
    actions.appendChild(delBtn);
  }

  if (actions.childNodes.length > 0) {
    card.appendChild(actions);
  }

  const body = document.createElement('div');
  body.className = 'msg-body';
  body.appendChild(renderSlackRichText(m.text, state.selfIdentity));
  content.appendChild(body);

  if (Array.isArray(m.reactions) && m.reactions.length > 0) {
    const rxWrap = document.createElement('div');
    rxWrap.className = 'msg-reactions';
    for (const r of m.reactions) {
      const chip = document.createElement('span');
      chip.className = 'msg-reaction-chip';
      chip.textContent = `:${r.name}: ${r.count}`;
      rxWrap.appendChild(chip);
    }
    content.appendChild(rxWrap);
  }

  if (!isThreadView && m.reply_count > 0) {
    const pill = document.createElement('button');
    pill.className = 'msg-thread-pill';
    pill.appendChild(createReplySvg());
    const countSpan = document.createElement('span');
    countSpan.textContent = `${m.reply_count} 条回复`;
    const hintSpan = document.createElement('span');
    hintSpan.className = 'msg-thread-pill-hint';
    hintSpan.textContent = '查看线程 →';
    pill.append(countSpan, hintSpan);
    pill.addEventListener('click', () => openThread(m.ts));
    content.appendChild(pill);
  }

  card.append(gutter, content);
  return card;
}

function shouldCompactGroup(prev, curr) {
  if (!prev || !curr) return false;
  if (prev.reply_count > 0) return false;
  if (dayKey(prev.ts) !== dayKey(curr.ts)) return false;
  const prevAuthor = prev.user_id || prev.user_name || '';
  const currAuthor = curr.user_id || curr.user_name || '';
  if (!prevAuthor || prevAuthor !== currAuthor) return false;
  const diff = Number(String(curr.ts).split('.')[0]) - Number(String(prev.ts).split('.')[0]);
  return Number.isFinite(diff) && diff >= 0 && diff <= 300;
}

function renderMessages() {
  const list = el('messages-list');
  const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
  list.textContent = '';

  if (!state.messages.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = '当前频道暂无消息';
    list.appendChild(empty);
  } else {
    let lastDay = '';
    let prevMsg = null;
    for (const m of state.messages) {
      const dKey = dayKey(m.ts);
      if (dKey && dKey !== lastDay) {
        const div = document.createElement('div');
        div.className = 'msg-date-divider';
        const label = document.createElement('span');
        label.className = 'msg-date-label';
        label.textContent = formatDateDivider(m.ts);
        div.appendChild(label);
        list.appendChild(div);
        lastDay = dKey;
        prevMsg = null;
      }
      const compact = shouldCompactGroup(prevMsg, m);
      list.appendChild(createMessageCard(m, { isThreadView: false, compact }));
      prevMsg = m;
    }
  }

  if (nearBottom) {
    list.scrollTop = list.scrollHeight;
  }
}

function renderThreadPane() {
  const pane = el('thread-pane');
  const threadTs = state.activeView?.threadTs;
  pane.classList.toggle('hidden', !threadTs);
  if (!threadTs) return;

  const progress = el('thread-progress');
  if (progress) progress.classList.toggle('hidden', !state.threadLoading);

  const syncEl = el('thread-sync-status');
  if (syncEl) {
    const note = state.threadSyncNote || (state.threadLoading ? '加载中...' : '');
    syncEl.textContent = note;
    syncEl.classList.toggle('hidden', !note);
  }

  const list = el('thread-messages');
  const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
  list.textContent = '';

  const parentFromChannel = state.messages.find((m) => m.ts === threadTs);
  const firstInThread = state.threadMessages.find((m) => m.ts === threadTs) || parentFromChannel;
  const replies = state.threadMessages.filter((m) => m.ts !== threadTs);

  const badge = el('thread-count-badge');
  if (badge) {
    const totalCount = replies.length || Number(firstInThread?.reply_count || 0);
    badge.textContent = totalCount > 0 ? `${totalCount} 条回复` : '';
    badge.classList.toggle('hidden', totalCount <= 0);
  }

  if (firstInThread) {
    list.appendChild(createMessageCard(firstInThread, { isThreadView: true, compact: false }));
  }

  const div = document.createElement('div');
  div.className = 'thread-divider';
  div.textContent =
    replies.length > 0
      ? `${replies.length} 条回复`
      : state.threadLoading
        ? '正在获取 Thread 回复...'
        : '暂无回复，在下方输入第一条回复';
  list.appendChild(div);

  let prevReply = null;
  for (const r of replies) {
    const compact = shouldCompactGroup(prevReply, r);
    list.appendChild(createMessageCard(r, { isThreadView: true, compact }));
    prevReply = r;
  }

  el('btn-thread-attach').classList.toggle('hidden', !state.capabilities?.updateModelContext);

  if (nearBottom) {
    list.scrollTop = list.scrollHeight;
  }
}

function syncSettingsFormVisibility() {
  const enabled = el('set-wake-enabled').checked;
  const mode = el('set-wake-mode').value || 'active-pane';

  el('wake-config-body').classList.toggle('settings-card-dim', !enabled);
  el('settings-card-triggers').classList.toggle('settings-card-dim', !enabled);

  el('wake-send-msg-fields').classList.toggle('hidden', mode !== 'send-message');
  el('wake-bg-scope-fields').classList.toggle('hidden', mode === 'active-pane');

  const modeDescriptions = {
    'active-pane':
      '仅当本对话右侧边栏当前选中的频道/私信收到匹配消息（含主消息与线程回复）时，精准唤醒当前对话。',
    'send-message':
      '由后台 Sidecar 通过 agentapi send-message 追加到下方指定的 Antigravity Conversation ID。',
    'new-conversation':
      '由后台 Sidecar 通过 agentapi new-conversation 为每条触发消息新建一个 Antigravity 对话。',
  };
  el('wake-mode-desc').textContent =
    modeDescriptions[mode] || modeDescriptions['active-pane'];
}

function renderAccountCard() {
  const cfg = state.config;
  if (!cfg) return;

  const isLoggedIn = Boolean(!cfg.demoMode && cfg.hasUserToken);
  const badge = el('account-transport-badge');
  badge.className = 'badge';
  if (!isLoggedIn) {
    badge.textContent = '未登录 (Demo)';
  } else if (state.sidecar?.socketConnected) {
    badge.className = 'badge ok';
    badge.textContent = '实时推送已就绪';
  } else if (cfg.hasAppToken) {
    badge.className = 'badge warn';
    badge.textContent = '实时连接准备中';
  } else {
    badge.className = 'badge accent';
    badge.textContent = '标准轮询模式';
  }

  el('account-logged-in').classList.toggle('hidden', !isLoggedIn);
  if (isLoggedIn) {
    const idLabel =
      state.selfIdentity?.displayName ||
      state.selfIdentity?.name ||
      state.selfIdentity?.userId ||
      'Slack 用户';
    const av = el('account-avatar');
    av.style.backgroundColor = avatarColor(state.selfIdentity?.userId || idLabel);
    av.textContent = avatarInitials(idLabel);
    el('account-name').textContent = idLabel.startsWith('@') ? idLabel : `@${idLabel}`;

    const metaParts = [];
    if (state.selfIdentity?.userId) metaParts.push(state.selfIdentity.userId);
    if (cfg.teamName) metaParts.push(cfg.teamName);
    metaParts.push(cfg.hasAppToken ? 'Socket Mode 实时' : `轮询 ${cfg.pollIntervalSec}s`);
    el('account-meta').textContent = metaParts.join(' / ');
    el('btn-upgrade-realtime').classList.toggle('hidden', Boolean(cfg.hasAppToken));
  }

  const oauthWaiting =
    state.oauthStatus?.status === 'waiting' || state.oauthStatus?.status === 'exchanging';
  const showBox = !isLoggedIn || state.showLoginWizard || oauthWaiting;
  el('oauth-login-box').classList.toggle('hidden', !showBox);
  el('btn-close-login-box').classList.toggle('hidden', !isLoggedIn);

  const clientIdInput = el('set-oauth-client-id');
  if (document.activeElement !== clientIdInput && !clientIdInput.value && cfg.oauthClientId) {
    clientIdInput.value = cfg.oauthClientId;
  }
  el('mask-oauth-secret').textContent = cfg.hasOauthClientSecret
    ? cfg.oauthClientSecretMasked
    : '未配置';
  el('oauth-redirect-hint').textContent = `回调地址：${cfg.oauthRedirectUri || 'http://localhost:29481/oauth/callback'}`;

  el('oauth-waiting-box').classList.toggle('hidden', !oauthWaiting);
  if (oauthWaiting) {
    el('oauth-waiting-text').textContent =
      state.oauthStatus?.status === 'exchanging'
        ? '已收到回调，正在换取 Slack 凭证并同步工作区...'
        : '正在等待浏览器完成 Slack 授权...';
  }
}

function populateSettingsForm() {
  const cfg = state.config;
  if (!cfg) return;
  el('settings-version-badge').textContent = `v${CLIENT_UI_VERSION}`;

  el('set-demo-mode').checked = Boolean(cfg.demoMode);
  el('mask-user-token').textContent = cfg.hasUserToken ? cfg.userTokenMasked : '未配置';
  el('mask-bot-token').textContent = cfg.hasBotToken ? cfg.botTokenMasked : '未配置';
  el('mask-app-token').textContent = cfg.hasAppToken ? cfg.appTokenMasked : '未配置';
  el('set-send-as').value = cfg.sendAs || 'auto';
  el('set-poll-sec').value = String(cfg.pollIntervalSec || 5);
  if (document.activeElement !== el('set-oauth-client-id')) {
    el('set-oauth-client-id').value = cfg.oauthClientId || '';
  }

  if (cfg.demoMode) {
    el('conn-summary-text').textContent = '连接与高级凭证（Demo 模式）';
  } else {
    el('conn-summary-text').textContent = cfg.hasAppToken
      ? '连接与高级凭证（实时推送 xapp- 已配置）'
      : '连接与高级凭证（标准轮询 / 可选升级 xapp-）';
  }

  const sendAsText = cfg.sendAs === 'user' ? '本人身份' : cfg.sendAs === 'bot' ? 'Bot' : '自动(本人优先)';
  el('compat-summary-text').textContent = `高级兼容选项（身份: ${sendAsText} / 兜底 ${cfg.pollIntervalSec}s${cfg.hasBotToken ? ' / 含 xoxb-' : ''}）`;

  renderAccountCard();

  const idPill = el('wake-self-identity-pill');
  if (cfg.demoMode) {
    idPill.textContent = '当前身份：Demo 演示账号 (@you)';
  } else if (state.selfIdentity?.userId) {
    const label =
      state.selfIdentity.displayName || state.selfIdentity.name || state.selfIdentity.userId;
    idPill.textContent = `当前本人账号：@${label} (${state.selfIdentity.userId})`;
  } else {
    idPill.textContent = '当前本人账号：等待 Sidecar 同步身份...';
  }

  const w = cfg.wakeup || {};
  el('set-wake-enabled').checked = Boolean(w.enabled);
  el('set-wake-mode').value = w.mode || 'active-pane';
  el('set-wake-conv').value = w.targetConversationId || '';
  el('set-wake-self-mention').checked = w.triggerOnSelfMention !== false;
  el('set-wake-dm').checked = w.triggerOnDirectMessage !== false;
  el('set-wake-all').checked = Boolean(w.triggerOnAllMessages);
  el('set-wake-active-only').checked = w.activeChannelOnly !== false;
  el('set-wake-watched').checked = Boolean(w.watchedChannelsOnly);
  const kwList = Array.isArray(w.triggerKeywords) ? w.triggerKeywords : [];
  el('set-wake-keywords').value = kwList.join(', ');
  const cdVal = Number(w.cooldownSec ?? 0);
  el('set-wake-cooldown').value = String(cdVal);
  const advParts = [];
  if (kwList.length) advParts.push(`${kwList.length} 个关键词`);
  if (cdVal > 0) advParts.push(`冷却 ${cdVal}s`);
  el('wake-advanced-summary-text').textContent = advParts.length
    ? `高级过滤（${advParts.join(' / ')}）`
    : '高级过滤（关键词 / 冷却防刷屏）';

  syncSettingsFormVisibility();
  renderWakeupLogs();
}

function renderWakeupLogs() {
  const wrap = el('wakeup-logs');
  wrap.textContent = '';
  if (!state.wakeupLogs.length) {
    const hint = document.createElement('div');
    hint.className = 'form-hint';
    hint.textContent = '暂无唤醒记录';
    wrap.appendChild(hint);
    return;
  }
  for (const w of state.wakeupLogs) {
    const item = document.createElement('div');
    item.className = 'log-item';
    const time = new Date(w.created_at).toLocaleTimeString([], { hour12: false });
    const line1 = document.createElement('div');
    line1.textContent = `[${time}] ${w.status.toUpperCase()} / ${w.channel_id} / ${w.matched_rule}`;
    const line2 = document.createElement('div');
    line2.className = 'form-hint';
    line2.textContent = `${w.command_mode}${w.detail ? ` → ${w.detail}` : ''}`;
    item.append(line1, line2);
    wrap.appendChild(item);
  }
}

function readConfigValueByKey(cfg, key) {
  if (!cfg) return '';
  if (key === 'userToken') return cfg.hasUserToken ? cfg.userTokenMasked : '未配置';
  if (key === 'botToken') return cfg.hasBotToken ? cfg.botTokenMasked : '未配置';
  if (key === 'appToken') return cfg.hasAppToken ? cfg.appTokenMasked : '未配置';
  if (key === 'oauthClientSecret') return cfg.hasOauthClientSecret ? cfg.oauthClientSecretMasked : '未配置';
  if (key.startsWith('wakeup.')) {
    const sub = key.slice('wakeup.'.length);
    const val = cfg.wakeup?.[sub];
    return Array.isArray(val) ? val.join(', ') : String(val ?? '');
  }
  return String(cfg[key] ?? '');
}

function renderCapabilitiesPane() {
  const body = el('capabilities-body');
  body.textContent = '';

  const cat = state.capabilitiesCatalog;
  const schema = state.configSchema || [];
  const cfg = state.config;

  // 1. Config items
  const cfgSec = document.createElement('div');
  cfgSec.className = 'cap-section';
  const cfgTitle = document.createElement('div');
  cfgTitle.className = 'cap-section-title';
  cfgTitle.textContent = `配置项 (${schema.length} 项 / 非敏感项可由模型直接修改)`;
  cfgSec.appendChild(cfgTitle);

  for (const field of schema) {
    const card = document.createElement('div');
    card.className = 'cap-card';

    const head = document.createElement('div');
    head.className = 'cap-card-head';
    const keyEl = document.createElement('span');
    keyEl.className = 'cap-code';
    keyEl.textContent = field.key;
    const valEl = document.createElement('span');
    valEl.className = 'badge';
    valEl.textContent = readConfigValueByKey(cfg, field.key) || '(空)';
    head.append(keyEl, valEl);

    const desc = document.createElement('div');
    desc.className = 'form-hint';
    desc.textContent = field.description;

    const meta = document.createElement('div');
    meta.className = 'form-hint';
    meta.textContent = `Env: ${field.env} / ${field.secret ? '敏感凭证(仅UI/文件)' : '模型可读写'}`;

    card.append(head, desc, meta);
    cfgSec.appendChild(card);
  }
  body.appendChild(cfgSec);

  // 2. Exposed MCP Tools
  if (cat?.tools?.length) {
    const toolSec = document.createElement('div');
    toolSec.className = 'cap-section';
    const toolTitle = document.createElement('div');
    toolTitle.className = 'cap-section-title';
    toolTitle.textContent = `暴露给模型的 MCP 工具 (${cat.tools.length} 个)`;
    toolSec.appendChild(toolTitle);

    for (const t of cat.tools) {
      const card = document.createElement('div');
      card.className = 'cap-card';
      const head = document.createElement('div');
      head.className = 'cap-card-head';
      const nameEl = document.createElement('span');
      nameEl.className = 'cap-code';
      nameEl.textContent = t.name;
      const titleEl = document.createElement('span');
      titleEl.textContent = t.title;
      head.append(nameEl, titleEl);

      const desc = document.createElement('div');
      desc.className = 'form-hint';
      desc.textContent = t.description;
      card.append(head, desc);
      toolSec.appendChild(card);
    }
    body.appendChild(toolSec);
  }

  // 3. Resources & Sidecar
  if (cat?.resources?.length) {
    const resSec = document.createElement('div');
    resSec.className = 'cap-section';
    const resTitle = document.createElement('div');
    resTitle.className = 'cap-section-title';
    resTitle.textContent = `MCP 资源 (${cat.resources.length} 个) & Sidecar`;
    resSec.appendChild(resTitle);

    for (const r of cat.resources) {
      const card = document.createElement('div');
      card.className = 'cap-card';
      const uriEl = document.createElement('div');
      uriEl.className = 'cap-code';
      uriEl.textContent = `${r.uri} (${r.mimeType})`;
      const desc = document.createElement('div');
      desc.className = 'form-hint';
      desc.textContent = r.description;
      card.append(uriEl, desc);
      resSec.appendChild(card);
    }

    if (cat.sidecarFeatures?.length) {
      const scCard = document.createElement('div');
      scCard.className = 'cap-card';
      const scHead = document.createElement('div');
      scHead.className = 'cap-card-head';
      scHead.textContent = 'Sidecar 实时后台能力';
      scCard.appendChild(scHead);
      for (const f of cat.sidecarFeatures) {
        const line = document.createElement('div');
        line.className = 'form-hint';
        line.textContent = `- ${f}`;
        scCard.appendChild(line);
      }
      resSec.appendChild(scCard);
    }
    body.appendChild(resSec);
  }
}

function renderAll() {
  renderTopbar();
  renderChannels();
  renderMessages();
  renderThreadPane();
  if (state.settingsOpen) {
    renderAccountCard();
    renderWakeupLogs();
  }
  if (state.capsOpen) renderCapabilitiesPane();
}

async function callAppTool(name, args = {}, { applyPayload = true } = {}) {
  const res = await app.callServerTool({ name, arguments: args });
  if (res?.isError) {
    const errText = res.content?.[0]?.text || '操作失败';
    throw new Error(errText);
  }
  if (applyPayload && res?.structuredContent) {
    mergePayload(res.structuredContent);
    renderAll();
  }
  return res?.structuredContent;
}

function setDrawerOpen(open) {
  state.drawerOpen = Boolean(open);
  el('channel-pane').classList.toggle('open', state.drawerOpen);
  el('drawer-backdrop')?.classList.toggle('hidden', !state.drawerOpen);
}

function isOwnMessage(m) {
  if (!m) return false;
  if (m.source === 'sent' || m.user_id === 'UDEMO_SELF') return true;
  return Boolean(state.selfIdentity?.userId && m.user_id === state.selfIdentity.userId);
}

function quotePreviewSnippet(text) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  if (!flat) return '(empty message)';
  return flat.length > 72 ? `${flat.slice(0, 69)}...` : flat;
}

function renderQuoteBars() {
  const mainBar = el('composer-quote-bar');
  const mainText = el('composer-quote-text');
  if (mainBar && mainText) {
    const q = state.composerQuote;
    mainBar.classList.toggle('hidden', !q);
    mainText.textContent = q
      ? `引用 ${q.user_name || q.user_id || 'Unknown'}：${quotePreviewSnippet(q.text)}`
      : '';
  }

  const threadBar = el('thread-quote-bar');
  const threadText = el('thread-quote-text');
  if (threadBar && threadText) {
    const q = state.threadQuote;
    threadBar.classList.toggle('hidden', !q);
    threadText.textContent = q
      ? `引用 ${q.user_name || q.user_id || 'Unknown'}：${quotePreviewSnippet(q.text)}`
      : '';
  }
}

function setQuote(target, msg) {
  if (!msg) return;
  const quoteObj = {
    ts: msg.ts,
    user_id: msg.user_id,
    user_name: msg.user_name || msg.user_id || 'Unknown',
    text: msg.text || '',
  };
  if (target === 'thread') {
    state.threadQuote = quoteObj;
    renderQuoteBars();
    el('thread-input')?.focus();
  } else {
    state.composerQuote = quoteObj;
    renderQuoteBars();
    el('composer-input')?.focus();
  }
}

function buildQuotedPayload(quote, replyText) {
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

async function selectChannel(channelId, threadTs = null) {
  setDrawerOpen(false);
  state.composerQuote = null;
  state.threadQuote = null;
  renderQuoteBars();
  const matched = state.channels.find((c) => c.id === channelId);
  if (matched) {
    state.activeChannel = { ...matched, unread_count: 0 };
    state.activeView = { channelId, threadTs };
    state.threadRequestId += 1;
    state.threadLoading = false;
    state.threadSyncNote = '';
    renderTopbar();
    renderChannels();
    renderThreadPane();
  }
  try {
    const res = await callAppTool('app_select_view', {
      channelId,
      threadTs,
      refresh: false,
      paneId: PANE_ID,
    });
    if (res?.latestChannelTs && res.latestChannelTs !== '0') {
      state.paneBaselineTs = res.latestChannelTs;
    } else {
      state.paneBaselineTs = String((Date.now() / 1000).toFixed(6));
    }
  } catch (err) {
    showToast(err.message);
  }
}

async function openThread(threadTs, { forceSync = false } = {}) {
  if (!state.activeChannel || !threadTs) return;
  const channelId = state.activeChannel.id;
  const cacheKey = `${channelId}:${threadTs}`;
  const reqId = ++state.threadRequestId;

  const sameThread =
    state.activeView?.channelId === channelId && state.activeView?.threadTs === threadTs;
  state.activeView = { ...state.activeView, channelId, threadTs };

  const parentMsg = state.messages.find((m) => m.ts === threadTs);
  if (!sameThread) {
    state.threadMessages = parentMsg ? [parentMsg] : [];
    state.threadQuote = null;
    renderQuoteBars();
  }

  state.threadLoading = true;
  state.threadSyncNote = '';
  renderThreadPane();

  try {
    const selectRes = await callAppTool(
      'app_select_view',
      {
        channelId,
        threadTs,
        refresh: false,
        paneId: PANE_ID,
      },
      { applyPayload: false }
    );
    if (reqId !== state.threadRequestId) return;
    if (selectRes) {
      mergePayload(selectRes);
    }

    const cachedList = Array.isArray(selectRes?.threadMessages)
      ? selectRes.threadMessages
      : state.threadMessages;
    const expectedTotal = Number(parentMsg?.reply_count || 0) + (parentMsg ? 1 : 0);
    const lastSynced = state.threadSyncedAt.get(cacheKey) || 0;
    const stale = Date.now() - lastSynced > 10000;
    const missingReplies = expectedTotal > cachedList.length;

    if (!state.config?.demoMode && (forceSync || missingReplies || stale)) {
      state.threadSyncNote = '同步最新回复...';
      renderAll();
      const syncRes = await callAppTool(
        'app_sync_thread',
        { channelId, threadTs },
        { applyPayload: false }
      );
      if (reqId !== state.threadRequestId) return;
      if (syncRes) {
        mergePayload(syncRes);
      }
      if (syncRes?.synced) {
        state.threadSyncedAt.set(cacheKey, Date.now());
        state.threadSyncNote = '';
      } else if (syncRes?.rateLimited) {
        state.threadSyncNote = '已显示缓存（Slack 限流）';
      } else if (syncRes?.syncError) {
        state.threadSyncNote = '已显示缓存（同步超时）';
      }
    } else {
      state.threadSyncNote = '';
    }
  } catch (err) {
    if (reqId === state.threadRequestId) {
      state.threadSyncNote = '';
      showToast(err.message);
    }
  } finally {
    if (reqId === state.threadRequestId) {
      state.threadLoading = false;
      renderAll();
    }
  }
}

async function sendCurrentMessage(threadTs = null) {
  if (!state.activeChannel) return;
  const isThread = Boolean(threadTs);
  const inputEl = isThread ? el('thread-input') : el('composer-input');
  const text = inputEl.value.trim();
  if (!text) return;
  const activeQuote = isThread ? state.threadQuote : state.composerQuote;
  const finalText = activeQuote ? buildQuotedPayload(activeQuote, text) : text;

  inputEl.value = '';
  inputEl.style.height = 'auto';
  if (isThread) {
    state.threadQuote = null;
  } else {
    state.composerQuote = null;
  }
  renderQuoteBars();

  try {
    await callAppTool('app_send_message', {
      channelId: state.activeChannel.id,
      text: finalText,
      threadTs,
    });
    if (threadTs) {
      state.threadSyncedAt.set(`${state.activeChannel.id}:${threadTs}`, Date.now());
    }
  } catch (err) {
    inputEl.value = text;
    if (isThread) {
      state.threadQuote = activeQuote;
    } else {
      state.composerQuote = activeQuote;
    }
    renderQuoteBars();
    showToast(`发送失败: ${err.message}`);
  }
}

async function dispatchPendingWakeups(items) {
  if (!Array.isArray(items) || items.length === 0) return;
  if (!state.capabilities?.message) return;

  for (const item of items) {
    if (!item || item.channelId !== state.activeChannel?.id) continue;
    try {
      const claimRes = await callAppTool('app_claim_pane_wakeup', {
        paneId: PANE_ID,
        channelId: item.channelId,
        ts: item.ts,
        matchedRule: item.matchedRule,
      });
      if (!claimRes?.claimed) continue;

      const sendRes = await app.sendMessage({
        role: 'user',
        content: [{ type: 'text', text: item.prompt }],
      });

      const ok = !sendRes?.isError;
      await callAppTool('app_finish_pane_wakeup', {
        paneId: PANE_ID,
        channelId: item.channelId,
        ts: item.ts,
        status: ok ? 'sent' : 'failed',
        detail: ok ? 'dispatched via active-pane' : 'host rejected sendMessage',
      });
      if (ok) {
        showToast('⚡ 已将新 Slack 消息通知当前会话');
      }
    } catch (err) {
      try {
        await callAppTool('app_finish_pane_wakeup', {
          paneId: PANE_ID,
          channelId: item.channelId,
          ts: item.ts,
          status: 'failed',
          detail: err?.message || 'sendMessage error',
        });
      } catch {
        // ignore
      }
    }
  }
}

async function pollLoop() {
  if (state.polling) return;
  state.polling = true;
  const reqChannelId = state.activeChannel?.id || undefined;
  const reqThreadTs = state.activeView?.threadTs ?? null;
  try {
    const res = await callAppTool(
      'app_poll_updates',
      {
        paneId: PANE_ID,
        lastSeq: state.seq,
        channelId: reqChannelId,
        threadTs: reqThreadTs,
        wakeupSinceTs: state.paneBaselineTs || undefined,
      },
      { applyPayload: false }
    );
    if (
      res &&
      state.activeChannel?.id === reqChannelId &&
      (state.activeView?.threadTs ?? null) === reqThreadTs
    ) {
      mergePayload(res);
      renderAll();
    }

    if (Array.isArray(res?.pendingWakeups) && res.pendingWakeups.length > 0) {
      await dispatchPendingWakeups(res.pendingWakeups);
    }

    if (
      res?.latestChannelTs &&
      res.latestChannelTs !== '0' &&
      (!state.paneBaselineTs || res.latestChannelTs > state.paneBaselineTs)
    ) {
      state.paneBaselineTs = res.latestChannelTs;
    }
  } catch {
    // ignore transient poll errors
  } finally {
    state.polling = false;
  }
}

function scheduleNextPoll() {
  const delay = document.visibilityState === 'visible' ? 2000 : 3000;
  setTimeout(async () => {
    await pollLoop();
    scheduleNextPoll();
  }, delay);
}

function autoResizeTextarea(ta) {
  ta.style.height = 'auto';
  ta.style.height = `${Math.min(132, ta.scrollHeight)}px`;
}

function createImeGuard(textareaEl) {
  let composing = false;
  let lastCompositionEndAt = 0;
  textareaEl.addEventListener('compositionstart', () => {
    composing = true;
  });
  textareaEl.addEventListener('compositionend', () => {
    composing = false;
    lastCompositionEndAt = Date.now();
  });
  return {
    isImeEvent: (e) =>
      Boolean(
        e.isComposing ||
          e.keyCode === 229 ||
          composing ||
          (e.key === 'Enter' && Date.now() - lastCompositionEndAt < 120)
      ),
  };
}

function attachMentionAutocomplete(textareaEl, menuEl) {
  let activeItems = [];
  let activeIndex = 0;
  let currentMatch = null;

  function close() {
    activeItems = [];
    activeIndex = 0;
    currentMatch = null;
    menuEl.classList.add('hidden');
    menuEl.textContent = '';
  }

  function updateActiveRow() {
    const rows = menuEl.querySelectorAll('.mention-option');
    rows.forEach((row, idx) => {
      row.classList.toggle('active', idx === activeIndex);
    });
    const activeRow = rows[activeIndex];
    if (activeRow) {
      activeRow.scrollIntoView({ block: 'nearest' });
    }
  }

  function selectCandidate(index) {
    const c = activeItems[index];
    if (!c || !currentMatch) {
      close();
      return;
    }
    const val = textareaEl.value;
    const before = val.slice(0, currentMatch.start);
    const after = val.slice(currentMatch.end);
    const inserted = `@${c.insertValue} `;
    textareaEl.value = before + inserted + after;
    const nextPos = before.length + inserted.length;
    textareaEl.focus();
    textareaEl.setSelectionRange(nextPos, nextPos);
    autoResizeTextarea(textareaEl);
    close();
  }

  function buildCandidates(query) {
    const q = String(query || '').trim().toLowerCase();
    const list = [];
    const users = Array.isArray(state.users) ? state.users : [];
    const sorted = [...users].sort((a, b) => Number(Boolean(a.is_bot)) - Number(Boolean(b.is_bot)));

    for (const u of sorted) {
      if (!u || !u.id || u.id === 'USLACKBOT') continue;
      const display = String(u.display_name || u.name || u.id).trim();
      const handle = String(u.name || display).trim();
      if (q && !display.toLowerCase().includes(q) && !handle.toLowerCase().includes(q)) {
        continue;
      }
      let tag = '';
      if (state.selfIdentity?.userId && u.id === state.selfIdentity.userId) tag = '自己';
      else if (u.is_bot) tag = 'Bot';
      list.push({
        id: u.id,
        display,
        handle,
        insertValue: display,
        tag,
        isSpecial: false,
      });
    }

    const specials = [
      { id: 'SPECIAL_HERE', display: 'here', handle: 'here', insertValue: 'here', tag: '在线成员提醒', isSpecial: true },
      { id: 'SPECIAL_CHANNEL', display: 'channel', handle: 'channel', insertValue: 'channel', tag: '全频道提醒', isSpecial: true },
    ];
    for (const sp of specials) {
      if (!q || sp.display.includes(q)) {
        list.push(sp);
      }
    }
    return list.slice(0, 8);
  }

  function renderMenu() {
    if (!activeItems.length) {
      close();
      return;
    }
    menuEl.textContent = '';
    activeItems.forEach((item, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = idx === activeIndex ? 'mention-option active' : 'mention-option';
      btn.setAttribute('role', 'option');

      const av = document.createElement('span');
      av.className = 'mention-avatar';
      av.style.backgroundColor = item.isSpecial ? 'var(--accent)' : avatarColor(item.id || item.display);
      av.textContent = item.isSpecial ? '@' : avatarInitials(item.display);

      const info = document.createElement('span');
      info.className = 'mention-info';
      const disp = document.createElement('span');
      disp.className = 'mention-display';
      disp.textContent = item.display;
      info.appendChild(disp);
      if (item.handle && item.handle.toLowerCase() !== item.display.toLowerCase()) {
        const h = document.createElement('span');
        h.className = 'mention-handle';
        h.textContent = `@${item.handle}`;
        info.appendChild(h);
      }

      btn.append(av, info);
      if (item.tag) {
        const tag = document.createElement('span');
        tag.className = 'mention-tag';
        tag.textContent = item.tag;
        btn.appendChild(tag);
      }

      btn.addEventListener('mouseenter', () => {
        activeIndex = idx;
        updateActiveRow();
      });
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        selectCandidate(idx);
      });
      menuEl.appendChild(btn);
    });
    menuEl.classList.remove('hidden');
  }

  function updateFromCursor() {
    const pos = textareaEl.selectionStart ?? textareaEl.value.length;
    const before = textareaEl.value.slice(0, pos);
    const m = before.match(/(?:^|[\s(\[{\u3000-\u303f\uff00-\uffef，。！？：；、])@([^\s@]{0,30})$/);
    if (!m) {
      close();
      return;
    }
    const atOffset = before.lastIndexOf('@');
    currentMatch = { start: atOffset, end: pos, query: m[1] };
    activeItems = buildCandidates(m[1]);
    activeIndex = 0;
    renderMenu();
  }

  function handleKeyDown(e) {
    if (e.isComposing || e.keyCode === 229) return false;
    if (!activeItems.length || menuEl.classList.contains('hidden')) return false;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      activeIndex = (activeIndex + 1) % activeItems.length;
      updateActiveRow();
      return true;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      activeIndex = (activeIndex - 1 + activeItems.length) % activeItems.length;
      updateActiveRow();
      return true;
    }
    if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
      e.preventDefault();
      selectCandidate(activeIndex);
      return true;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
      return true;
    }
    return false;
  }

  textareaEl.addEventListener('input', updateFromCursor);
  textareaEl.addEventListener('click', updateFromCursor);
  textareaEl.addEventListener('keyup', (e) => {
    if (!['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(e.key)) {
      updateFromCursor();
    }
  });
  textareaEl.addEventListener('blur', () => {
    setTimeout(() => close(), 120);
  });

  return {
    isOpen: () => activeItems.length > 0 && !menuEl.classList.contains('hidden'),
    handleKeyDown,
    close,
  };
}

function bindEvents() {
  el('btn-drawer').addEventListener('click', () => setDrawerOpen(!state.drawerOpen));
  el('drawer-backdrop')?.addEventListener('click', () => setDrawerOpen(false));
  el('btn-channel-title').addEventListener('click', () => {
    if (window.innerWidth < 700) {
      setDrawerOpen(!state.drawerOpen);
    }
  });
  el('channel-search').addEventListener('input', (e) => {
    state.searchQuery = e.target.value || '';
    renderChannels();
  });

  el('btn-watch').addEventListener('click', async () => {
    if (!state.activeChannel) return;
    try {
      await callAppTool('app_toggle_watch_channel', {
        channelId: state.activeChannel.id,
        watched: !state.activeChannel.watched,
      });
    } catch (err) {
      showToast(err.message);
    }
  });

  el('btn-refresh').addEventListener('click', async () => {
    const btn = el('btn-refresh');
    btn.classList.add('spinning');
    try {
      if (state.activeChannel) {
        await callAppTool('app_select_view', {
          channelId: state.activeChannel.id,
          threadTs: state.activeView?.threadTs || null,
          refresh: true,
          paneId: PANE_ID,
        });
      } else {
        await callAppTool('app_get_bootstrap', { refresh: true, paneId: PANE_ID });
      }
      showToast('已刷新');
    } catch (err) {
      showToast(`刷新失败: ${err.message}`);
    } finally {
      btn.classList.remove('spinning');
    }
  });

  el('btn-attach').addEventListener('click', () => attachMessagesToPrompt(state.messages));
  el('btn-ask').addEventListener('click', () =>
    askAgentAbout(
      `请读取我在侧边栏打开的 Slack 会话（${state.activeChannel?.name || ''}），总结重点并告诉我需要处理什么。`,
      state.messages
    )
  );

  el('btn-sim-msg').addEventListener('click', async () => {
    await callAppTool('app_simulate_demo_message', {
      channelId: state.activeChannel?.id,
      triggerWakeup: false,
    });
    showToast('已模拟一条实时来信');
  });
  el('btn-sim-wake').addEventListener('click', async () => {
    await callAppTool('app_simulate_demo_message', {
      channelId: state.activeChannel?.id,
      triggerWakeup: true,
    });
    showToast('已注入 @我 唤醒测试消息');
  });

  const mainImeGuard = createImeGuard(el('composer-input'));
  const threadImeGuard = createImeGuard(el('thread-input'));
  const mainMentionCtrl = attachMentionAutocomplete(el('composer-input'), el('composer-mention-menu'));
  const threadMentionCtrl = attachMentionAutocomplete(el('thread-input'), el('thread-mention-menu'));

  el('btn-composer-quote-clear')?.addEventListener('click', () => {
    state.composerQuote = null;
    renderQuoteBars();
  });
  el('btn-thread-quote-clear')?.addEventListener('click', () => {
    state.threadQuote = null;
    renderQuoteBars();
  });

  el('btn-send').addEventListener('click', () => {
    mainMentionCtrl.close();
    sendCurrentMessage(null);
  });
  el('composer-input').addEventListener('input', (e) => autoResizeTextarea(e.target));
  el('composer-input').addEventListener('keydown', (e) => {
    if (mainImeGuard.isImeEvent(e)) return;
    if (mainMentionCtrl.handleKeyDown(e)) return;
    if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      sendCurrentMessage(null);
    }
  });

  el('btn-thread-send').addEventListener('click', () => {
    threadMentionCtrl.close();
    sendCurrentMessage(state.activeView?.threadTs || null);
  });
  el('thread-input').addEventListener('input', (e) => autoResizeTextarea(e.target));
  el('thread-input').addEventListener('keydown', (e) => {
    if (threadImeGuard.isImeEvent(e)) return;
    if (threadMentionCtrl.handleKeyDown(e)) return;
    if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      sendCurrentMessage(state.activeView?.threadTs || null);
    }
  });
  el('btn-thread-refresh').addEventListener('click', () => {
    if (state.activeView?.threadTs) {
      openThread(state.activeView.threadTs, { forceSync: true });
    }
  });
  el('btn-thread-close').addEventListener('click', () => {
    state.threadRequestId += 1;
    state.threadLoading = false;
    state.threadSyncNote = '';
    state.threadQuote = null;
    renderQuoteBars();
    if (state.activeChannel) {
      state.activeView = { channelId: state.activeChannel.id, threadTs: null };
      renderThreadPane();
      callAppTool('app_select_view', {
        channelId: state.activeChannel.id,
        threadTs: null,
        refresh: false,
        paneId: PANE_ID,
      }).catch((err) => showToast(err.message));
    } else {
      state.activeView = { ...state.activeView, threadTs: null };
      renderThreadPane();
    }
  });
  el('btn-thread-attach').addEventListener('click', () =>
    attachMessagesToPrompt(state.threadMessages, '已附带 Thread 讨论')
  );

  function stopOAuthPolling() {
    if (state.oauthPollTimer) {
      clearInterval(state.oauthPollTimer);
      state.oauthPollTimer = null;
    }
  }

  function startOAuthPolling() {
    stopOAuthPolling();
    state.oauthPollTimer = setInterval(async () => {
      try {
        const res = await callAppTool('app_get_oauth_status', {}, { applyPayload: false });
        if (!res) return;
        const status = res.oauthStatus?.status;
        if (status === 'succeeded') {
          stopOAuthPolling();
          state.showLoginWizard = false;
          mergePayload(res);
          if (res.latestChannelTs && res.latestChannelTs !== '0') {
            state.paneBaselineTs = res.latestChannelTs;
          }
          renderAll();
          if (state.settingsOpen) populateSettingsForm();
          showToast('Slack 浏览器登录成功');
        } else if (status === 'failed' || status === 'expired' || status === 'cancelled') {
          stopOAuthPolling();
          mergePayload(res);
          if (state.settingsOpen) renderAccountCard();
          if (res.oauthStatus?.error) showToast(res.oauthStatus.error);
        } else {
          mergePayload(res);
          if (state.settingsOpen) renderAccountCard();
        }
      } catch {
        // ignore transient poll error
      }
    }, 1500);
  }

  function openSettings({ focusLogin = false } = {}) {
    state.capsOpen = false;
    el('capabilities-pane').classList.add('hidden');
    state.settingsOpen = true;
    if (focusLogin) state.showLoginWizard = true;
    populateSettingsForm();
    el('settings-conn-details').open = false;
    el('wake-advanced-details').open = false;
    el('settings-compat-details').open = false;
    el('settings-pane').classList.remove('hidden');
    if (state.oauthStatus?.status === 'waiting' || state.oauthStatus?.status === 'exchanging') {
      startOAuthPolling();
    }
  }

  el('btn-settings').addEventListener('click', () => openSettings());
  el('btn-demo-login')?.addEventListener('click', () => openSettings({ focusLogin: true }));
  el('btn-settings-close').addEventListener('click', () => {
    state.settingsOpen = false;
    el('settings-pane').classList.add('hidden');
  });

  el('btn-open-login-flow')?.addEventListener('click', () => {
    state.showLoginWizard = true;
    renderAccountCard();
  });
  el('btn-close-login-box')?.addEventListener('click', () => {
    state.showLoginWizard = false;
    renderAccountCard();
  });
  el('btn-upgrade-realtime')?.addEventListener('click', () => {
    el('settings-conn-details').open = true;
    el('set-app-token')?.focus();
  });

  async function ensureManifestMeta() {
    if (!state.manifestCreateUrl || !state.manifestYaml) {
      const meta = await callAppTool('app_get_oauth_meta', {}, { applyPayload: false });
      if (meta) mergePayload(meta);
    }
  }

  el('btn-create-slack-app')?.addEventListener('click', async () => {
    try {
      await ensureManifestMeta();
      if (!state.manifestCreateUrl) {
        showToast('未获取到 Manifest 链接');
        return;
      }
      await openExternalUrl(state.manifestCreateUrl);
    } catch (err) {
      showToast(`打开失败: ${err.message}`);
    }
  });

  el('btn-copy-manifest')?.addEventListener('click', async () => {
    try {
      await ensureManifestMeta();
      const ok = await copyTextSafe(state.manifestYaml, '已复制纯用户 App Manifest');
      if (!ok) showToast('复制失败，请检查剪贴板权限');
    } catch (err) {
      showToast(`获取失败: ${err.message}`);
    }
  });

  el('btn-oauth-login')?.addEventListener('click', async () => {
    const clientId = el('set-oauth-client-id').value.trim();
    const clientSecret = el('set-oauth-client-secret').value.trim();
    try {
      const res = await callAppTool(
        'app_start_oauth',
        {
          ...(clientId ? { clientId } : {}),
          ...(clientSecret ? { clientSecret } : {}),
        },
        { applyPayload: false }
      );
      if (res) mergePayload(res);
      el('set-oauth-client-secret').value = '';
      if (state.settingsOpen) populateSettingsForm();
      const authUrl = res?.oauthStatus?.authorizeUrl;
      if (authUrl) {
        await openExternalUrl(authUrl);
      }
      startOAuthPolling();
    } catch (err) {
      showToast(err.message);
    }
  });

  el('btn-oauth-reopen')?.addEventListener('click', () => {
    if (state.oauthStatus?.authorizeUrl) {
      openExternalUrl(state.oauthStatus.authorizeUrl);
    }
  });

  el('btn-oauth-copy-url')?.addEventListener('click', () => {
    if (state.oauthStatus?.authorizeUrl) {
      copyTextSafe(state.oauthStatus.authorizeUrl, '已复制授权链接');
    }
  });

  el('btn-oauth-cancel')?.addEventListener('click', async () => {
    stopOAuthPolling();
    try {
      const res = await callAppTool('app_cancel_oauth', {}, { applyPayload: false });
      if (res) mergePayload(res);
      renderAccountCard();
      showToast('已取消登录');
    } catch (err) {
      showToast(err.message);
    }
  });

  el('btn-sign-out')?.addEventListener('click', async () => {
    stopOAuthPolling();
    try {
      state.showLoginWizard = true;
      await callAppTool('app_sign_out', { clearAppToken: false });
      populateSettingsForm();
      el('settings-sync-msg').textContent = '已退出当前 Slack 账号，已保留 App 凭据方便再次一键登录。';
      showToast('已退出登录');
    } catch (err) {
      showToast(`退出失败: ${err.message}`);
    }
  });

  el('set-wake-enabled').addEventListener('change', syncSettingsFormVisibility);
  el('set-wake-mode').addEventListener('change', syncSettingsFormVisibility);

  function openCapabilities() {
    state.settingsOpen = false;
    el('settings-pane').classList.add('hidden');
    state.capsOpen = true;
    renderCapabilitiesPane();
    el('capabilities-pane').classList.remove('hidden');
  }

  el('btn-caps').addEventListener('click', openCapabilities);
  el('btn-quick-caps').addEventListener('click', openCapabilities);
  el('btn-caps-close').addEventListener('click', () => {
    state.capsOpen = false;
    el('capabilities-pane').classList.add('hidden');
  });
  el('btn-caps-to-settings').addEventListener('click', openSettings);

  el('btn-quick-policy').addEventListener('click', openSettings);

  el('btn-quick-wakeup').addEventListener('click', async () => {
    const nextEnabled = !state.config?.wakeup?.enabled;
    try {
      await callAppTool('app_save_settings', { wakeup: { enabled: nextEnabled } });
      showToast(nextEnabled ? '已开启消息事件唤醒' : '已关闭消息事件唤醒');
    } catch (err) {
      showToast(`切换失败: ${err.message}`);
    }
  });

  el('btn-save-settings').addEventListener('click', async () => {
    const mode = el('set-wake-mode').value || 'active-pane';
    const rawCooldown = String(el('set-wake-cooldown').value ?? '').trim();
    const cooldownSec = rawCooldown === '' ? 0 : Math.max(0, Number(rawCooldown));
    const patch = {
      demoMode: el('set-demo-mode').checked,
      sendAs: el('set-send-as').value,
      pollIntervalSec: Number(el('set-poll-sec').value || 5),
      wakeup: {
        enabled: el('set-wake-enabled').checked,
        mode,
        targetConversationId: el('set-wake-conv').value.trim(),
        triggerOnSelfMention: el('set-wake-self-mention').checked,
        triggerOnDirectMessage: el('set-wake-dm').checked,
        triggerOnAllMessages: el('set-wake-all').checked,
        activeChannelOnly: mode === 'active-pane' ? true : el('set-wake-active-only').checked,
        watchedChannelsOnly: el('set-wake-watched').checked,
        triggerKeywords: el('set-wake-keywords').value,
        cooldownSec,
      },
    };
    const uTok = el('set-user-token').value.trim();
    const bTok = el('set-bot-token').value.trim();
    const aTok = el('set-app-token').value.trim();
    const cId = el('set-oauth-client-id').value.trim();
    const cSec = el('set-oauth-client-secret').value.trim();
    patch.oauthClientId = cId;
    if (uTok) patch.userToken = uTok;
    if (bTok) patch.botToken = bTok;
    if (aTok) patch.appToken = aTok;
    if (cSec) patch.oauthClientSecret = cSec;

    try {
      const res = await callAppTool('app_save_settings', patch);
      el('set-user-token').value = '';
      el('set-bot-token').value = '';
      el('set-app-token').value = '';
      el('set-oauth-client-secret').value = '';
      populateSettingsForm();
      el('settings-sync-msg').textContent = res?.syncError
        ? `配置已保存，但 Slack 同步报错：${res.syncError}`
        : '配置已安全保存并完成同步！';
      showToast('设置已保存');
    } catch (err) {
      el('settings-sync-msg').textContent = `保存失败: ${err.message}`;
    }
  });

  el('btn-clear-tokens').addEventListener('click', async () => {
    try {
      await callAppTool('app_save_settings', {
        clearUserToken: true,
        clearBotToken: true,
        clearAppToken: true,
        demoMode: true,
      });
      populateSettingsForm();
      el('settings-sync-msg').textContent = '已清除所有本地 Token 并切回 Demo 模式。';
      showToast('已清除 Token');
    } catch (err) {
      showToast(err.message);
    }
  });

  el('btn-clear-logs').addEventListener('click', async () => {
    try {
      await callAppTool('app_clear_wakeup_logs', {});
      state.wakeupLogs = [];
      renderWakeupLogs();
      showToast('已清空唤醒记录');
    } catch (err) {
      showToast(`清空失败: ${err.message}`);
    }
  });
}

async function init() {
  bindEvents();

  app.ontoolinput = () => {};
  app.ontoolresult = (result) => {
    if (result?.structuredContent) {
      mergePayload(result.structuredContent);
      renderAll();
    }
  };
  app.onhostcontextchanged = (ctx) => applyThemeContext(ctx);

  await app.connect();
  state.capabilities = app.getHostCapabilities();
  applyThemeContext(app.getHostContext());

  try {
    const boot = await callAppTool('app_get_bootstrap', { refresh: false, paneId: PANE_ID });
    state.paneBaselineTs =
      boot?.latestChannelTs && boot.latestChannelTs !== '0'
        ? boot.latestChannelTs
        : String((Date.now() / 1000).toFixed(6));
  } catch (err) {
    showToast(`初始化失败: ${err.message}`);
  }

  scheduleNextPoll();
}

init().catch((err) => {
  el('messages-list').textContent = `初始化异常: ${err?.message || err}`;
});
