// The files of a Slack message: a thumbnail for each image, a chip for the
// rest. Thumbnails come from app_get_file_preview, which needs the files:read
// scope; an identity authorized before that scope existed sees how to get it.
//
// A host's content security policy may refuse image addresses, data: and blob:
// included: ChatGPT's panel showed none of the thumbnails its server had sent.
// The bytes are decoded in the page and painted on a canvas instead, which no
// image policy governs.
import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { FileText, ImageOff, KeyRound } from 'lucide-react';
import { GRANT_LABEL, type GrantAccess } from '@/components/BotScopeNotice';
import { cn } from '@/lib/utils';
import type { SlackFile } from '@/types';

export type FilePreviewResult =
  | { status: 'ok'; mimetype: string; data: string }
  | { status: 'missing_scope' }
  | { status: 'none' };

export interface AttachmentsApi {
  loadPreview: (fileId: string) => Promise<FilePreviewResult>;
  openLink: (href: string) => void;
  // How the bound identity gets files:read; null when none is bound.
  grant: GrantAccess | null;
}

const AttachmentsContext = createContext<AttachmentsApi | null>(null);
export const AttachmentsProvider = AttachmentsContext.Provider;

// Says that the bound identity lacks a permission for files, with the button
// that gets it. The words differ for a Bot that authorizes through its app.
export function FileGrantHint({ reauthText, scopesText }: { reauthText: string; scopesText: string }) {
  const grant = useContext(AttachmentsContext)?.grant;
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
      <KeyRound className="h-3 w-3" />
      <span>{grant?.kind === 'scopes' ? scopesText : reauthText}</span>
      {grant ? (
        <button
          type="button"
          onClick={grant.run}
          className="cursor-pointer font-medium text-[var(--slack-link)] hover:underline"
        >
          {GRANT_LABEL[grant.kind]}
        </button>
      ) : null}
    </div>
  );
}

// The text Slack's cache gives a message that has files and no words.
const FILE_PLACEHOLDER = /^(\s*\[File: [^\]]*\])+\s*$/;

export function isFilePlaceholderText(text: string | undefined, files: SlackFile[] | undefined) {
  return Boolean(files?.length) && FILE_PLACEHOLDER.test(String(text || ''));
}

export function formatSize(bytes: number) {
  if (!bytes) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const UNAVAILABLE_LABEL: Record<string, string> = {
  hidden_by_limit: '超出工作区历史期限',
  deleted: '已删除',
  external: '外部文件',
};

// Fits the image in a 240 by 160 box, keeping its aspect ratio.
function thumbBox(file: SlackFile) {
  const w = file.width || 0;
  const h = file.height || 0;
  if (!w || !h) return { width: 160, height: 120 };
  const scale = Math.min(240 / w, 160 / h, 1);
  return { width: Math.max(48, Math.round(w * scale)), height: Math.max(32, Math.round(h * scale)) };
}

function useVisible<T extends Element>() {
  const ref = useRef<T | null>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || visible) return;
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: '200px' }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [visible]);
  return [ref, visible] as const;
}

function FileChip({ file, api, note }: { file: SlackFile; api: AttachmentsApi | null; note?: string }) {
  const unavailable = file.unavailable ? UNAVAILABLE_LABEL[file.unavailable] || '无法访问' : '';
  const canOpen = Boolean(file.permalink && api && !file.unavailable);
  const status = unavailable || note || '';
  const size = formatSize(file.size);
  return (
    <button
      type="button"
      disabled={!canOpen}
      title={canOpen ? '在浏览器中打开' : file.name}
      onClick={() => canOpen && api!.openLink(file.permalink!)}
      className={cn(
        'inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-background px-2 py-1 text-left text-[11px] shadow-xs',
        canOpen ? 'cursor-pointer hover:border-primary/40 hover:bg-accent' : 'cursor-default opacity-70'
      )}
    >
      {file.is_image ? (
        <ImageOff className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      ) : (
        <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      )}
      <span className="min-w-0 truncate font-medium text-foreground/90">{file.name}</span>
      {status ? <span className="shrink-0 text-muted-foreground">{status}</span> : null}
      {size ? <span className="shrink-0 text-muted-foreground">{size}</span> : null}
    </button>
  );
}

async function decodePreview(mimetype: string, data: string) {
  if (typeof createImageBitmap !== 'function') return null;
  const raw = atob(data);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return createImageBitmap(new Blob([bytes], { type: mimetype }));
}

// Fills the canvas with the picture, cropped to its shape, at the screen's
// pixel density.
function paintCover(canvas: HTMLCanvasElement, bitmap: ImageBitmap, width: number, height: number) {
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const ctx = canvas.getContext('2d');
  if (!ctx) return false;
  const scale = Math.max(canvas.width / bitmap.width, canvas.height / bitmap.height);
  const sw = canvas.width / scale;
  const sh = canvas.height / scale;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, (bitmap.width - sw) / 2, (bitmap.height - sh) / 2, sw, sh, 0, 0, canvas.width, canvas.height);
  return true;
}

function ImageThumb({
  file,
  api,
  onScope,
}: {
  file: SlackFile;
  api: AttachmentsApi;
  // Whether the token may read files, once an answer says so.
  onScope: (isMissing: boolean) => void;
}) {
  const [ref, visible] = useVisible<HTMLButtonElement>();
  // canvas: painted from the bytes. img: a browser without createImageBitmap.
  const [state, setState] = useState<'loading' | 'canvas' | 'img' | 'failed'>('loading');
  const [bitmap, setBitmap] = useState<ImageBitmap | null>(null);
  const [src, setSrc] = useState('');
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const box = thumbBox(file);

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    let decoded: ImageBitmap | null = null;
    api
      .loadPreview(file.id)
      .then(async (res) => {
        if (cancelled) return;
        if (res.status !== 'ok') {
          if (res.status === 'missing_scope') onScope(true);
          setState('failed');
          return;
        }
        onScope(false);
        decoded = await decodePreview(res.mimetype, res.data);
        if (cancelled) return;
        if (decoded) {
          setBitmap(decoded);
          setState('canvas');
        } else {
          setSrc(`data:${res.mimetype};base64,${res.data}`);
          setState('img');
        }
      })
      .catch(() => {
        if (!cancelled) setState('failed');
      });
    return () => {
      cancelled = true;
      decoded?.close();
    };
  }, [api, file.id, onScope, visible]);

  useEffect(() => {
    if (state !== 'canvas' || !bitmap || !canvasRef.current) return;
    let painted = false;
    try {
      painted = paintCover(canvasRef.current, bitmap, box.width, box.height);
    } catch {
      // A bitmap closed by a newer load paints nothing; that load paints again.
      return;
    }
    if (!painted) setState('failed');
  }, [bitmap, box.width, box.height, state]);

  if (state === 'failed') return <FileChip file={file} api={api} />;

  return (
    <button
      ref={ref}
      type="button"
      title={`${file.name}，在浏览器中打开`}
      onClick={() => file.permalink && api.openLink(file.permalink)}
      style={{ width: box.width, height: box.height }}
      className="block cursor-pointer overflow-hidden rounded-md border border-border bg-muted"
    >
      {state === 'canvas' ? (
        <canvas ref={canvasRef} role="img" aria-label={file.name} className="block h-full w-full" />
      ) : state === 'img' ? (
        <img
          src={src}
          alt={file.name}
          className="h-full w-full object-cover"
          onError={() => setState('failed')}
        />
      ) : (
        <span className="block h-full w-full animate-pulse bg-muted" />
      )}
    </button>
  );
}

export function MessageAttachments({ files, className }: { files: SlackFile[]; className?: string }) {
  const api = useContext(AttachmentsContext);
  const [missingScope, setMissingScope] = useState(false);
  if (!files.length) return null;

  const images = files.filter((f) => f.is_image && !f.unavailable && api);
  const others = files.filter((f) => !images.includes(f));

  return (
    <div className={cn('flex min-w-0 flex-col gap-1.5', className)}>
      {images.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {images.map((f) => (
            <ImageThumb key={f.id} file={f} api={api!} onScope={setMissingScope} />
          ))}
        </div>
      ) : null}
      {others.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {others.map((f) => (
            <FileChip key={f.id} file={f} api={api} />
          ))}
        </div>
      ) : null}
      {missingScope ? (
        <FileGrantHint reauthText="预览附件需要重新授权一次" scopesText="这个 Bot 还没有读取附件的权限" />
      ) : null}
    </div>
  );
}
