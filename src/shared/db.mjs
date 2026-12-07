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
  `);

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
    INSERT INTO channels (id, name, kind, topic, is_member, unread_count, last_ts, watched, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      kind = excluded.kind,
      topic = CASE WHEN excluded.topic != '' THEN excluded.topic ELSE channels.topic END,
      is_member = excluded.is_member,
      last_ts = CASE WHEN excluded.last_ts > channels.last_ts THEN excluded.last_ts ELSE channels.last_ts END,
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
      source = CASE WHEN messages.source = 'sent' THEN 'sent' ELSE excluded.source END,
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
        `SELECT id, name, kind, topic, is_member, unread_count, last_ts, watched, updated_at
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
        'SELECT id, name, kind, topic, is_member, unread_count, last_ts, watched, updated_at FROM channels WHERE id = ?'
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
        'SELECT id, name, kind, topic, is_member, unread_count, last_ts, watched, updated_at FROM channels WHERE LOWER(name) = ? LIMIT 1'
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

  function searchMessages(query, { channelId = null, limit = 30 } = {}) {
    const q = String(query || '').trim();
    if (!q) return [];
    const lim = Math.max(1, Math.min(100, Number(limit) || 30));
    const like = `%${q.toLowerCase()}%`;
    const rows = channelId
      ? db
          .prepare(
            `SELECT m.channel_id, c.name AS channel_name, m.ts, m.thread_ts, m.user_id, m.user_name, m.text, m.reply_count, m.reactions_json, m.source, m.created_at
             FROM messages m
             LEFT JOIN channels c ON c.id = m.channel_id
             WHERE m.channel_id = ? AND (LOWER(m.text) LIKE ? OR LOWER(COALESCE(m.user_name, '')) LIKE ?)
             ORDER BY m.ts DESC
             LIMIT ?`
          )
          .all(String(channelId), like, like, lim)
      : db
          .prepare(
            `SELECT m.channel_id, c.name AS channel_name, m.ts, m.thread_ts, m.user_id, m.user_name, m.text, m.reply_count, m.reactions_json, m.source, m.created_at
             FROM messages m
             LEFT JOIN channels c ON c.id = m.channel_id
             WHERE (LOWER(m.text) LIKE ? OR LOWER(COALESCE(m.user_name, '')) LIKE ?)
             ORDER BY m.ts DESC
             LIMIT ?`
          )
          .all(like, like, lim);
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

  function resetDemoFlagIfEmpty() {
    const row = db.prepare('SELECT COUNT(*) AS cnt FROM channels').get();
    return Number(row?.cnt || 0) === 0;
  }

  function deleteDemoData() {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare("DELETE FROM messages WHERE source = 'demo'").run();
      db.prepare("DELETE FROM channels WHERE id LIKE 'DEMO_%'").run();
      db.prepare("DELETE FROM users WHERE id LIKE 'UDEMO_%'").run();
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
    resetDemoFlagIfEmpty,
    deleteDemoData,
  };
}
