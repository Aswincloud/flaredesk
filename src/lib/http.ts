import type { FileInput } from './tickets';
import { MAX_ATTACHMENT_BYTES, safeContentType, safeFilename } from './tickets';

/** Trimmed string form field ('' for missing / non-string). */
export const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

export const MAX_FILES = 10;

/** Collects uploaded files from a parsed multipart body (`parseBody({ all: true })`). */
export async function filesFrom(value: unknown): Promise<FileInput[]> {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  const out: FileInput[] = [];
  for (const f of list) {
    if (!(f instanceof File) || f.size === 0) continue;
    if (out.length >= MAX_FILES) break;
    out.push({ filename: f.name || 'file', contentType: f.type || 'application/octet-stream', data: await f.arrayBuffer() });
  }
  return out;
}

export function tooLarge(files: FileInput[]): FileInput | undefined {
  return files.find((f) => f.data.byteLength > MAX_ATTACHMENT_BYTES);
}

/**
 * Streams an R2 object as a download. Always `attachment` and nosniff, so an
 * uploaded HTML/SVG file can never run in our origin.
 */
export function downloadResponse(obj: R2ObjectBody, filename: string, contentType: string): Response {
  const name = safeFilename(filename);
  const ascii = name.replace(/[^\x20-\x7e]/g, '_');
  return new Response(obj.body, {
    headers: {
      'Content-Type': safeContentType(contentType),
      'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      // Marker for the outer middleware in index.ts, which restores this CSP after secureHeaders.
      'X-FD-File': '1',
      'Cache-Control': 'private, no-store',
    },
  });
}

/** Raster images safe to show inline (never SVG: it can carry script). */
export const PREVIEWABLE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/** Inline image for thumbnails; still nosniff and sandboxed, private to the browser cache. */
export function previewResponse(obj: R2ObjectBody, contentType: string): Response {
  return new Response(obj.body, {
    headers: {
      'Content-Type': contentType,
      'Content-Disposition': 'inline',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      // Marker for the outer middleware in index.ts, which restores this CSP after secureHeaders.
      'X-FD-File': '1',
      'Cache-Control': 'private, max-age=3600',
    },
  });
}
