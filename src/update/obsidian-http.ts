import { request } from 'node:https';
import {
  DEFAULT_HTTP_USER_AGENT,
  type HttpClient,
  type HttpGetOptions,
  type HttpResponse,
} from './types';

const DEFAULT_HTTP_TIMEOUT_MS = 30_000;
const DEFAULT_HTTP_MAX_BYTES = 8 * 1024 * 1024;

/** Adds a generic User-Agent only when the caller did not supply one. */
export function withDefaultHttpHeaders(
  headers?: Record<string, string>,
): Record<string, string> {
  const merged: Record<string, string> = { ...(headers ?? {}) };
  if (!Object.keys(merged).some((key) => key.toLowerCase() === 'user-agent')) {
    merged['User-Agent'] = DEFAULT_HTTP_USER_AGENT;
  }
  return merged;
}

function headerMap(headers: NodeJS.Dict<string | string[]>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === 'string') {
      result[key.toLowerCase()] = value;
    } else if (Array.isArray(value)) {
      result[key.toLowerCase()] = value.join(', ');
    }
  }
  return result;
}

/**
 * Desktop HTTP adapter built on Node HTTPS. Redirects are deliberately returned to the
 * updater instead of being followed here, so every redirect target can be approved first.
 */
export const obsidianHttpClient: HttpClient = {
  get(url: string, headers?: Record<string, string>, options?: HttpGetOptions): Promise<HttpResponse> {
    return new Promise<HttpResponse>((resolve, reject) => {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        reject(new Error(`无效的 URL：${url}`));
        return;
      }
      if (parsed.protocol !== 'https:') {
        reject(new Error(`仅允许 HTTPS 请求：${parsed.protocol}`));
        return;
      }

      const timeoutMs = options?.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
      const maxBytes = options?.maxBytes ?? DEFAULT_HTTP_MAX_BYTES;
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const finish = (action: () => void): void => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        action();
      };

      const req = request(
        parsed,
        { method: 'GET', headers: withDefaultHttpHeaders(headers) },
        (res) => {
          const chunks: Buffer[] = [];
          let total = 0;
          res.on('data', (chunk: Buffer) => {
            total += chunk.length;
            if (total > maxBytes) {
              res.destroy();
              req.destroy();
              finish(() =>
                reject(new Error(`响应超过大小上限（${maxBytes} 字节）。`)),
              );
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            finish(() =>
              resolve({
                status: res.statusCode ?? 0,
                headers: headerMap(res.headers),
                body: new Uint8Array(Buffer.concat(chunks)),
              }),
            );
          });
          res.on('error', (error) => {
            finish(() => reject(error));
          });
        },
      );

      timer = setTimeout(() => {
        req.destroy();
        finish(() => reject(new Error(`请求超时（${timeoutMs} 毫秒）。`)));
      }, timeoutMs);

      req.on('error', (error) => {
        finish(() => reject(error));
      });
      req.end();
    });
  },
};
