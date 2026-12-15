// The UI resource and the slack:// text resources.
import { ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { getConfigWithSchema, loadConfig } from '../shared/config.mjs';
import { getJoinedChannel } from '../shared/conversations.mjs';
import { getDb } from '../shared/db.mjs';
import { getAgentApiResolution } from '../shared/paths.mjs';
import { APP_MIME_TYPE, APP_URI, appHtml, CAPABILITIES_CATALOG, server } from './context.mjs';
import {
  buildRuntimeIdentities,
  formatMessagesMarkdown,
  getSidecarHealth,
  resolveIdentityChannel,
  resolveModelIdentity,
} from './state.mjs';

server.registerResource(
  'slack-sidebar-app',
  APP_URI,
  {
    title: 'Slack Sidebar App',
    description: 'Interactive Slack channels, DMs, threads, and Bot onboarding sidebar.',
    mimeType: APP_MIME_TYPE,
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: APP_MIME_TYPE,
        text: appHtml,
      },
    ],
  })
);

server.registerResource(
  'slack-active-transcript',
  'slack://active',
  {
    title: 'Active Slack Conversation',
    description: 'Plain-text transcript of the active Slack channel or thread.',
    mimeType: 'text/plain',
  },
  async () => {
    const db = getDb();
    const cfg = loadConfig();
    const resolved = resolveModelIdentity(cfg, null);
    if (resolved.error) {
      return {
        contents: [{ uri: 'slack://active', mimeType: 'text/plain', text: resolved.error }],
      };
    }
    const ident = resolved.identity;
    const channel = resolveIdentityChannel(db, ident);
    const lastView = db.getLastIdentityView(ident.id);
    const threadTs =
      channel && lastView?.channelId === channel.id ? lastView?.threadTs || null : null;
    const messages = channel
      ? threadTs
        ? db.listThreadMessages(channel.id, threadTs)
        : db.listMessages(channel.id, { limit: 40 })
      : [];
    return {
      contents: [
        {
          uri: 'slack://active',
          mimeType: 'text/plain',
          text: formatMessagesMarkdown(channel, messages, threadTs),
        },
      ],
    };
  }
);

server.registerResource(
  'slack-identity-active-transcript',
  new ResourceTemplate('slack://identity/{identityId}/active', { list: undefined }),
  {
    title: 'Identity Active Slack Conversation',
    description: 'Plain-text transcript of a specific Slack identity active channel or thread.',
    mimeType: 'text/plain',
  },
  async (uri, variables) => {
    const db = getDb();
    const cfg = loadConfig();
    const resolved = resolveModelIdentity(cfg, variables?.identityId);
    if (resolved.error) {
      return {
        contents: [{ uri: uri.href, mimeType: 'text/plain', text: resolved.error }],
      };
    }
    const ident = resolved.identity;
    const channel = resolveIdentityChannel(db, ident);
    const lastView = db.getLastIdentityView(ident.id);
    const threadTs =
      channel && lastView?.channelId === channel.id ? lastView?.threadTs || null : null;
    const messages = channel
      ? threadTs
        ? db.listThreadMessages(channel.id, threadTs)
        : db.listMessages(channel.id, { limit: 40 })
      : [];
    return {
      contents: [
        {
          uri: uri.href,
          mimeType: 'text/plain',
          text: formatMessagesMarkdown(channel, messages, threadTs),
        },
      ],
    };
  }
);

server.registerResource(
  'slack-channel-transcript',
  new ResourceTemplate('slack://channel/{channelId}', { list: undefined }),
  {
    title: 'Slack Channel Transcript',
    description: 'Plain-text transcript of a specific Slack channel by ID.',
    mimeType: 'text/plain',
  },
  async (uri, variables) => {
    const db = getDb();
    const channelId = String(variables?.channelId || '');
    const { identity } = resolveModelIdentity(loadConfig());
    const channel = identity && getJoinedChannel(db, identity, channelId);
    const messages = channel ? db.listMessages(channelId, { limit: 50 }) : [];
    return {
      contents: [
        {
          uri: uri.href,
          mimeType: 'text/plain',
          text: formatMessagesMarkdown(channel, messages),
        },
      ],
    };
  }
);

server.registerResource(
  'slack-config',
  'slack://config',
  {
    title: 'Slack Sidebar Config & Capabilities',
    description:
      'Non-secret configuration values, schema metadata, identity summaries, Sidecar status, and exposed capabilities catalog.',
    mimeType: 'application/json',
  },
  async () => {
    const db = getDb();
    const cfg = loadConfig();
    return {
      contents: [
        {
          uri: 'slack://config',
          mimeType: 'application/json',
          text: JSON.stringify(
            {
              config: getConfigWithSchema(cfg),
              identities: buildRuntimeIdentities(db, cfg),
              sidecar: getSidecarHealth(db),
              agentApi: getAgentApiResolution(),
              capabilities: CAPABILITIES_CATALOG,
            },
            null,
            2
          ),
        },
      ],
    };
  }
);
