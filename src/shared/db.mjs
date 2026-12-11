import { DatabaseSync } from 'node:sqlite';
import { getDbPath } from './paths.mjs';

let sharedDb = null;

export function openDatabase(dbPath = getDbPath()) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA synchronous = NORMAL;

    CREATE TABLE IF NOT EXISTS channels (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      topic TEXT DEFAULT '',
      is_member INTEGER DEFAULT 1,
      unread_count INTEGER DEFAULT 0,
      last_ts TEXT DEFAULT '0',
      watched INTEGER DEFAULT 0,
      team_id TEXT DEFAULT '',
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      display_name TEXT NOT NULL,
      avatar TEXT DEFAULT '',
      is_bot INTEGER DEFAULT 0,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      channel_id TEXT NOT NULL,
      ts TEXT NOT NULL,
      thread_ts TEXT,
      user_id TEXT,
      user_name TEXT,
      text TEXT NOT NULL,
      reply_count INTEGER DEFAULT 0,
      reactions_json TEXT DEFAULT '[]',
      source TEXT NOT NULL,
      raw_json TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (channel_id, ts)
    );

    CREATE INDEX IF NOT EXISTS idx_messages_channel_ts
      ON messages (channel_id, ts DESC);

    CREATE INDEX IF NOT EXISTS idx_messages_thread
      ON messages (channel_id, thread_ts, ts ASC);

    CREATE TABLE IF NOT EXISTS kv_state (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS wakeup_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_id TEXT NOT NULL,
      ts TEXT NOT NULL,
      matched_rule TEXT NOT NULL,
      command_mode TEXT NOT NULL,
      target_conversation_id TEXT DEFAULT '',
      status TEXT NOT NULL,
      detail TEXT DEFAULT '',
      created_at INTEGER NOT NULL,
      UNIQUE (channel_id, ts)
    );

    CREATE TABLE IF NOT EXISTS pane_sessions (
      pane_id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL,
      thread_ts TEXT,
      last_seen_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS pane_wakeup_log (
      pane_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      ts TEXT NOT NULL,
      matched_rule TEXT NOT NULL,
      status TEXT NOT NULL,
      detail TEXT DEFAULT '',
      created_at INTEGER NOT NULL,
      PRIMARY KEY (pane_id, channel_id, ts)
    );

    CREATE TABLE IF NOT EXISTS identity_channels (
      identity_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      muted INTEGER NOT NULL DEFAULT 0,
      watched INTEGER NOT NULL DEFAULT 0,
      unread_count INTEGER NOT NULL DEFAULT 0,
      cursor_ts TEXT NOT NULL DEFAULT '0',
      joined_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      PRIMARY KEY (identity_id, channel_id)
    );

    CREATE INDEX IF NOT EXISTS idx_identity_channels_channel
      ON identity_channels (channel_id);

    CREATE TABLE IF NOT EXISTS identity_leases (
      identity_id TEXT PRIMARY KEY,
      pane_id TEXT NOT NULL,
      active_channel_id TEXT,
      active_thread_ts TEXT,
      last_seen_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_identity_leases_pane
      ON identity_leases (pane_id);

    CREATE TABLE IF NOT EXISTS identity_inbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      identity_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      ts TEXT NOT NULL,
      thread_ts TEXT,
      sender_name TEXT DEFAULT '',
      matched_rule TEXT NOT NULL,
      prompt TEXT NOT NULL,
      status TEXT NOT NULL,
      delivery_mode TEXT DEFAULT '',
      target_conversation_id TEXT DEFAULT '',
      claimed_by_pane TEXT DEFAULT '',
      claimed_at INTEGER DEFAULT 0,
      detail TEXT DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE (identity_id, channel_id, ts)
    );

    CREATE INDEX IF NOT EXISTS idx_identity_inbox_status
      ON identity_inbox (identity_id, status, created_at ASC);
  `);

  const channelCols = db.prepare('PRAGMA table_info(channels)').all();
  if (!channelCols.some((c) => c.name === 'team_id')) {
    db.exec("ALTER TABLE channels ADD COLUMN team_id TEXT DEFAULT ''");
  }

  return wrapDb(db);
}

export function getDb() {
  if (!sharedDb) {
    sharedDb = openDatabase();
  }
  return sharedDb;
}

export function closeDb() {
  if (sharedDb) {
    sharedDb.close();
    sharedDb = null;
  }
}

function parseJsonSafe(str, fallback = null) {
  if (!str) return fallback;
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

function renderTextFromRawJson(rawJsonStr, fallbackText, userDisplayMap) {
  const raw = parseJsonSafe(rawJsonStr, null);
  if (!raw || typeof raw !== 'object') return fallbackText;
  let text = typeof raw.text === 'string' ? raw.text : '';
  if (!text && Array.isArray(raw.attachments) && raw.attachments.length > 0) {
    text = raw.attachments
      .map((a) => a.fallback || a.text || a.title || '')
      .filter(Boolean)
      .join('\n');
  }
  if (!text && Array.isArray(raw.files) && raw.files.length > 0) {
    text = raw.files.map((f) => `[File: ${f.name || f.title || 'attachment'}]`).join(' ');
  }
  if (!text) return fallbackText;
  if (userDisplayMap && userDisplayMap.size > 0) {
    text = text.replace(/<@([A-Z0-9_]+)>/g, (full, uid) => {
      const name = userDisplayMap.get(uid);
      return name ? `@${name}` : full;
    });
  }
  return text || fallbackText;
}

function wrapDb(db) {
  const getKvStmt = db.prepare('SELECT value_json, updated_at FROM kv_state WHERE key = ?');
  const setKvStmt = db.prepare(`
    INSERT INTO kv_state (key, value_json, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      value_json = excluded.value_json,
      updated_at = excluded.updated_at
  `);

  const upsertChannelStmt = db.prepare(`
    INSERT INTO channels (id, name, kind, topic, is_member, unread_count, last_ts, watched, team_id, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      kind = excluded.kind,
      topic = CASE WHEN excluded.topic != '' THEN excluded.topic ELSE channels.topic END,
      is_member = excluded.is_member,
      last_ts = CASE WHEN excluded.last_ts > channels.last_ts THEN excluded.last_ts ELSE channels.last_ts END,
      team_id = CASE WHEN excluded.team_id != '' THEN excluded.team_id ELSE channels.team_id END,
      updated_at = excluded.updated_at
  `);

  const upsertUserStmt = db.prepare(`
    INSERT INTO users (id, name, display_name, avatar, is_bot, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      display_name = excluded.display_name,
      avatar = CASE WHEN excluded.avatar != '' THEN excluded.avatar ELSE users.avatar END,
      is_bot = excluded.is_bot,
      updated_at = excluded.updated_at
  `);

  const upsertMessageStmt = db.prepare(`
    INSERT INTO messages (channel_id, ts, thread_ts, user_id, user_name, text, reply_count, reactions_json, source, raw_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(channel_id, ts) DO UPDATE SET
      thread_ts = COALESCE(excluded.thread_ts, messages.thread_ts),
      user_id = COALESCE(excluded.user_id, messages.user_id),
      user_name = CASE WHEN excluded.user_name IS NOT NULL AND excluded.user_name != '' THEN excluded.user_name ELSE messages.user_name END,
      text = CASE WHEN excluded.text != '' THEN excluded.text ELSE messages.text END,
      reply_count = MAX(messages.reply_count, excluded.reply_count),
      reactions_json = CASE WHEN excluded.reactions_json != '[]' THEN excluded.reactions_json ELSE messages.reactions_json END,
      source = CASE WHEN messages.source IN ('sent', 'agent_sent', 'ui_sent', 'bot_sent') THEN messages.source ELSE excluded.source END,
      raw_json = COALESCE(excluded.raw_json, messages.raw_json)
  `);

  const bumpChannelLastTsStmt = db.prepare(`
    UPDATE channels
    SET last_ts = CASE WHEN ? > last_ts THEN ? ELSE last_ts END,
        updated_at = ?
    WHERE id = ?
  `);

  const incrUnreadStmt = db.prepare(`
    UPDATE channels
    SET unread_count = unread_count + ?,
        updated_at = ?
    WHERE id = ?
  `);

  function getKv(key, fallback = null) {
    const row = getKvStmt.get(key);
    if (!row) return fallback;
    return parseJsonSafe(row.value_json, fallback);
  }

  function setKv(key, value) {
    const now = Date.now();
    setKvStmt.run(key, JSON.stringify(value), now);
    return now;
  }

  function getSyncSeq() {
    const val = getKv('last_sync_seq', { seq: 0 });
    return Number(val?.seq || 0);
  }

  function bumpSyncSeq() {
    const next = getSyncSeq() + 1;
    setKv('last_sync_seq', { seq: next });
    return next;
  }

  function getActiveView() {
    return getKv('active_view', { channelId: null, threadTs: null, updatedAt: 0 });
  }

  function setActiveView(channelId, threadTs = null) {
    const view = {
      channelId: channelId || null,
      threadTs: threadTs || null,
      updatedAt: Date.now(),
    };
    setKv('active_view', view);
    return view;
  }

  function upsertChannels(channels) {
    if (!Array.isArray(channels) || channels.length === 0) return;
    const now = Date.now();
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const ch of channels) {
        upsertChannelStmt.run(
          String(ch.id),
          String(ch.name || ch.id),
          String(ch.kind || 'public_channel'),
          String(ch.topic || ''),
          ch.is_member === false ? 0 : 1,
          Number(ch.unread_count || 0),
          String(ch.last_ts || '0'),
          ch.watched ? 1 : 0,
          String(ch.team_id || ''),
          now
        );
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    bumpSyncSeq();
  }

  function listChannels({ kind = 'all', query = '' } = {}) {
    const clauses = [];
    const params = [];
    if (kind && kind !== 'all') {
      clauses.push('kind = ?');
      params.push(kind);
    }
    if (query && query.trim()) {
      clauses.push('LOWER(name) LIKE ?');
      params.push(`%${query.trim().toLowerCase()}%`);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = db
      .prepare(
        `SELECT id, name, kind, topic, is_member, unread_count, last_ts, watched, team_id, updated_at
         FROM channels
         ${where}
         ORDER BY watched DESC, unread_count DESC, last_ts DESC, name ASC`
      )
      .all(...params);
    return rows.map((r) => ({
      ...r,
      is_member: Boolean(r.is_member),
      watched: Boolean(r.watched),
    }));
  }

  function getChannel(channelId) {
    if (!channelId) return null;
    const row = db
      .prepare(
        'SELECT id, name, kind, topic, is_member, unread_count, last_ts, watched, team_id, updated_at FROM channels WHERE id = ?'
      )
      .get(String(channelId));
    if (!row) return null;
    return {
      ...row,
      is_member: Boolean(row.is_member),
      watched: Boolean(row.watched),
    };
  }

  function findChannelByName(name) {
    if (!name) return null;
    const cleaned = String(name).replace(/^#/, '').trim().toLowerCase();
    const row = db
      .prepare(
        'SELECT id, name, kind, topic, is_member, unread_count, last_ts, watched, team_id, updated_at FROM channels WHERE LOWER(name) = ? LIMIT 1'
      )
      .get(cleaned);
    if (!row) return null;
    return {
      ...row,
      is_member: Boolean(row.is_member),
      watched: Boolean(row.watched),
    };
  }

  function setChannelWatched(channelId, watched) {
    db.prepare('UPDATE channels SET watched = ?, updated_at = ? WHERE id = ?').run(
      watched ? 1 : 0,
      Date.now(),
      String(channelId)
    );
    bumpSyncSeq();
    return getChannel(channelId);
  }

  function markChannelRead(channelId) {
    if (!channelId) return;
    db.prepare('UPDATE channels SET unread_count = 0, updated_at = ? WHERE id = ?').run(
      Date.now(),
      String(channelId)
    );
    bumpSyncSeq();
  }

  function upsertUsers(users) {
    if (!Array.isArray(users) || users.length === 0) return;
    const now = Date.now();
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const u of users) {
        upsertUserStmt.run(
          String(u.id),
          String(u.name || u.id),
          String(u.display_name || u.name || u.id),
          String(u.avatar || ''),
          u.is_bot ? 1 : 0,
          now
        );
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  function getUser(userId) {
    if (!userId) return null;
    return db
      .prepare('SELECT id, name, display_name, avatar, is_bot, updated_at FROM users WHERE id = ?')
      .get(String(userId));
  }

  function listUsers({ includeBots = false } = {}) {
    const sql = includeBots
      ? 'SELECT id, name, display_name, avatar, is_bot, updated_at FROM users ORDER BY is_bot ASC, LOWER(display_name) ASC, LOWER(name) ASC'
      : 'SELECT id, name, display_name, avatar, is_bot, updated_at FROM users WHERE is_bot = 0 ORDER BY LOWER(display_name) ASC, LOWER(name) ASC';
    return db
      .prepare(sql)
      .all()
      .map((r) => ({
        id: r.id,
        name: r.name,
        display_name: r.display_name,
        avatar: r.avatar || '',
        is_bot: Boolean(r.is_bot),
        updated_at: r.updated_at,
      }));
  }

  function hasMessage(channelId, ts) {
    const row = db
      .prepare('SELECT 1 FROM messages WHERE channel_id = ? AND ts = ? LIMIT 1')
      .get(String(channelId), String(ts));
    return Boolean(row);
  }

  function upsertMessages(messages, { incrementUnreadForInactive = false } = {}) {
    if (!Array.isArray(messages) || messages.length === 0) return { inserted: 0, messages: [] };
    const now = Date.now();
    const active = getActiveView();
    const insertedList = [];

    db.exec('BEGIN IMMEDIATE');
    try {
      for (const m of messages) {
        const channelId = String(m.channel_id);
        const ts = String(m.ts);
        const existed = hasMessage(channelId, ts);

        upsertMessageStmt.run(
          channelId,
          ts,
          m.thread_ts ? String(m.thread_ts) : null,
          m.user_id ? String(m.user_id) : null,
          m.user_name ? String(m.user_name) : null,
          String(m.text ?? ''),
          Number(m.reply_count || 0),
          JSON.stringify(Array.isArray(m.reactions) ? m.reactions : []),
          String(m.source || 'poll'),
          m.raw_json ? String(m.raw_json) : null,
          Number(m.created_at || now)
        );

        bumpChannelLastTsStmt.run(ts, ts, now, channelId);

        if (!existed) {
          insertedList.push({ ...m, channel_id: channelId, ts });
          if (incrementUnreadForInactive && active?.channelId !== channelId) {
            incrUnreadStmt.run(1, now, channelId);
          }
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    bumpSyncSeq();
    return { inserted: insertedList.length, messages: insertedList };
  }

  function mapMessageRow(r) {
    return {
      channel_id: r.channel_id,
      ts: r.ts,
      thread_ts: r.thread_ts,
      user_id: r.user_id,
      user_name: r.user_name || r.user_id || 'Unknown',
      text: r.text,
      reply_count: r.reply_count,
      reactions: parseJsonSafe(r.reactions_json, []),
      source: r.source,
      created_at: r.created_at,
    };
  }

  function listMessages(channelId, { limit = 50, sinceTs = null } = {}) {
    if (!channelId) return [];
    const lim = Math.max(1, Math.min(200, Number(limit) || 50));
    let rows;
    if (sinceTs) {
      rows = db
        .prepare(
          `SELECT channel_id, ts, thread_ts, user_id, user_name, text, reply_count, reactions_json, source, created_at
           FROM messages
           WHERE channel_id = ? AND (thread_ts IS NULL OR thread_ts = ts) AND ts > ?
           ORDER BY ts ASC
           LIMIT ?`
        )
        .all(String(channelId), String(sinceTs), lim);
    } else {
      rows = db
        .prepare(
          `SELECT channel_id, ts, thread_ts, user_id, user_name, text, reply_count, reactions_json, source, created_at
           FROM messages
           WHERE channel_id = ? AND (thread_ts IS NULL OR thread_ts = ts)
           ORDER BY ts DESC
           LIMIT ?`
        )
        .all(String(channelId), lim)
        .reverse();
    }
    return rows.map(mapMessageRow);
  }

  function listThreadMessages(channelId, threadTs, { limit = 100 } = {}) {
    if (!channelId || !threadTs) return [];
    const lim = Math.max(1, Math.min(200, Number(limit) || 100));
    const rows = db
      .prepare(
        `SELECT channel_id, ts, thread_ts, user_id, user_name, text, reply_count, reactions_json, source, created_at
         FROM messages
         WHERE channel_id = ? AND (ts = ? OR thread_ts = ?)
         ORDER BY ts ASC
         LIMIT ?`
      )
      .all(String(channelId), String(threadTs), String(threadTs), lim);
    return rows.map(mapMessageRow);
  }

  function searchMessages(query, { channelId = null, channelIds = null, limit = 30 } = {}) {
    const q = String(query || '').trim();
    if (!q) return [];
    if (Array.isArray(channelIds) && channelIds.length === 0) return [];
    const lim = Math.max(1, Math.min(100, Number(limit) || 30));
    const like = `%${q.toLowerCase()}%`;
    const clauses = ["(LOWER(m.text) LIKE ? OR LOWER(COALESCE(m.user_name, '')) LIKE ?)"];
    const params = [like, like];
    if (channelId) {
      clauses.push('m.channel_id = ?');
      params.push(String(channelId));
    }
    if (Array.isArray(channelIds) && channelIds.length > 0) {
      const cleanIds = channelIds.map((id) => String(id));
      clauses.push(`m.channel_id IN (${cleanIds.map(() => '?').join(', ')})`);
      params.push(...cleanIds);
    }
    params.push(lim);
    const rows = db
      .prepare(
        `SELECT m.channel_id, c.name AS channel_name, m.ts, m.thread_ts, m.user_id, m.user_name, m.text, m.reply_count, m.reactions_json, m.source, m.created_at
         FROM messages m
         LEFT JOIN channels c ON c.id = m.channel_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY m.ts DESC
         LIMIT ?`
      )
      .all(...params);
    return rows.map((r) => ({
      ...mapMessageRow(r),
      channel_name: r.channel_name || r.channel_id,
    }));
  }

  function getLastWakeupAtForChannel(channelId) {
    const row = db
      .prepare(
        `SELECT MAX(created_at) AS last_at FROM wakeup_log WHERE channel_id = ? AND status = 'sent'`
      )
      .get(String(channelId));
    return Number(row?.last_at || 0);
  }

  function tryInsertWakeupClaim({ channelId, ts, matchedRule, mode, targetConversationId }) {
    const res = db
      .prepare(
        `INSERT OR IGNORE INTO wakeup_log (channel_id, ts, matched_rule, command_mode, target_conversation_id, status, detail, created_at)
         VALUES (?, ?, ?, ?, ?, 'pending', '', ?)`
      )
      .run(
        String(channelId),
        String(ts),
        String(matchedRule),
        String(mode),
        String(targetConversationId || ''),
        Date.now()
      );
    return Number(res.changes || 0) > 0;
  }

  function updateWakeupStatus(channelId, ts, status, detail = '') {
    db.prepare(
      `UPDATE wakeup_log SET status = ?, detail = ? WHERE channel_id = ? AND ts = ?`
    ).run(String(status), String(detail).slice(0, 1000), String(channelId), String(ts));
    bumpSyncSeq();
  }

  function listWakeupLogs(limit = 15) {
    const lim = Math.max(1, Math.min(50, Number(limit) || 15));
    const sidecarLogs = db
      .prepare(
        `SELECT id, channel_id, ts, matched_rule, command_mode, target_conversation_id, status, detail, created_at
         FROM wakeup_log
         ORDER BY created_at DESC, id DESC
         LIMIT ?`
      )
      .all(lim);
    const paneLogs = db
      .prepare(
        `SELECT 0 AS id, channel_id, ts, matched_rule, 'active-pane' AS command_mode, pane_id AS target_conversation_id, status, detail, created_at
         FROM pane_wakeup_log
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(lim);
    return [...sidecarLogs, ...paneLogs]
      .sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0))
      .slice(0, lim);
  }

  function clearWakeupLogs() {
    db.exec('BEGIN IMMEDIATE');
    try {
      const r1 = db.prepare('DELETE FROM wakeup_log').run();
      const r2 = db.prepare('DELETE FROM pane_wakeup_log').run();
      db.exec('COMMIT');
      bumpSyncSeq();
      return {
        clearedWakeupLog: Number(r1.changes || 0),
        clearedPaneWakeupLog: Number(r2.changes || 0),
      };
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  function touchPaneSession(paneId, channelId, threadTs = null) {
    if (!paneId || !channelId) return;
    db.prepare(`
      INSERT INTO pane_sessions (pane_id, channel_id, thread_ts, last_seen_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(pane_id) DO UPDATE SET
        channel_id = excluded.channel_id,
        thread_ts = excluded.thread_ts,
        last_seen_at = excluded.last_seen_at
    `).run(String(paneId), String(channelId), threadTs ? String(threadTs) : null, Date.now());
  }

  function listActivePaneChannelIds(maxAgeMs = 30000) {
    const cutoff = Date.now() - Math.max(1000, Number(maxAgeMs) || 30000);
    return db
      .prepare('SELECT DISTINCT channel_id FROM pane_sessions WHERE last_seen_at >= ?')
      .all(cutoff)
      .map((r) => r.channel_id);
  }

  function getLatestChannelTs(channelId) {
    if (!channelId) return '0';
    const row = db
      .prepare("SELECT MAX(ts) AS max_ts FROM messages WHERE channel_id = ? AND source != 'sent'")
      .get(String(channelId));
    return String(row?.max_ts || '0');
  }

  function getMessage(channelId, ts) {
    if (!channelId || !ts) return null;
    const row = db
      .prepare(
        `SELECT channel_id, ts, thread_ts, user_id, user_name, text, reply_count, reactions_json, source, raw_json, created_at
         FROM messages
         WHERE channel_id = ? AND ts = ?
         LIMIT 1`
      )
      .get(String(channelId), String(ts));
    if (!row) return null;
    return {
      ...mapMessageRow(row),
      raw_json: row.raw_json || '',
    };
  }

  function deleteMessage(channelId, ts) {
    if (!channelId || !ts) {
      return { deleted: false, wasThreadReply: false, parentTs: null };
    }
    const cleanCh = String(channelId);
    const cleanTs = String(ts);
    let row;
    let deleted = false;
    let wasThreadReply = false;
    let parentTs = null;

    db.exec('BEGIN IMMEDIATE');
    try {
      row = db
        .prepare('SELECT ts, thread_ts FROM messages WHERE channel_id = ? AND ts = ? LIMIT 1')
        .get(cleanCh, cleanTs);
      if (!row) {
        db.exec('COMMIT');
        return { deleted: false, wasThreadReply: false, parentTs: null };
      }
      const res = db
        .prepare('DELETE FROM messages WHERE channel_id = ? AND ts = ?')
        .run(cleanCh, cleanTs);
      deleted = Number(res.changes || 0) > 0;
      wasThreadReply = Boolean(row.thread_ts && String(row.thread_ts) !== String(row.ts));
      if (deleted && wasThreadReply) {
        parentTs = String(row.thread_ts);
        db.prepare(
          'UPDATE messages SET reply_count = MAX(0, reply_count - 1) WHERE channel_id = ? AND ts = ?'
        ).run(cleanCh, parentTs);
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    if (deleted) {
      bumpSyncSeq();
    }
    return { deleted, wasThreadReply, parentTs };
  }

  function hasPaneWakeup(paneId, channelId, ts) {
    if (!paneId || !channelId || !ts) return false;
    const row = db
      .prepare('SELECT 1 FROM pane_wakeup_log WHERE pane_id = ? AND channel_id = ? AND ts = ? LIMIT 1')
      .get(String(paneId), String(channelId), String(ts));
    return Boolean(row);
  }

  function bumpParentReplyCount(channelId, parentTs) {
    if (!channelId || !parentTs) return;
    const res = db
      .prepare('UPDATE messages SET reply_count = reply_count + 1 WHERE channel_id = ? AND ts = ?')
      .run(String(channelId), String(parentTs));
    if (Number(res.changes || 0) > 0) {
      bumpSyncSeq();
    }
  }

  function getThreadLatestTs(channelId, threadTs) {
    if (!channelId || !threadTs) return '0';
    const row = db
      .prepare('SELECT MAX(ts) AS max_ts FROM messages WHERE channel_id = ? AND (ts = ? OR thread_ts = ?)')
      .get(String(channelId), String(threadTs), String(threadTs));
    return String(row?.max_ts || '0');
  }

  function listMessagesAfter(channelId, sinceTs, { limit = 30 } = {}) {
    if (!channelId) return [];
    const lim = Math.max(1, Math.min(100, Number(limit) || 30));
    const since = String(sinceTs || '0');
    const rows = db
      .prepare(
        `SELECT channel_id, ts, thread_ts, user_id, user_name, text, reply_count, reactions_json, source, raw_json, created_at
         FROM messages
         WHERE channel_id = ? AND ts > ?
         ORDER BY ts ASC
         LIMIT ?`
      )
      .all(String(channelId), since, lim);
    return rows.map((r) => ({
      ...mapMessageRow(r),
      raw_json: r.raw_json || '',
    }));
  }

  function getLastPaneWakeupAt(paneId, channelId) {
    const row = db
      .prepare(
        `SELECT MAX(created_at) AS last_at FROM pane_wakeup_log WHERE pane_id = ? AND channel_id = ? AND status = 'sent'`
      )
      .get(String(paneId), String(channelId));
    return Number(row?.last_at || 0);
  }

  function tryClaimPaneWakeup({ paneId, channelId, ts, matchedRule }) {
    const res = db
      .prepare(
        `INSERT OR IGNORE INTO pane_wakeup_log (pane_id, channel_id, ts, matched_rule, status, detail, created_at)
         VALUES (?, ?, ?, ?, 'pending', '', ?)`
      )
      .run(String(paneId), String(channelId), String(ts), String(matchedRule), Date.now());
    return Number(res.changes || 0) > 0;
  }

  function updatePaneWakeupStatus(paneId, channelId, ts, status, detail = '') {
    db.prepare(
      `UPDATE pane_wakeup_log SET status = ?, detail = ? WHERE pane_id = ? AND channel_id = ? AND ts = ?`
    ).run(String(status), String(detail).slice(0, 1000), String(paneId), String(channelId), String(ts));
    bumpSyncSeq();
  }

  function getUserDisplayMap() {
    const map = new Map();
    const rows = db.prepare('SELECT id, name, display_name FROM users').all();
    for (const r of rows) {
      map.set(r.id, r.display_name || r.name || r.id);
    }
    return map;
  }

  function propagateUserUpdates(changedUsers) {
    if (!Array.isArray(changedUsers) || changedUsers.length === 0) {
      return { updatedMessages: 0, updatedChannels: 0 };
    }
    const userDisplayMap = getUserDisplayMap();
    for (const cu of changedUsers) {
      if (cu?.id) {
        userDisplayMap.set(cu.id, cu.newDisplayName || cu.newName || cu.id);
      }
    }

    let updatedMessages = 0;
    let updatedChannels = 0;
    const now = Date.now();
    const updateMsgAuthorStmt = db.prepare(
      'UPDATE messages SET user_name = ? WHERE user_id = ? AND COALESCE(user_name, \'\') != ?'
    );
    const updateMsgTextStmt = db.prepare(
      'UPDATE messages SET text = ? WHERE channel_id = ? AND ts = ?'
    );
    const updateDmChannelStmt = db.prepare(
      "UPDATE channels SET name = ?, updated_at = ? WHERE kind = 'im' AND name IN (?, ?)"
    );
    const findMentionsStmt = db.prepare(
      'SELECT channel_id, ts, text, raw_json FROM messages WHERE raw_json LIKE ?'
    );

    db.exec('BEGIN IMMEDIATE');
    try {
      for (const cu of changedUsers) {
        if (!cu?.id) continue;
        const nextLabel = cu.newDisplayName || cu.newName || cu.id;

        const r1 = updateMsgAuthorStmt.run(nextLabel, cu.id, nextLabel);
        updatedMessages += Number(r1.changes || 0);

        const oldDmA = `DM: ${cu.oldDisplayName || cu.oldName || cu.id}`;
        const oldDmB = `DM: ${cu.oldName || cu.oldDisplayName || cu.id}`;
        const nextDm = `DM: ${nextLabel}`;
        if (nextDm !== oldDmA || nextDm !== oldDmB) {
          const r2 = updateDmChannelStmt.run(nextDm, now, oldDmA, oldDmB);
          updatedChannels += Number(r2.changes || 0);
        }

        const rows = findMentionsStmt.all(`%<@${cu.id}>%`);
        for (const row of rows) {
          const rendered = renderTextFromRawJson(row.raw_json, row.text, userDisplayMap);
          if (rendered && rendered !== row.text) {
            const r3 = updateMsgTextStmt.run(rendered, row.channel_id, row.ts);
            updatedMessages += Number(r3.changes || 0);
          }
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    if (updatedMessages > 0 || updatedChannels > 0) {
      bumpSyncSeq();
    }
    return { updatedMessages, updatedChannels };
  }

  function reconcileAllCachedUserNames() {
    const userDisplayMap = getUserDisplayMap();
    if (userDisplayMap.size === 0) return { updatedMessages: 0 };

    let updatedMessages = 0;
    const updateAuthorStmt = db.prepare(
      "UPDATE messages SET user_name = ? WHERE user_id = ? AND COALESCE(user_name, '') != ?"
    );
    const updateTextStmt = db.prepare(
      'UPDATE messages SET text = ? WHERE channel_id = ? AND ts = ?'
    );
    const mentionRows = db
      .prepare("SELECT channel_id, ts, text, raw_json FROM messages WHERE raw_json LIKE '%<@%'")
      .all();

    db.exec('BEGIN IMMEDIATE');
    try {
      for (const [uid, label] of userDisplayMap.entries()) {
        const res = updateAuthorStmt.run(label, uid, label);
        updatedMessages += Number(res.changes || 0);
      }
      for (const row of mentionRows) {
        const rendered = renderTextFromRawJson(row.raw_json, row.text, userDisplayMap);
        if (rendered && rendered !== row.text) {
          const res = updateTextStmt.run(rendered, row.channel_id, row.ts);
          updatedMessages += Number(res.changes || 0);
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    if (updatedMessages > 0) {
      bumpSyncSeq();
    }
    return { updatedMessages };
  }

  function tryAcquireLock(lockKey, ownerId, ttlMs = 15000) {
    const key = String(lockKey || '');
    const owner = String(ownerId || '');
    if (!key || !owner) return false;
    const now = Date.now();
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = getKvStmt.get(key);
      const current = row ? parseJsonSafe(row.value_json, null) : null;
      if (!current || Number(current.expiresAt || 0) <= now || current.ownerId === owner) {
        setKvStmt.run(
          key,
          JSON.stringify({
            ownerId: owner,
            expiresAt: now + Math.max(1000, Number(ttlMs) || 15000),
          }),
          now
        );
        db.exec('COMMIT');
        return true;
      }
      db.exec('ROLLBACK');
      return false;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  function releaseLock(lockKey, ownerId) {
    const key = String(lockKey || '');
    const owner = String(ownerId || '');
    if (!key || !owner) return false;
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = getKvStmt.get(key);
      const current = row ? parseJsonSafe(row.value_json, null) : null;
      if (current && current.ownerId === owner) {
        db.prepare('DELETE FROM kv_state WHERE key = ?').run(key);
        db.exec('COMMIT');
        return true;
      }
      db.exec('COMMIT');
      return false;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  function getLatestAnyChannelTs(channelId) {
    if (!channelId) return '0';
    const row = db
      .prepare('SELECT MAX(ts) AS max_ts FROM messages WHERE channel_id = ?')
      .get(String(channelId));
    return String(row?.max_ts || '0');
  }

  function mapIdentityChannelRow(r) {
    if (!r) return null;
    return {
      id: r.id,
      name: r.name,
      kind: r.kind,
      topic: r.topic || '',
      is_member: Boolean(r.is_member),
      team_id: r.team_id || '',
      last_ts: r.last_ts || '0',
      updated_at: r.updated_at,
      muted: Boolean(r.muted),
      watched: Boolean(r.watched),
      unread_count: Number(r.unread_count || 0),
      cursor_ts: r.cursor_ts || '0',
      joined_at: r.joined_at,
      last_seen_at: r.last_seen_at,
    };
  }

  function reconcileIdentityChannels(
    identityId,
    joinedChannelIds,
    { defaultMuted = false, baselineTsByChannel = new Map(), nowMs = Date.now(), removeDeparted = true } = {}
  ) {
    if (!identityId) return { newlyJoined: [], removed: [], total: 0 };
    const cleanId = String(identityId);
    const joinedList = Array.from(new Set((joinedChannelIds || []).map((c) => String(c)).filter(Boolean)));
    const joinedSet = new Set(joinedList);
    const newlyJoined = [];
    const removed = [];

    db.exec('BEGIN IMMEDIATE');
    try {
      const existingRows = db
        .prepare('SELECT channel_id FROM identity_channels WHERE identity_id = ?')
        .all(cleanId);
      const existingSet = new Set(existingRows.map((r) => r.channel_id));

      const touchStmt = db.prepare(
        'UPDATE identity_channels SET last_seen_at = ? WHERE identity_id = ? AND channel_id = ?'
      );
      const insertStmt = db.prepare(`
        INSERT INTO identity_channels (identity_id, channel_id, muted, watched, unread_count, cursor_ts, joined_at, last_seen_at)
        VALUES (?, ?, ?, 0, 0, ?, ?, ?)
      `);
      const deleteStmt = db.prepare(
        'DELETE FROM identity_channels WHERE identity_id = ? AND channel_id = ?'
      );

      for (const cid of joinedList) {
        if (existingSet.has(cid)) {
          touchStmt.run(nowMs, cleanId, cid);
        } else {
          const baseline =
            baselineTsByChannel instanceof Map
              ? baselineTsByChannel.get(cid)
              : baselineTsByChannel?.[cid];
          insertStmt.run(
            cleanId,
            cid,
            defaultMuted ? 1 : 0,
            String(baseline || '0'),
            nowMs,
            nowMs
          );
          newlyJoined.push(cid);
        }
      }

      if (removeDeparted) {
        for (const cid of existingSet) {
          if (!joinedSet.has(cid)) {
            deleteStmt.run(cleanId, cid);
            removed.push(cid);
          }
        }
      }

      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    if (newlyJoined.length > 0 || removed.length > 0) {
      bumpSyncSeq();
    }
    return { newlyJoined, removed, total: joinedList.length };
  }

  function ensureIdentityChannel(
    identityId,
    channelId,
    { defaultMuted = false, cursorTs = '0', nowMs = Date.now() } = {}
  ) {
    if (!identityId || !channelId) return;
    db.prepare(`
      INSERT INTO identity_channels (identity_id, channel_id, muted, watched, unread_count, cursor_ts, joined_at, last_seen_at)
      VALUES (?, ?, ?, 0, 0, ?, ?, ?)
      ON CONFLICT(identity_id, channel_id) DO UPDATE SET
        last_seen_at = excluded.last_seen_at
    `).run(String(identityId), String(channelId), defaultMuted ? 1 : 0, String(cursorTs || '0'), nowMs, nowMs);
  }

  function listIdentityChannels(identityId, { kind = 'all', query = '', unmutedOnly = false } = {}) {
    if (!identityId) return [];
    const clauses = ['ic.identity_id = ?'];
    const params = [String(identityId)];
    if (kind && kind !== 'all') {
      clauses.push('c.kind = ?');
      params.push(kind);
    }
    if (query && query.trim()) {
      clauses.push('LOWER(c.name) LIKE ?');
      params.push(`%${query.trim().toLowerCase()}%`);
    }
    if (unmutedOnly) {
      clauses.push('ic.muted = 0');
    }
    const rows = db
      .prepare(
        `SELECT c.id, c.name, c.kind, c.topic, c.is_member, c.last_ts, c.team_id, c.updated_at,
                ic.muted, ic.watched, ic.unread_count, ic.cursor_ts, ic.joined_at, ic.last_seen_at
         FROM identity_channels ic
         INNER JOIN channels c ON c.id = ic.channel_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY ic.muted ASC, ic.watched DESC, ic.unread_count DESC, c.last_ts DESC, c.name ASC`
      )
      .all(...params);
    return rows.map(mapIdentityChannelRow);
  }

  function getIdentityChannel(identityId, channelId) {
    if (!identityId || !channelId) return null;
    const row = db
      .prepare(
        `SELECT c.id, c.name, c.kind, c.topic, c.is_member, c.last_ts, c.team_id, c.updated_at,
                ic.muted, ic.watched, ic.unread_count, ic.cursor_ts, ic.joined_at, ic.last_seen_at
         FROM identity_channels ic
         INNER JOIN channels c ON c.id = ic.channel_id
         WHERE ic.identity_id = ? AND ic.channel_id = ?
         LIMIT 1`
      )
      .get(String(identityId), String(channelId));
    return mapIdentityChannelRow(row);
  }

  function findIdentityChannelByName(identityId, name) {
    if (!identityId || !name) return null;
    const cleaned = String(name).replace(/^#/, '').trim().toLowerCase();
    const row = db
      .prepare(
        `SELECT c.id, c.name, c.kind, c.topic, c.is_member, c.last_ts, c.team_id, c.updated_at,
                ic.muted, ic.watched, ic.unread_count, ic.cursor_ts, ic.joined_at, ic.last_seen_at
         FROM identity_channels ic
         INNER JOIN channels c ON c.id = ic.channel_id
         WHERE ic.identity_id = ? AND LOWER(c.name) = ?
         LIMIT 1`
      )
      .get(String(identityId), cleaned);
    return mapIdentityChannelRow(row);
  }

  function setIdentityChannelMuted(identityId, channelId, muted) {
    if (!identityId || !channelId) return null;
    db.prepare(
      'UPDATE identity_channels SET muted = ?, last_seen_at = ? WHERE identity_id = ? AND channel_id = ?'
    ).run(muted ? 1 : 0, Date.now(), String(identityId), String(channelId));
    bumpSyncSeq();
    return getIdentityChannel(identityId, channelId);
  }

  function setIdentityChannelWatched(identityId, channelId, watched) {
    if (!identityId || !channelId) return null;
    db.prepare(
      'UPDATE identity_channels SET watched = ?, last_seen_at = ? WHERE identity_id = ? AND channel_id = ?'
    ).run(watched ? 1 : 0, Date.now(), String(identityId), String(channelId));
    bumpSyncSeq();
    return getIdentityChannel(identityId, channelId);
  }

  function markIdentityChannelRead(identityId, channelId) {
    if (!identityId || !channelId) return;
    const res = db
      .prepare(
        'UPDATE identity_channels SET unread_count = 0 WHERE identity_id = ? AND channel_id = ? AND unread_count > 0'
      )
      .run(String(identityId), String(channelId));
    if (Number(res.changes || 0) > 0) {
      bumpSyncSeq();
    }
  }

  function incrementIdentityChannelUnread(identityId, channelId, delta = 1) {
    if (!identityId || !channelId) return;
    const res = db
      .prepare(
        'UPDATE identity_channels SET unread_count = unread_count + ? WHERE identity_id = ? AND channel_id = ?'
      )
      .run(Math.max(1, Number(delta) || 1), String(identityId), String(channelId));
    if (Number(res.changes || 0) > 0) {
      bumpSyncSeq();
    }
  }

  function updateIdentityChannelCursor(identityId, channelId, cursorTs) {
    if (!identityId || !channelId || !cursorTs) return;
    db.prepare(
      'UPDATE identity_channels SET cursor_ts = ? WHERE identity_id = ? AND channel_id = ? AND ? > cursor_ts'
    ).run(String(cursorTs), String(identityId), String(channelId), String(cursorTs));
  }

  function listAllIdentityChannelMemberships() {
    const rows = db
      .prepare(
        `SELECT ic.identity_id, ic.channel_id, ic.muted, ic.watched, ic.unread_count, ic.cursor_ts, ic.joined_at, ic.last_seen_at,
                c.name AS channel_name, c.kind AS channel_kind, c.team_id, c.last_ts AS channel_last_ts
         FROM identity_channels ic
         INNER JOIN channels c ON c.id = ic.channel_id`
      )
      .all();
    return rows.map((r) => ({
      ...r,
      muted: Boolean(r.muted),
      watched: Boolean(r.watched),
      unread_count: Number(r.unread_count || 0),
    }));
  }

  function getLastIdentityView(identityId) {
    if (!identityId) return { channelId: null, threadTs: null, updatedAt: 0 };
    return getKv(`identity_view:${identityId}`, { channelId: null, threadTs: null, updatedAt: 0 });
  }

  function setLastIdentityView(identityId, channelId, threadTs = null) {
    if (!identityId) return { channelId: null, threadTs: null, updatedAt: 0 };
    const view = {
      channelId: channelId || null,
      threadTs: threadTs || null,
      updatedAt: Date.now(),
    };
    setKv(`identity_view:${identityId}`, view);
    return view;
  }

  function getIdentityLease(identityId, { ttlMs = 15000, nowMs = Date.now() } = {}) {
    if (!identityId) return null;
    const row = db
      .prepare(
        'SELECT identity_id, pane_id, active_channel_id, active_thread_ts, last_seen_at FROM identity_leases WHERE identity_id = ?'
      )
      .get(String(identityId));
    if (!row) return null;
    return {
      ...row,
      active: nowMs - Number(row.last_seen_at || 0) <= ttlMs,
    };
  }

  function listIdentityLeases({ ttlMs = 15000, nowMs = Date.now() } = {}) {
    return db
      .prepare(
        'SELECT identity_id, pane_id, active_channel_id, active_thread_ts, last_seen_at FROM identity_leases'
      )
      .all()
      .map((row) => ({
        ...row,
        active: nowMs - Number(row.last_seen_at || 0) <= ttlMs,
      }));
  }

  function findIdentityLeaseByPane(paneId, { ttlMs = 15000, nowMs = Date.now() } = {}) {
    if (!paneId) return null;
    const row = db
      .prepare(
        'SELECT identity_id, pane_id, active_channel_id, active_thread_ts, last_seen_at FROM identity_leases WHERE pane_id = ? ORDER BY last_seen_at DESC LIMIT 1'
      )
      .get(String(paneId));
    if (!row) return null;
    const active = nowMs - Number(row.last_seen_at || 0) <= ttlMs;
    if (!active) return null;
    return { ...row, active: true };
  }

  function claimIdentityLease(
    identityId,
    paneId,
    { force = false, activeChannelId = undefined, activeThreadTs = undefined, ttlMs = 15000, nowMs = Date.now() } = {}
  ) {
    if (!identityId || !paneId) return { ok: false, reason: 'invalid_args', holder: null };
    const cleanId = String(identityId);
    const cleanPane = String(paneId);
    let result;

    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = db
        .prepare(
          'SELECT identity_id, pane_id, active_channel_id, active_thread_ts, last_seen_at FROM identity_leases WHERE identity_id = ?'
        )
        .get(cleanId);
      const isLiveOther =
        Boolean(existing && existing.pane_id !== cleanPane && nowMs - Number(existing.last_seen_at || 0) <= ttlMs);

      if (isLiveOther && !force) {
        db.exec('COMMIT');
        return {
          ok: false,
          reason: 'leased_by_other',
          holder: { ...existing, active: true },
        };
      }

      db.prepare('DELETE FROM identity_leases WHERE pane_id = ? AND identity_id != ?').run(
        cleanPane,
        cleanId
      );

      const nextChannelId =
        activeChannelId !== undefined ? activeChannelId || null : existing?.active_channel_id || null;
      const nextThreadTs =
        activeThreadTs !== undefined ? activeThreadTs || null : existing?.active_thread_ts || null;

      db.prepare(`
        INSERT INTO identity_leases (identity_id, pane_id, active_channel_id, active_thread_ts, last_seen_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(identity_id) DO UPDATE SET
          pane_id = excluded.pane_id,
          active_channel_id = excluded.active_channel_id,
          active_thread_ts = excluded.active_thread_ts,
          last_seen_at = excluded.last_seen_at
      `).run(cleanId, cleanPane, nextChannelId, nextThreadTs, nowMs);

      const lease = db
        .prepare(
          'SELECT identity_id, pane_id, active_channel_id, active_thread_ts, last_seen_at FROM identity_leases WHERE identity_id = ?'
        )
        .get(cleanId);
      db.exec('COMMIT');
      result = {
        ok: true,
        takenOver: isLiveOther && force,
        lease: { ...lease, active: true },
      };
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    bumpSyncSeq();
    return result;
  }

  function touchIdentityLease(
    identityId,
    paneId,
    { activeChannelId = undefined, activeThreadTs = undefined, ttlMs = 15000, nowMs = Date.now() } = {}
  ) {
    if (!identityId || !paneId) return { ok: false, reason: 'invalid_args', holder: null };
    const cleanId = String(identityId);
    const cleanPane = String(paneId);

    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = db
        .prepare(
          'SELECT identity_id, pane_id, active_channel_id, active_thread_ts, last_seen_at FROM identity_leases WHERE identity_id = ?'
        )
        .get(cleanId);

      if (!existing) {
        db.exec('COMMIT');
        return { ok: false, reason: 'lease_lost', holder: null };
      }
      if (existing.pane_id !== cleanPane) {
        db.exec('COMMIT');
        return {
          ok: false,
          reason: 'lease_lost',
          holder: {
            ...existing,
            active: nowMs - Number(existing.last_seen_at || 0) <= ttlMs,
          },
        };
      }

      const nextChannelId =
        activeChannelId !== undefined ? activeChannelId || null : existing.active_channel_id || null;
      const nextThreadTs =
        activeThreadTs !== undefined ? activeThreadTs || null : existing.active_thread_ts || null;

      db.prepare(
        'UPDATE identity_leases SET active_channel_id = ?, active_thread_ts = ?, last_seen_at = ? WHERE identity_id = ? AND pane_id = ?'
      ).run(nextChannelId, nextThreadTs, nowMs, cleanId, cleanPane);

      const lease = db
        .prepare(
          'SELECT identity_id, pane_id, active_channel_id, active_thread_ts, last_seen_at FROM identity_leases WHERE identity_id = ?'
        )
        .get(cleanId);
      db.exec('COMMIT');
      return { ok: true, lease: { ...lease, active: true } };
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  function releaseIdentityLease(identityId, paneId = null) {
    if (!identityId) return false;
    const res = paneId
      ? db
          .prepare('DELETE FROM identity_leases WHERE identity_id = ? AND pane_id = ?')
          .run(String(identityId), String(paneId))
      : db.prepare('DELETE FROM identity_leases WHERE identity_id = ?').run(String(identityId));
    const removed = Number(res.changes || 0) > 0;
    if (removed) bumpSyncSeq();
    return removed;
  }

  function enqueueIdentityInbox({
    identityId,
    channelId,
    ts,
    threadTs = null,
    senderName = '',
    matchedRule,
    prompt,
    status = 'pending',
    detail = '',
    nowMs = Date.now(),
  }) {
    const res = db
      .prepare(`
        INSERT OR IGNORE INTO identity_inbox (
          identity_id, channel_id, ts, thread_ts, sender_name, matched_rule, prompt,
          status, delivery_mode, target_conversation_id, claimed_by_pane, claimed_at, detail, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', '', '', 0, ?, ?, ?)
      `)
      .run(
        String(identityId),
        String(channelId),
        String(ts),
        threadTs ? String(threadTs) : null,
        String(senderName || ''),
        String(matchedRule),
        String(prompt),
        String(status),
        String(detail || '').slice(0, 1000),
        nowMs,
        nowMs
      );
    const inserted = Number(res.changes || 0) > 0;
    if (inserted) {
      bumpSyncSeq();
    }
    return {
      inserted,
      id: inserted ? Number(res.lastInsertRowid) : 0,
    };
  }

  function listIdentityInbox(identityId, { statuses = null, limit = 25 } = {}) {
    if (!identityId) return [];
    const lim = Math.max(1, Math.min(100, Number(limit) || 25));
    const clauses = ['identity_id = ?'];
    const params = [String(identityId)];
    if (Array.isArray(statuses) && statuses.length > 0) {
      clauses.push(`status IN (${statuses.map(() => '?').join(', ')})`);
      params.push(...statuses.map((s) => String(s)));
    }
    params.push(lim);
    return db
      .prepare(
        `SELECT id, identity_id, channel_id, ts, thread_ts, sender_name, matched_rule, prompt,
                status, delivery_mode, target_conversation_id, claimed_by_pane, claimed_at, detail, created_at, updated_at
         FROM identity_inbox
         WHERE ${clauses.join(' AND ')}
         ORDER BY created_at DESC, id DESC
         LIMIT ?`
      )
      .all(...params);
  }

  function listPendingInboxItems(
    identityId = null,
    { statuses = ['pending', 'pending_pane'], limit = 30 } = {}
  ) {
    if (!Array.isArray(statuses) || statuses.length === 0) return [];
    const lim = Math.max(1, Math.min(100, Number(limit) || 30));
    const clauses = [`status IN (${statuses.map(() => '?').join(', ')})`];
    const params = [...statuses.map((s) => String(s))];
    if (identityId) {
      clauses.push('identity_id = ?');
      params.push(String(identityId));
    }
    params.push(lim);
    return db
      .prepare(
        `SELECT id, identity_id, channel_id, ts, thread_ts, sender_name, matched_rule, prompt,
                status, delivery_mode, target_conversation_id, claimed_by_pane, claimed_at, detail, created_at, updated_at
         FROM identity_inbox
         WHERE ${clauses.join(' AND ')}
         ORDER BY created_at ASC, id ASC
         LIMIT ?`
      )
      .all(...params);
  }

  function reclaimStaleInboxClaims(staleMs = 45000, nowMs = Date.now()) {
    const cutoff = nowMs - Math.max(5000, Number(staleMs) || 45000);
    const res = db
      .prepare(`
        UPDATE identity_inbox
        SET status = CASE WHEN delivery_mode = 'pane' THEN 'pending_pane' ELSE 'pending' END,
            claimed_by_pane = '',
            claimed_at = 0,
            updated_at = ?
        WHERE status = 'claimed' AND claimed_at > 0 AND claimed_at <= ?
      `)
      .run(nowMs, cutoff);
    const count = Number(res.changes || 0);
    if (count > 0) bumpSyncSeq();
    return count;
  }

  function tryClaimInboxItem(
    id,
    {
      deliveryMode,
      paneId = '',
      targetConversationId = '',
      allowedStatuses = ['pending', 'pending_pane'],
      nowMs = Date.now(),
    } = {}
  ) {
    if (!id || !Array.isArray(allowedStatuses) || allowedStatuses.length === 0) return false;
    const res = db
      .prepare(`
        UPDATE identity_inbox
        SET status = 'claimed',
            delivery_mode = ?,
            claimed_by_pane = ?,
            claimed_at = ?,
            target_conversation_id = ?,
            updated_at = ?
        WHERE id = ? AND status IN (${allowedStatuses.map(() => '?').join(', ')})
      `)
      .run(
        String(deliveryMode || ''),
        String(paneId || ''),
        nowMs,
        String(targetConversationId || ''),
        nowMs,
        Number(id),
        ...allowedStatuses.map((s) => String(s))
      );
    const ok = Number(res.changes || 0) > 0;
    if (ok) bumpSyncSeq();
    return ok;
  }

  function finishInboxItem(
    id,
    status,
    { detail = '', deliveryMode = undefined, targetConversationId = undefined, nowMs = Date.now() } = {}
  ) {
    if (!id) return false;
    const sets = ['status = ?', 'detail = ?', 'updated_at = ?'];
    const params = [String(status), String(detail || '').slice(0, 1000), nowMs];
    if (deliveryMode !== undefined) {
      sets.push('delivery_mode = ?');
      params.push(String(deliveryMode || ''));
    }
    if (targetConversationId !== undefined) {
      sets.push('target_conversation_id = ?');
      params.push(String(targetConversationId || ''));
    }
    params.push(Number(id));
    const res = db
      .prepare(`UPDATE identity_inbox SET ${sets.join(', ')} WHERE id = ?`)
      .run(...params);
    const ok = Number(res.changes || 0) > 0;
    if (ok) bumpSyncSeq();
    return ok;
  }

  function getLastIdentityWakeupAt(identityId, channelId) {
    if (!identityId || !channelId) return 0;
    const row = db
      .prepare(
        "SELECT MAX(updated_at) AS last_at FROM identity_inbox WHERE identity_id = ? AND channel_id = ? AND status = 'sent'"
      )
      .get(String(identityId), String(channelId));
    return Number(row?.last_at || 0);
  }

  function countPendingInbox(identityId) {
    if (!identityId) return 0;
    const row = db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM identity_inbox WHERE identity_id = ? AND status IN ('pending', 'pending_pane')"
      )
      .get(String(identityId));
    return Number(row?.cnt || 0);
  }

  function dismissIdentityInbox(
    identityId,
    { ids = null, statuses = ['pending', 'pending_pane', 'blocked_hop_limit'] } = {}
  ) {
    if (!identityId) return 0;
    const clauses = ['identity_id = ?'];
    const params = [String(identityId)];
    if (Array.isArray(ids) && ids.length > 0) {
      clauses.push(`id IN (${ids.map(() => '?').join(', ')})`);
      params.push(...ids.map((n) => Number(n)));
    } else if (Array.isArray(statuses) && statuses.length > 0) {
      clauses.push(`status IN (${statuses.map(() => '?').join(', ')})`);
      params.push(...statuses.map((s) => String(s)));
    } else {
      return 0;
    }
    const res = db
      .prepare(`UPDATE identity_inbox SET status = 'dismissed', updated_at = ? WHERE ${clauses.join(' AND ')}`)
      .run(Date.now(), ...params);
    const changes = Number(res.changes || 0);
    if (changes > 0) bumpSyncSeq();
    return changes;
  }

  function clearIdentityInboxHistory(identityId = null) {
    const res = identityId
      ? db.prepare('DELETE FROM identity_inbox WHERE identity_id = ?').run(String(identityId))
      : db.prepare('DELETE FROM identity_inbox').run();
    const changes = Number(res.changes || 0);
    if (changes > 0) bumpSyncSeq();
    return changes;
  }

  function countTrailingAutomatedMessages(
    channelId,
    threadTs,
    upToTs,
    { automatedUserIds = new Set(), automatedBotIds = new Set(), maxScan = 50 } = {}
  ) {
    if (!channelId || !upToTs) return 0;
    const lim = Math.max(1, Math.min(200, Number(maxScan) || 50));
    const rows = threadTs
      ? db
          .prepare(
            `SELECT m.ts, m.user_id, m.source, m.raw_json, COALESCE(u.is_bot, 0) AS user_is_bot
             FROM messages m
             LEFT JOIN users u ON u.id = m.user_id
             WHERE m.channel_id = ? AND (m.ts = ? OR m.thread_ts = ?) AND m.ts <= ?
             ORDER BY m.ts DESC
             LIMIT ?`
          )
          .all(String(channelId), String(threadTs), String(threadTs), String(upToTs), lim)
      : db
          .prepare(
            `SELECT m.ts, m.user_id, m.source, m.raw_json, COALESCE(u.is_bot, 0) AS user_is_bot
             FROM messages m
             LEFT JOIN users u ON u.id = m.user_id
             WHERE m.channel_id = ? AND (m.thread_ts IS NULL OR m.thread_ts = m.ts) AND m.ts <= ?
             ORDER BY m.ts DESC
             LIMIT ?`
          )
          .all(String(channelId), String(upToTs), lim);

    let count = 0;
    for (const row of rows) {
      if (row.source === 'ui_sent') break;
      const raw = parseJsonSafe(row.raw_json, null);
      const rawBotId = raw?.bot_id ? String(raw.bot_id) : '';
      const isAuto =
        row.source === 'agent_sent' ||
        row.source === 'bot_sent' ||
        Boolean(rawBotId) ||
        raw?.subtype === 'bot_message' ||
        Boolean(row.user_is_bot) ||
        (row.user_id ? automatedUserIds.has(String(row.user_id)) : false) ||
        (rawBotId ? automatedBotIds.has(rawBotId) : false);
      if (!isAuto) break;
      count += 1;
    }
    return count;
  }

  function purgeIdentityState(identityId) {
    if (!identityId) return;
    const cleanId = String(identityId);
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM identity_channels WHERE identity_id = ?').run(cleanId);
      db.prepare('DELETE FROM identity_leases WHERE identity_id = ?').run(cleanId);
      db.prepare('DELETE FROM identity_inbox WHERE identity_id = ?').run(cleanId);
      db.prepare('DELETE FROM kv_state WHERE key IN (?, ?)').run(
        `identity_view:${cleanId}`,
        `identity_auth_notice:${cleanId}`
      );
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    bumpSyncSeq();
  }

  return {
    raw: db,
    close: () => db.close(),
    getKv,
    setKv,
    getSyncSeq,
    bumpSyncSeq,
    getActiveView,
    setActiveView,
    upsertChannels,
    listChannels,
    getChannel,
    findChannelByName,
    setChannelWatched,
    markChannelRead,
    upsertUsers,
    getUser,
    listUsers,
    hasMessage,
    upsertMessages,
    listMessages,
    listThreadMessages,
    searchMessages,
    getLastWakeupAtForChannel,
    tryInsertWakeupClaim,
    updateWakeupStatus,
    listWakeupLogs,
    clearWakeupLogs,
    touchPaneSession,
    listActivePaneChannelIds,
    getLatestChannelTs,
    getMessage,
    deleteMessage,
    hasPaneWakeup,
    bumpParentReplyCount,
    getThreadLatestTs,
    listMessagesAfter,
    getLastPaneWakeupAt,
    tryClaimPaneWakeup,
    updatePaneWakeupStatus,
    getUserDisplayMap,
    propagateUserUpdates,
    reconcileAllCachedUserNames,
    tryAcquireLock,
    releaseLock,
    getLatestAnyChannelTs,
    reconcileIdentityChannels,
    ensureIdentityChannel,
    listIdentityChannels,
    getIdentityChannel,
    findIdentityChannelByName,
    setIdentityChannelMuted,
    setIdentityChannelWatched,
    markIdentityChannelRead,
    incrementIdentityChannelUnread,
    updateIdentityChannelCursor,
    listAllIdentityChannelMemberships,
    getLastIdentityView,
    setLastIdentityView,
    getIdentityLease,
    listIdentityLeases,
    findIdentityLeaseByPane,
    claimIdentityLease,
    touchIdentityLease,
    releaseIdentityLease,
    enqueueIdentityInbox,
    listIdentityInbox,
    listPendingInboxItems,
    reclaimStaleInboxClaims,
    tryClaimInboxItem,
    finishInboxItem,
    getLastIdentityWakeupAt,
    countPendingInbox,
    dismissIdentityInbox,
    clearIdentityInboxHistory,
    countTrailingAutomatedMessages,
    purgeIdentityState,
  };
}
