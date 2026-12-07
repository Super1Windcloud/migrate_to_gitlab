import { setTimeout as delay } from 'node:timers/promises';

export class HttpError extends Error {
  constructor(service, method, pathname, status) {
    super(`${service} ${method} ${pathname} returned HTTP ${status}`);
    this.status = status;
  }
}

export function apiClient(service, base, authorization) {
  async function request(path, { method = 'GET', json, body, contentType, allow = [], timeout = 30000 } = {}) {
    const url = new URL(base + path);
    for (let attempt = 0; attempt < 4; attempt++) {
      let response;
      try {
        response = await fetch(url, {
          method,
          headers: {
            ...authorization,
            Accept: 'application/json',
            ...(json === undefined ? {} : { 'Content-Type': 'application/json' }),
            ...(contentType ? { 'Content-Type': contentType } : {}),
          },
          body: json === undefined ? body : JSON.stringify(json),
          redirect: 'error',
          signal: AbortSignal.timeout(timeout),
        });
      } catch (error) {
        if (method !== 'GET' || attempt === 3) throw new Error(`${service} ${method} ${url.pathname} failed: ${error.name}`);
        await delay(1000 * (attempt + 1));
        continue;
      }
      if (response.ok || allow.includes(response.status)) return response;
      const exhausted = response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0';
      const retryable = response.status === 429 || exhausted || (method === 'GET' && response.status >= 500);
      const reset = Number(response.headers.get('x-ratelimit-reset')) * 1000 - Date.now();
      const retryAfter = Number(response.headers.get('retry-after')) * 1000;
      const nextDelay = exhausted ? reset : retryAfter || 1000 * 2 ** attempt;
      await response.body?.cancel();
      if (!retryable || attempt === 3 || nextDelay > 120000) {
        throw new HttpError(service, method, url.pathname, response.status);
      }
      await delay(Math.max(1000, nextDelay));
    }
  }

  async function json(path, options) {
    const response = await request(path, options);
    if (response.status === 204) return null;
    return response.json();
  }

  async function list(path) {
    const result = [];
    for (let page = 1; page <= 200; page++) {
      const joiner = path.includes('?') ? '&' : '?';
      const response = await request(`${path}${joiner}per_page=100&page=${page}`);
      const values = await response.json();
      if (!Array.isArray(values)) throw new Error(`${service} returned an invalid collection for ${path}`);
      result.push(...values);
      const next = response.headers.get('x-next-page') || response.headers.get('link')?.includes('rel="next"');
      if (!next && values.length < 100) return result;
    }
    throw new Error(`${service} pagination exceeded 200 pages for ${path}`);
  }

  return { request, json, list };
}

export async function runPool(items, concurrency, operation) {
  let cursor = 0;
  const results = new Array(items.length);
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await operation(items[index]);
    }
  }));
  return results;
}
