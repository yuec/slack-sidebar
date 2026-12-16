// Files attached to Slack messages: the model reads one by ID, a panel shows
// its thumbnail. Both need the identity's files:read scope.
import { z } from 'zod';
import { getIdentityById, loadConfig } from '../../shared/config.mjs';
import { getDb } from '../../shared/db.mjs';
import { fetchSlackFileAsIdentity } from '../../shared/slack-api.mjs';
import {
  describeFile,
  INLINE_IMAGE_BYTES,
  INLINE_TEXT_BYTES,
  isInlineImage,
  isTextFile,
  localFilePath,
  MAX_FILE_BYTES,
  PREVIEW_BYTES,
  readLocalFile,
  saveLocalFile,
  sniffImageType,
  summarizeFile,
} from '../../shared/slack-files.mjs';
import { READ_ONLY_TOOL, registerTool } from '../register-tool.mjs';
import { resolveModelIdentity } from '../state.mjs';

const FILE_ID = /^F[A-Z0-9]{4,}$/;

// A human account, or a Bot the factory created, authorizes again from the
// panel. A Bot pasted as xoxb- gets the scope in its own app settings.
function missingScopeText(identity, cached) {
  const where = cached?.permalink ? `用户也可以在 Slack 里打开：${cached.permalink}` : '';
  const fix = identity.kind === 'user' || (identity.clientId && identity.clientSecret)
    ? `请用户在 Slack 侧栏重新授权身份「${identity.name}」，授权后就能读取附件。`
    : `身份「${identity.name}」是粘贴 xoxb- Token 接入的 Bot：请在它的 Slack 应用后台 OAuth & Permissions 加上 files:read，重新安装后在侧栏设置里粘贴新 Token。`;
  return [`身份「${identity.name}」还没有 files:read 权限，读不了附件内容。`, fix, where].filter(Boolean).join('\n');
}

function isScopeError(err) {
  return ['missing_scope', 'no_permission', 'not_allowed_token_type', 'download_refused'].includes(err?.slackError || '');
}

function errorText(identity, fileId, err, cached) {
  if (isScopeError(err)) return missingScopeText(identity, cached);
  if (err?.slackError === 'file_not_found' || err?.slackError === 'file_deleted') {
    return `找不到文件 ${fileId}，可能已被删除，或身份「${identity.name}」看不到它。`;
  }
  return `读取文件 ${fileId} 失败：${err?.message || err}`;
}

function cachedSummary(db, fileId) {
  const hit = db.findCachedFile(fileId);
  return hit ? summarizeFile(hit.file) : null;
}

registerTool(
  'slack_read_file',
  {
    title: 'Read Slack File',
    annotations: READ_ONLY_TOOL,
    description:
      'Read a file attached to a Slack message by its file_id (listed with the message as `file_id=F…`). Images and text files come back inline; any other file is saved locally and its path returned for your own file tools. Files over 10 MB are not downloaded.',
    inputSchema: {
      identityId: z.string().optional().describe('Slack identity ID. Omit for the current bound session.'),
      fileId: z.string().describe('Slack file ID, e.g. F0123ABCD.'),
    },
  },
  async (args = {}) => {
    const db = getDb();
    const cfg = loadConfig();
    const resolved = resolveModelIdentity(cfg, args.identityId);
    if (resolved.error) return { isError: true, content: [{ type: 'text', text: resolved.error }] };
    const ident = resolved.identity;
    const fileId = String(args.fileId || '').trim();
    if (!FILE_ID.test(fileId)) {
      return { isError: true, content: [{ type: 'text', text: `无效的文件 ID：${fileId}` }] };
    }
    const cached = cachedSummary(db, fileId);

    let got;
    try {
      got = await fetchSlackFileAsIdentity(db, ident, fileId, {
        maxBytes: MAX_FILE_BYTES,
        local: (file) => readLocalFile(localFilePath(ident.id, file), Number(file.size) || 0),
      });
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: errorText(ident, fileId, err, cached) }] };
    }

    const meta = summarizeFile(got.file) || cached || { id: fileId, name: fileId, mimetype: '', size: 0 };
    const lines = [`Slack file: ${describeFile(meta)}`];
    if (meta.permalink) lines.push(`permalink: ${meta.permalink}`);
    if (meta.unavailable) {
      lines.push(`Slack does not serve this file's content (${meta.unavailable}).`);
      return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: { identityId: ident.id, file: meta } };
    }
    if (got.tooLarge || !got.bytes) {
      lines.push(got.tooLarge
        ? `The file is over ${MAX_FILE_BYTES / 1024 / 1024} MB and was not downloaded. Ask the user to open it in Slack.`
        : 'Slack returned no download link for this file.');
      return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: { identityId: ident.id, file: meta } };
    }

    const filePath = got.saved ? localFilePath(ident.id, meta) : saveLocalFile(localFilePath(ident.id, meta), got.bytes);
    lines.push(`saved to: ${filePath}`);
    const content = [];
    const imageType = sniffImageType(got.bytes);
    if (imageType && isInlineImage(imageType)) {
      if (got.bytes.length <= INLINE_IMAGE_BYTES) {
        content.push({ type: 'image', data: got.bytes.toString('base64'), mimeType: imageType });
      } else {
        // Too large to send whole: Slack's 1024px thumbnail, the original stays on disk.
        const thumb = await fetchSlackFileAsIdentity(db, ident, fileId, {
          variant: 'thumbnail', thumbWidth: 1024, maxBytes: INLINE_IMAGE_BYTES,
        }).catch(() => null);
        const thumbType = sniffImageType(thumb?.bytes);
        if (thumb?.bytes && isInlineImage(thumbType)) {
          content.push({ type: 'image', data: thumb.bytes.toString('base64'), mimeType: thumbType });
          lines.push('The image below is Slack\'s 1024px preview. Open the saved file for full resolution.');
        } else {
          lines.push('The image is too large to show inline. Open the saved file with your own tools.');
        }
      }
    } else if (isTextFile(meta)) {
      const text = got.bytes.subarray(0, INLINE_TEXT_BYTES).toString('utf8');
      const cut = got.bytes.length > INLINE_TEXT_BYTES ? `\n[truncated at ${INLINE_TEXT_BYTES / 1024} KB; the full file is saved locally]` : '';
      content.push({ type: 'text', text: text + cut });
    } else {
      lines.push('This file is not shown inline. Open the saved file with your own file tools.');
    }
    return {
      content: [{ type: 'text', text: lines.join('\n') }, ...content],
      structuredContent: { identityId: ident.id, file: meta, path: filePath },
    };
  }
);

registerTool(
  'app_get_file_preview',
  {
    title: 'App Get File Preview',
    description: 'Return a Slack image attachment\'s thumbnail for the panel, as base64.',
    inputSchema: {
      identityId: z.string(),
      fileId: z.string(),
      // The Claude Code pane draws PNG only; the React panel takes any image.
      width: z.number().int().min(64).max(1024).optional(),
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
      return { isError: true, content: [{ type: 'text', text: `未找到身份 ${args.identityId}` }] };
    }
    const fileId = String(args.fileId || '').trim();
    if (!FILE_ID.test(fileId)) {
      return { isError: true, content: [{ type: 'text', text: `无效的文件 ID：${fileId}` }] };
    }
    const width = args.width || 360;
    const variant = `thumb${width}`;
    try {
      const got = await fetchSlackFileAsIdentity(db, identity, fileId, {
        variant: 'thumbnail',
        thumbWidth: width,
        maxBytes: PREVIEW_BYTES,
        local: (file) => readLocalFile(localFilePath(identity.id, file, variant)),
      });
      const mimetype = sniffImageType(got.bytes);
      if (!got.bytes || !mimetype) {
        return { content: [{ type: 'text', text: 'no_preview' }], structuredContent: { filePreview: null } };
      }
      if (!got.saved) saveLocalFile(localFilePath(identity.id, summarizeFile(got.file), variant), got.bytes);
      return {
        content: [{ type: 'text', text: 'preview' }],
        structuredContent: { filePreview: { fileId, mimetype, data: got.bytes.toString('base64') } },
      };
    } catch (err) {
      if (isScopeError(err)) {
        return { content: [{ type: 'text', text: 'missing_scope' }], structuredContent: { filePreview: null, missingScope: true } };
      }
      return { isError: true, content: [{ type: 'text', text: errorText(identity, fileId, err, cachedSummary(db, fileId)) }] };
    }
  }
);
