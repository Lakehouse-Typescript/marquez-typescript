import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { brotliDecompress } from 'node:zlib';

export interface WebUiOptions {
  /** Search with the search index of the server instead of by name. The default is `false`. */
  readonly advancedSearch?: boolean | undefined;
}

/** Answers a request for a page or a file of the web UI. A request for anything else gives `undefined`. */
export type WebUi = (request: Request) => Promise<Response | undefined>;

// The larger files are in the package with Brotli compression.
const FOLDER = new URL('../web/', import.meta.url);
const TYPES: Readonly<Record<string, string>> = {
  html: 'text/html;charset=utf-8',
  js: 'text/javascript;charset=utf-8',
  png: 'image/png',
  svg: 'image/svg+xml',
  ttf: 'font/ttf',
  txt: 'text/plain;charset=utf-8',
};
const decompress = promisify(brotliDecompress);

interface Asset {
  readonly type: string;
  readonly etag: string;
  readonly packed: boolean;
  readonly bytes: Uint8Array<ArrayBuffer>;
}

async function readAsset(name: string): Promise<Asset | undefined> {
  const type = TYPES[name.slice(name.lastIndexOf('.') + 1)];
  if (type === undefined || !/^(?:fonts\/)?[\w-]+(?:\.[\w-]+)+$/.test(name)) return undefined;
  for (const packed of [false, true]) {
    try {
      const bytes = new Uint8Array(await readFile(new URL(packed ? `${name}.br` : name, FOLDER)));
      return { type, packed, bytes, etag: `"${createHash('sha256').update(bytes).digest('base64url').slice(0, 22)}"` };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return undefined;
}

/**
 * The web UI of Marquez.
 *
 * ```ts
 * const ui = webUi();
 * await serve(async (request) => (await ui(request)) ?? marquez.fetch(request));
 * ```
 */
export function webUi({ advancedSearch = false }: WebUiOptions = {}): WebUi {
  const assets = new Map<string, Promise<Asset | undefined>>();
  const find = (name: string): Promise<Asset | undefined> => {
    let asset = assets.get(name);
    if (!asset) {
      asset = readAsset(name);
      // Only files that exist are remembered.
      assets.set(name, asset);
      void asset.then((found) => found ?? assets.delete(name), () => assets.delete(name));
    }
    return asset;
  };
  const page = async (): Promise<Asset | undefined> => {
    const asset = await find('index.html');
    if (!asset || !advancedSearch) return asset;
    const html = new TextDecoder().decode(asset.bytes).replace('MARQUEZ_ADVANCED_SEARCH = false', 'MARQUEZ_ADVANCED_SEARCH = true');
    return { ...asset, bytes: new TextEncoder().encode(html), etag: asset.etag.replace(/"$/, '-search"') };
  };
  return async (request) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return undefined;
    const { pathname } = new URL(request.url);
    if (/^\/(?:api|v2beta)\/|^\/(?:metrics|graphql-playground)\/?$/.test(pathname)) return undefined;
    // Every other path is a page of the UI, which reads the path itself.
    const file = pathname === '/' ? undefined : await find(pathname.slice(1));
    const asset = file ?? (/\.\w+$/.test(pathname) && !request.headers.get('Accept')?.includes('text/html') ? undefined : await page());
    if (!asset) return undefined;
    const headers: Record<string, string> = { 'Content-Type': asset.type, ETag: asset.etag, 'Cache-Control': 'no-cache' };
    if (asset.packed) headers['Vary'] = 'Accept-Encoding';
    if (request.headers.get('If-None-Match')?.split(/\s*,\s*/).some((tag) => tag.replace(/^W\//, '') === asset.etag)) {
      return new Response(null, { status: 304, headers });
    }
    if (!asset.packed) return new Response(request.method === 'HEAD' ? null : asset.bytes, { headers });
    if (/\bbr\b/.test(request.headers.get('Accept-Encoding') ?? '')) headers['Content-Encoding'] = 'br';
    if (request.method === 'HEAD') return new Response(null, { headers });
    return new Response(headers['Content-Encoding'] ? asset.bytes : new Uint8Array(await decompress(asset.bytes)), { headers });
  };
}
