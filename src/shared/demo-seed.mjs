let seqCounter = 100;

export function nextDemoTs(offsetSec = 0) {
  seqCounter = (seqCounter + 1) % 900000;
  const sec = Math.floor(Date.now() / 1000) + offsetSec;
  return `${sec}.${String(100000 + seqCounter)}`;
}

export function ensureDemoData(db) {
  if (!db.resetDemoFlagIfEmpty()) {
    return false;
  }

  const baseSec = Math.floor(Date.now() / 1000) - 3600;
  const ts = (plusSec) => `${baseSec + plusSec}.000100`;

  db.upsertUsers([
    { id: 'UDEMO_SELF', name: 'you', display_name: 'You (Demo)', is_bot: false },
    { id: 'UDEMO_ALEX', name: 'alex.chen', display_name: 'Alex Chen', is_bot: false },
    { id: 'UDEMO_SARAH', name: 'sarah.lin', display_name: 'Sarah Lin', is_bot: false },
    { id: 'UDEMO_MIKE', name: 'mike.wu', display_name: 'Mike Wu', is_bot: false },
  ]);

  db.upsertChannels([
    {
      id: 'DEMO_ENG_INCIDENTS',
      name: 'eng-incidents',
      kind: 'public_channel',
      topic: 'Production alerts, triage & release verification',
      is_member: true,
      unread_count: 2,
      last_ts: ts(3120),
      watched: true,
    },
    {
      id: 'DEMO_SUPPLY_CHAIN',
      name: 'supply-chain-ops',
      kind: 'private_channel',
      topic: '供应链与财务中台对账 & 履约同步',
      is_member: true,
      unread_count: 1,
      last_ts: ts(2900),
      watched: false,
    },
    {
      id: 'DEMO_DM_ALEX',
      name: 'DM: Alex Chen',
      kind: 'im',
      topic: 'Direct message with Alex Chen',
      is_member: true,
      unread_count: 1,
      last_ts: ts(3200),
      watched: false,
    },
    {
      id: 'DEMO_DM_SARAH',
      name: 'DM: Sarah Lin',
      kind: 'im',
      topic: 'Direct message with Sarah Lin',
      is_member: true,
      unread_count: 0,
      last_ts: ts(2200),
      watched: false,
    },
  ]);

  const threadRootTs = ts(2400);

  db.upsertMessages(
    [
      {
        channel_id: 'DEMO_ENG_INCIDENTS',
        ts: ts(1800),
        user_id: 'UDEMO_MIKE',
        user_name: 'Mike Wu',
        text: '刚发布了结算对账服务的 v2.4.1，p99 延迟从 420ms 降到 110ms。',
        source: 'demo',
      },
      {
        channel_id: 'DEMO_ENG_INCIDENTS',
        ts: threadRootTs,
        user_id: 'UDEMO_ALEX',
        user_name: 'Alex Chen',
        text: '注意：华东区 webhook 回调队列出现积压，当前堆积约 1,420 条（error code: E_TIMEOUT_UPSTREAM）。',
        reply_count: 2,
        source: 'demo',
      },
      {
        channel_id: 'DEMO_ENG_INCIDENTS',
        ts: ts(2520),
        thread_ts: threadRootTs,
        user_id: 'UDEMO_SARAH',
        user_name: 'Sarah Lin',
        text: '我看了一下监控，是上游供应商网关在 17:40 限流触发了重试风暴。',
        source: 'demo',
      },
      {
        channel_id: 'DEMO_ENG_INCIDENTS',
        ts: ts(2680),
        thread_ts: threadRootTs,
        user_id: 'UDEMO_ALEX',
        user_name: 'Alex Chen',
        text: '需要排查代码里的指数退避参数，确认是否设置了 max_retries=5 导致雪崩。',
        source: 'demo',
      },
      {
        channel_id: 'DEMO_ENG_INCIDENTS',
        ts: ts(3120),
        user_id: 'UDEMO_ALEX',
        user_name: 'Alex Chen',
        text: '谁有空帮忙看下这波告警？可以直接在 Antigravity 里让模型结合当前项目代码排查原因。',
        source: 'demo',
      },
      {
        channel_id: 'DEMO_SUPPLY_CHAIN',
        ts: ts(2100),
        user_id: 'UDEMO_SARAH',
        user_name: 'Sarah Lin',
        text: '本周财务中台月结核销报表口径已确认，SKU 调拨单需要按出库单号去重。',
        source: 'demo',
      },
      {
        channel_id: 'DEMO_SUPPLY_CHAIN',
        ts: ts(2900),
        user_id: 'UDEMO_MIKE',
        user_name: 'Mike Wu',
        text: '好的，我把 SQL 核对脚本发到群里了，今天下班前对一遍 11 月差额。',
        source: 'demo',
      },
      {
        channel_id: 'DEMO_DM_ALEX',
        ts: ts(2700),
        user_id: 'UDEMO_ALEX',
        user_name: 'Alex Chen',
        text: '嗨，你那边的 Antigravity 侧边栏插件跑起来了吗？',
        source: 'demo',
      },
      {
        channel_id: 'DEMO_DM_ALEX',
        ts: ts(3200),
        user_id: 'UDEMO_ALEX',
        user_name: 'Alex Chen',
        text: '等你配好 Slack Token（xoxp- / xoxb- / xapp-），就能直接在这里看 DM 和所有频道了。',
        source: 'demo',
      },
      {
        channel_id: 'DEMO_DM_SARAH',
        ts: ts(2200),
        user_id: 'UDEMO_SARAH',
        user_name: 'Sarah Lin',
        text: '明早 10 点供应链对账评审，议程我稍后发到文档里。',
        source: 'demo',
      },
    ],
    { incrementUnreadForInactive: false }
  );

  const active = db.getActiveView();
  if (!active?.channelId) {
    db.setActiveView('DEMO_ENG_INCIDENTS', null);
  }
  return true;
}

export function injectDemoMessage(
  db,
  {
    channelId = 'DEMO_ENG_INCIDENTS',
    text = '这是一条模拟的实时 Slack 消息。',
    senderName = 'Alex Chen',
    senderId = 'UDEMO_ALEX',
    threadTs = null,
    markUnread = true,
    source = 'demo',
  } = {}
) {
  ensureDemoData(db);
  const ts = nextDemoTs();
  const record = {
    channel_id: channelId,
    ts,
    thread_ts: threadTs || null,
    user_id: senderId,
    user_name: senderName,
    text,
    reply_count: 0,
    reactions: [],
    source,
  };
  db.upsertMessages([record], { incrementUnreadForInactive: markUnread });
  if (threadTs) {
    db.bumpParentReplyCount(channelId, threadTs);
  }
  return record;
}
