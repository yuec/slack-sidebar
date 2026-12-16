// Files attached to Slack messages: the summary every reader gets, and the
// local copies a read or a preview saves.
//
// Slack sends each message's files with conversations.history, so the cache
// already holds their metadata. Reading the bytes needs the files:read scope.
import fs from 'node:fs';
import path from 'node:path';
import { getDataDir } from './paths.mjs';

// The most a read downloads, as Slack's own MCP server allows.
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
// The largest image a tool result carries inline; a bigger one sends Slack's
// 1024px thumbnail instead.
export const INLINE_IMAGE_BYTES = 3 * 1024 * 1024;
// The most text a tool result carries inline.
export const INLINE_TEXT_BYTES = 100 * 1024;
// The largest thumbnail a panel gets.
export const PREVIEW_BYTES = 1024 * 1024;

const INLINE_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const TEXT_TYPES = /^(text\/|application\/(json|xml|javascript|x-javascript|x-yaml|yaml|x-sh|sql|csv|x-ndjson))/i;
const TEXT_FILETYPES = new Set([
  'text', 'csv', 'tsv', 'json', 'xml', 'yaml', 'markdown', 'post', 'javascript', 'typescript', 'python',
  'shell', 'sql', 'html', 'css', 'go', 'java', 'kotlin', 'swift', 'ruby', 'rust', 'php', 'c', 'cpp', 'diff',
]);

// A file the reader cannot fetch: over the plan's history limit, deleted, or
// stored outside Slack.
function unavailableReason(file) {
  if (file.mode === 'hidden_by_limit') return 'hidden_by_limit';
  if (file.mode === 'tombstone') return 'deleted';
  if (file.is_external || file.mode === 'external') return 'external';
  if (file.file_access && file.file_access !== 'visible') return String(file.file_access);
  return '';
}

export function summarizeFile(file) {
  if (!file || typeof file !== 'object' || !file.id) return null;
  const mimetype = String(file.mimetype || '');
  const summary = {
    id: String(file.id),
    name: String(file.name || file.title || file.id),
    mimetype,
    filetype: String(file.filetype || ''),
    size: Number(file.size) || 0,
    permalink: String(file.permalink || ''),
    is_image: mimetype.startsWith('image/'),
  };
  if (file.original_w && file.original_h) {
    summary.width = Number(file.original_w);
    summary.height = Number(file.original_h);
  }
  const reason = unavailableReason(file);
  if (reason) summary.unavailable = reason;
  return summary;
}

export function summarizeFiles(raw) {
  if (!Array.isArray(raw?.files)) return [];
  return raw.files.map(summarizeFile).filter(Boolean);
}

// The files of a cached message row, read from its raw Slack JSON.
export function filesFromRawJson(rawJson) {
  if (!rawJson || !String(rawJson).includes('"files"')) return [];
  try {
    return summarizeFiles(JSON.parse(rawJson));
  } catch {
    return [];
  }
}

export function formatFileSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

// One line per file, as the model reads them: enough to pick one and pass
// its file_id to slack_read_file.
export function describeFile(file) {
  const parts = [file.mimetype || file.filetype || 'file', formatFileSize(file.size), `file_id=${file.id}`];
  if (file.unavailable) parts.push(`unavailable: ${file.unavailable}`);
  return `${file.name} (${parts.join(', ')})`;
}

// The text the cache gives a message that has files and no words: dropped
// where the files themselves are listed.
const FILE_PLACEHOLDER = /^(\s*\[File: [^\]]*\])+\s*$/;

export function isFilePlaceholder(text, files) {
  return Array.isArray(files) && files.length > 0 && FILE_PLACEHOLDER.test(String(text || ''));
}

export function isInlineImage(mimetype) {
  return INLINE_IMAGE_TYPES.has(String(mimetype || '').toLowerCase());
}

export function isTextFile(file) {
  return TEXT_TYPES.test(String(file?.mimetype || '')) || TEXT_FILETYPES.has(String(file?.filetype || ''));
}

// Slack's thumbnail closest to the width asked for, largest first when none
// is as small.
export function pickThumbnail(file, width = 360) {
  const sizes = [64, 80, 160, 360, 480, 720, 800, 960, 1024]
    .filter((w) => file?.[`thumb_${w}`]);
  if (sizes.length === 0) return null;
  const fit = sizes.filter((w) => w >= width);
  const chosen = fit.length > 0 ? fit[0] : sizes[sizes.length - 1];
  return {
    url: String(file[`thumb_${chosen}`]),
    width: Number(file[`thumb_${chosen}_w`]) || chosen,
    height: Number(file[`thumb_${chosen}_h`]) || 0,
  };
}

function safeName(name) {
  const clean = String(name || 'file').replace(/[^\w.\-]+/g, '_').replace(/^\.+/, '').slice(-120);
  return clean || 'file';
}

function safeSegment(value) {
  return String(value || '').replace(/[^\w\-]+/g, '_').slice(0, 80) || '_';
}

// Each identity keeps its own copies: a file one identity could read is not
// handed to another through the cache.
export function localFilePath(identityId, file, variant = 'original') {
  const dir = path.join(getDataDir(), 'files', safeSegment(identityId), safeSegment(file.id));
  const name = variant === 'original' ? safeName(file.name) : `${safeSegment(variant)}-${safeName(file.name)}`;
  return path.join(dir, name);
}

export function readLocalFile(filePath, expectedSize = 0) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || (expectedSize && stat.size !== expectedSize)) return null;
    return fs.readFileSync(filePath);
  } catch {
    return null;
  }
}

export function saveLocalFile(filePath, bytes) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(filePath, bytes, { mode: 0o600 });
  return filePath;
}

// The image type of a file's bytes, whatever its name or header claimed.
export function sniffImageType(bytes) {
  if (!bytes || bytes.length < 12) return '';
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.toString('ascii', 0, 4) === 'GIF8') return 'image/gif';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return '';
}
