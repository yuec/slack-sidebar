// Wakeups waiting for a live panel: claim, finish and dismiss.
import { z } from 'zod';
import { deliversInBackgroundWhenBound } from '../../hosts/index.mjs';
import { getIdentityById, loadConfig } from '../../shared/config.mjs';
import { inboxKinds } from '../../shared/conversations.mjs';
import { getDb } from '../../shared/db.mjs';
import { LEASE_TTL_MS } from '../context.mjs';
import { registerTool } from '../register-tool.mjs';
import { visibleInbox } from '../state.mjs';

registerTool(
  'app_claim_inbox_wakeup',
  {
    title: 'App Claim Inbox Wakeup',
    description: 'Atomically claim an identity_inbox item before sending via app.sendMessage.',
    inputSchema: {
      paneId: z.string(),
      identityId: z.string(),
      inboxId: z.number().int().positive(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args) => {
    const db = getDb();
    const cfg = loadConfig();
    const identity = getIdentityById(cfg, args.identityId);
    if (!identity) {
      return {
        content: [{ type: 'text', text: 'not_found' }],
        structuredContent: { claimed: false, reason: 'identity_not_found' },
      };
    }

    if (deliversInBackgroundWhenBound(identity.target)) {
      return {
        content: [{ type: 'text', text: 'managed_by_sidecar' }],
        structuredContent: { claimed: false, reason: 'managed_by_sidecar' },
      };
    }
    const lease = db.getIdentityLease(identity.id, { ttlMs: LEASE_TTL_MS });
    if (!lease?.active || lease.pane_id !== args.paneId) {
      return {
        content: [{ type: 'text', text: 'lease_mismatch' }],
        structuredContent: { claimed: false, reason: 'lease_mismatch' },
      };
    }

    const items = db.listPendingInboxItems(identity.id, {
      channelKinds: inboxKinds(identity),
      statuses: ['pending', 'pending_pane'],
      limit: 30,
    });
    const targetItem = items.find((it) => it.id === args.inboxId);
    if (!targetItem) {
      return {
        content: [{ type: 'text', text: 'not_pending' }],
        structuredContent: { claimed: false, reason: 'already_claimed_or_missing' },
      };
    }

    const cooldownMs = Math.max(0, Number(identity.wakeup?.cooldownSec || 0)) * 1000;
    if (cooldownMs > 0) {
      const lastAt = db.getLastIdentityWakeupAt(identity.id, targetItem.channel_id);
      if (lastAt && Date.now() - lastAt < cooldownMs) {
        return {
          content: [{ type: 'text', text: 'cooldown' }],
          structuredContent: { claimed: false, reason: 'cooldown_active' },
        };
      }
    }

    const claimed = db.tryClaimInboxItem(args.inboxId, {
      deliveryMode: 'pane',
      paneId: args.paneId,
      targetConversationId: identity.target.sessionId || '',
      allowedStatuses: ['pending', 'pending_pane'],
    });
    return {
      content: [{ type: 'text', text: claimed ? 'claimed' : 'duplicate' }],
      structuredContent: { claimed },
    };
  }
);

registerTool(
  'app_finish_inbox_wakeup',
  {
    title: 'App Finish Inbox Wakeup',
    description: 'Record sent or failed delivery status for a claimed identity_inbox item.',
    inputSchema: {
      inboxId: z.number().int().positive(),
      status: z.enum(['sent', 'failed']),
      detail: z.string().optional(),
      identityId: z.string().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args) => {
    const db = getDb();
    db.finishInboxItem(args.inboxId, args.status, {
      detail: args.detail || '',
      deliveryMode: 'pane',
    });
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        ok: true,
        ...(args.identityId
          ? { inboxItems: visibleInbox(db, getIdentityById(loadConfig(), args.identityId), { limit: 20 }) }
          : {}),
        seq: db.getSyncSeq(),
      },
    };
  }
);

registerTool(
  'app_dismiss_inbox',
  {
    title: 'App Dismiss or Clear Identity Inbox',
    description: 'Dismiss pending/blocked inbox notifications or clear inbox history for an identity.',
    inputSchema: {
      identityId: z.string(),
      ids: z.array(z.number().int().positive()).optional(),
      clearAll: z.boolean().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args) => {
    const db = getDb();
    const cleanId = String(args.identityId || '').trim().toLowerCase();
    const identity = getIdentityById(loadConfig(), cleanId);
    let changed = 0;
    if (args.clearAll) {
      changed = db.clearIdentityInboxHistory(cleanId);
    } else {
      changed = db.dismissIdentityInbox(cleanId, {
        ids: args.ids || null,
      });
    }
    return {
      content: [{ type: 'text', text: `dismissed:${changed}` }],
      structuredContent: {
        dismissed: changed,
        inboxItems: visibleInbox(db, identity, { limit: 20 }),
        blockedThreads: visibleInbox(db, identity, { statuses: ['blocked_hop_limit'], limit: 10 }),
        seq: db.getSyncSeq(),
      },
    };
  }
);
