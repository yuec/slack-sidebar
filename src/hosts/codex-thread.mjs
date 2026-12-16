import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { createInterface } from 'node:readline';

// The desktop owns its thread writer. A short-lived stdio client can read
// metadata and submit to the shared queue without taking over that writer.
async function withAppServer(bin, { env, signal, timeoutMs = 10000 }, run) {
  signal?.throwIfAborted();
  const child = spawn(bin, ['app-server', '--stdio'], {
    env, signal, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const lines = createInterface({ input: child.stdout });
  const replies = lines[Symbol.asyncIterator]();
  let failure;
  let seq = 0;
  const stop = (error) => {
    failure = error;
    lines.close();
  };
  child.once('error', stop);
  child.stdin.once('error', stop);
  const timer = setTimeout(() => stop(new Error('Codex app-server 请求超时。')), timeoutMs);
  const send = (message) => child.stdin.write(JSON.stringify(message) + '\n');
  async function call(method, params) {
    const id = ++seq;
    send({ id, method, params });
    while (true) {
      const { done, value } = await replies.next();
      if (done) throw failure || new Error('Codex 在返回结果前退出。');
      const reply = JSON.parse(value);
      if (reply.id !== id) continue;
      if (reply.error) throw new Error(`Codex ${method} 失败 (${reply.error.code})，请检查绑定与 CLI 版本。`);
      return reply.result;
    }
  }
  try {
    await call('initialize', {
      clientInfo: { name: 'slack-sidebar', title: 'Slack Sidebar', version: '1' },
      capabilities: { experimentalApi: true },
    });
    send({ method: 'initialized', params: {} });
    return await run(call);
  } catch (err) {
    if (signal?.aborted) err.aborted = true;
    throw err;
  } finally {
    clearTimeout(timer);
    lines.close();
    child.stdin.end();
    child.kill();
  }
}

export function readCodexThreadDirectory(bin, threadId, options = {}) {
  return withAppServer(bin, options, async (call) => {
    const { thread } = await call('thread/read', { threadId, includeTurns: false });
    if (thread?.id !== threadId || typeof thread.cwd !== 'string' || !path.isAbsolute(thread.cwd)) {
      throw new Error('无法确认绑定对话的项目目录，请在 Slack 侧栏设置工作目录。');
    }
    return thread.cwd;
  });
}

// Codex echoes this ID in the queue and on the eventual userMessage. Repeating
// queue/add with the same ID is NOT idempotent, so inspect before retrying.
export function codexMessageId(threadId, item) {
  const key = [threadId, item.identity_id, item.channel_id, item.ts];
  return 'slack-' + createHash('sha256').update(JSON.stringify(key)).digest('hex').slice(0, 32);
}

async function findTurn(call, threadId, clientId) {
  const turns = await call('thread/turns/list', { threadId, itemsView: 'summary', limit: 10 });
  return turns.data.find((turn) => turn.items.some((item) =>
    item.type === 'userMessage' && item.clientId === clientId));
}

function receipt(turn) {
  if (turn.status === 'completed') return { status: 'sent', detail: 'Codex 已完成绑定对话中的新回合' };
  if (turn.status === 'failed') return { status: 'failed', detail: 'Codex 已启动回合但处理失败' };
  // A second app-server can see a still-running turn as interrupted on disk.
  return { status: 'started', detail: '已在绑定对话中找到新回合，等待完成回执' };
}

export async function queueIfCodexBusy(err, { bin, target, item, env, signal }) {
  const threadId = target.sessionId;
  // Only an unequivocal pre-turn writer conflict is safe to retry. Do not
  // enqueue on unrelated errors, cancellation, or an ambiguous partial run.
  if (!threadId || err.aborted || err.timedOut || signal?.aborted ||
      !String(err.stderr || '').includes(`thread/resume failed: thread ${threadId} already has an active writer`) ||
      /"(?:thread|turn)\.started"/.test(err.stdout || '')) throw err;

  const clientUserMessageId = codexMessageId(threadId, item);
  return withAppServer(bin, { env, signal }, async (call) => {
    let cursor;
    let existing;
    do {
      const page = await call('thread/queue/list', { threadId, limit: 50, cursor });
      existing = page.data.find((q) => q.clientUserMessageId === clientUserMessageId);
      cursor = page.nextCursor;
    } while (!existing && cursor);
    const result = { adapterId: 'codex', deliveryMode: 'codex_queue', sessionId: threadId };
    if (!existing) {
      const turn = await findTurn(call, threadId, clientUserMessageId);
      if (turn) return { ...result, ...receipt(turn) };
      const { queuedSubmission } = await call('thread/queue/add', {
        threadId, clientUserMessageId, input: [{ type: 'text', text: item.prompt }],
      });
      if (!queuedSubmission?.id || queuedSubmission.clientUserMessageId !== clientUserMessageId) {
        throw new Error('Codex 队列回执与通知不符，未重复投递。');
      }
    }
    return { ...result, status: 'queued', detail: '已进入绑定对话的 Codex 队列，等待启动' };
  });
}

export function checkCodexReceipt(bin, threadId, item, signal) {
  return withAppServer(bin, { signal }, async (call) => {
    const turn = await findTurn(call, threadId, codexMessageId(threadId, item));
    return turn ? receipt(turn) : null;
  });
}
