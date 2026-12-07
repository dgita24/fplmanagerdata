import { getOrSet } from '../../../lib/fpl/cache';
import {
  computeCacheKey,
  getTTLForPath,
  isPathAllowedForCache,
  getCurrentGWFromBootstrap,
} from '../../../lib/fpl/cachePolicy';

export const prerender = false;

const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const FPL_UPDATING_STATUS = new Set([502, 503]);

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithRetry(
  url: string,
  init: RequestInit,
  opts: { retries?: number; baseDelayMs?: number } = {}
): Promise<Response> {
  const retries = opts.retries ?? 2;
  const baseDelayMs = opts.baseDelayMs ?? 400;

  let attempt = 0;
  while (true) {
    const res = await fetch(url, init);

    if (!RETRY_STATUS.has(res.status) || attempt >= retries) {
      return res;
    }

    const jitter = Math.floor(Math.random() * 200);
    const delay = baseDelayMs * Math.pow(2, attempt) + jitter;
    await sleep(delay);
    attempt++;
  }
}

function pickEnv(ctx: any) {
  // Try every known place Astro/Cloudflare may expose env/bindings.
  const candidates: Array<{ name: string; env: any }> = [
    { name: 'platform.env', env: ctx?.platform?.env },
    { name: 'locals.runtime.env', env: ctx?.locals?.runtime?.env },
    { name: 'locals.env', env: ctx?.locals?.env },
    { name: 'runtime.env', env: ctx?.runtime?.env },
  ];

  for (const c of candidates) {
    if (c.env && typeof c.env === 'object') {
      return { env: c.env, source: c.name };
    }
  }
  return { env: undefined, source: 'none' };
}

export async function GET(ctx: any) {
  const { params, url } = ctx;
  const { path } = params;

  const fplPath = path || '';
  const target = `https://fantasy.premierleague.com/api/${fplPath}${url.search}`;

  const { env, source } = pickEnv(ctx);

  const markProxy = (res: Response) => {
    res.headers.set('X-FPL-Proxy', '1');
    res.headers.set('X-Env-Source', source);
    // Prove what keys exist (safe: only shows whether names exist, not secrets)
    res.headers.set('X-Env-Has', `FPL_CACHE=${env?.FPL_CACHE ? 'yes' : 'no'};FPL_CACHE_ENABLED=${env?.FPL_CACHE_ENABLED ? 'yes' : 'no'}`);
    return res;
  };

  const useCache = isPathAllowedForCache(fplPath);

  const fetcher = async (): Promise<Response> => {
    let res: Response;
    try {
      res = await fetchWithRetry(target, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
          "Accept": "application/json",
        },
      });
    } catch {
      return new Response(
        JSON.stringify({ fplUpdating: true, error: "FPL API is currently updating" }),
        { status: 503, headers: { "Content-Type": "application/json" } }
      );
    }

    if (!res.ok) {
      if (FPL_UPDATING_STATUS.has(res.status)) {
        return new Response(
          JSON.stringify({ fplUpdating: true, error: "FPL API is currently updating" }),
          { status: 503, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({ error: `FPL API error: ${res.status}` }),
        { status: res.status, headers: { "Content-Type": "application/json" } }
      );
    }

    const data = await res.json();
    return new Response(JSON.stringify(data), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
        "Pragma": "no-cache",
        "Expires": "0",
      },
    });
  };

  if (!useCache) {
    return markProxy(await fetcher());
  }

  if (fplPath.toLowerCase().trim() === 'bootstrap-static') {
    const res = await getOrSet(
      'fpl:bootstrap-static:current',
      300,
      fetcher,
      env
    );
    return markProxy(res);
  }

  // Determine the current GW and season dynamically before using the cache.
  let currentGW: number | null = null;
  let seasonKey: string | null = null;

  try {
    const bootstrapRes = await fetch('https://fantasy.premierleague.com/api/bootstrap-static/', {
      headers: { "User-Agent": "fpl-site/1.0", "Accept": "application/json" },
    });

    if (bootstrapRes.ok) {
      const bootstrap = await bootstrapRes.json();
      currentGW = getCurrentGWFromBootstrap(bootstrap);

      const firstEvent = Array.isArray(bootstrap?.events)
        ? bootstrap.events.find((event: any) => event?.id === 1)
        : null;
      const deadline = firstEvent?.deadline_time;

      if (typeof deadline === "string") {
        const year = deadline.slice(0, 4);
        if (/^\d{4}$/.test(year)) seasonKey = year;
      }
    }
  } catch {
    currentGW = null;
    seasonKey = null;
  }

  if (currentGW === null || seasonKey === null) {
    const res = await fetcher();
    res.headers.set('X-Cache-Status', 'BYPASS_NO_GW_OR_SEASON');
    return markProxy(res);
  }

  const cacheKey = `${computeCacheKey(fplPath, url.search)}:season:${seasonKey}`;
  const ttl = getTTLForPath(fplPath, url.search, currentGW);

  const res = await getOrSet(cacheKey, ttl, fetcher, env);
  return markProxy(res);
}

export async function OPTIONS() {
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": "86400",
      "X-FPL-Proxy": "1",
    },
  });
}
