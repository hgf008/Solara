const DEFAULT_API_BASE_URL = "https://music-api.gdstudio.xyz/api.php";
const KUWO_HOST_PATTERN = /(^|\.)kuwo\.cn$/i;
const SAFE_RESPONSE_HEADERS = ["content-type", "cache-control", "accept-ranges", "content-length", "content-range", "etag", "last-modified", "expires"];

function createCorsHeaders(init?: Headers): Headers {
  const headers = new Headers();
  if (init) {
    for (const [key, value] of init.entries()) {
      if (SAFE_RESPONSE_HEADERS.includes(key.toLowerCase())) {
        headers.set(key, value);
      }
    }
  }
  if (!headers.has("Cache-Control")) {
    headers.set("Cache-Control", "no-store");
  }
  headers.set("Access-Control-Allow-Origin", "*");
  return headers;
}

function handleOptions(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET,HEAD,OPTIONS",
      "Access-Control-Allow-Headers": "*",
      "Access-Control-Max-Age": "86400",
    },
  });
}

function isAllowedKuwoHost(hostname: string): boolean {
  if (!hostname) return false;
  return KUWO_HOST_PATTERN.test(hostname);
}

function normalizeKuwoUrl(rawUrl: string): URL | null {
  try {
    const parsed = new URL(rawUrl);
    if (!isAllowedKuwoHost(parsed.hostname)) {
      return null;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    parsed.protocol = "http:";
    return parsed;
  } catch {
    return null;
  }
}

async function proxyKuwoAudio(targetUrl: string, request: Request): Promise<Response> {
  const normalized = normalizeKuwoUrl(targetUrl);
  if (!normalized) {
    return new Response("Invalid target", { status: 400 });
  }

  const init: RequestInit = {
    method: request.method,
    headers: {
      "User-Agent": request.headers.get("User-Agent") ?? "Mozilla/5.0",
      "Referer": "https://www.kuwo.cn/",
    },
  };

  const rangeHeader = request.headers.get("Range");
  if (rangeHeader) {
    (init.headers as Record<string, string>)["Range"] = rangeHeader;
  }

  const upstream = await fetch(normalized.toString(), init);
  const headers = createCorsHeaders(upstream.headers);
  if (!headers.has("Cache-Control")) {
    headers.set("Cache-Control", "public, max-age=3600");
  }

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}

async function proxyApiRequest(url: URL, request: Request, waitUntil?: (promise: Promise<any>) => void, apiBaseUrl: string = DEFAULT_API_BASE_URL): Promise<Response> {
  const cache = caches.default;
  
  // 构建缓存 Key（过滤掉随机签名 s 以及强制刷新标记 nocache，以便重试成功后能更新同一个缓存项）
  const cacheUrl = new URL(url.toString());
  cacheUrl.searchParams.delete("s");
  cacheUrl.searchParams.delete("nocache");
  
  const cacheKey = new Request(cacheUrl.toString(), {
    method: request.method,
    headers: request.headers
  });

  // 如果是 GET 请求且未指定 nocache 强制刷新，尝试命中缓存
  const bypassCache = url.searchParams.get("nocache") === "true";
  if (request.method === "GET" && !bypassCache) {
    try {
      const cachedResponse = await cache.match(cacheKey);
      if (cachedResponse) {
        console.log(`[Cache HIT] ${url.toString()}`);
        const response = new Response(cachedResponse.body, cachedResponse);
        response.headers.set("X-Cache-Status", "HIT");
        response.headers.set("Access-Control-Expose-Headers", "X-Cache-Status");
        return response;
      }
    } catch (err) {
      console.warn(`[Cache ERROR] ${url.toString()}`, err);
    }
  }

  console.log(`[Cache MISS] Fetching from upstream: ${url.toString()}`);

  const apiUrl = new URL(apiBaseUrl);
  url.searchParams.forEach((value, key) => {
    if (key === "target" || key === "callback" || key === "s" || key === "nocache") {
      return;
    }
    apiUrl.searchParams.set(key, value);
  });

  if (!apiUrl.searchParams.has("types")) {
    return new Response("Missing types", { status: 400 });
  }


  // ── 网易云官方接口直连（绕开 GD API 限流/宕机）──────────────────
  const jsonResponse = (data: any, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "public, max-age=300",
        "X-Cache-Status": "MISS",
        "Access-Control-Expose-Headers": "X-Cache-Status",
      },
    });
  const neteaseFetch = async (path: string) => {
    const res = await fetch(`https://interface.music.163.com${path}`, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Referer": "https://music.163.com/",
        "Accept": "application/json",
      },
    });
    if (!res.ok) throw new Error(`netease ${res.status}`);
    return res.json();
  };
  try {
    const reqTypes = apiUrl.searchParams.get("types");
    const reqId = apiUrl.searchParams.get("id") || "";
    if (reqTypes === "version") {
      return jsonResponse({ version: "proxy-v6", neteaseDirect: true });
    }
    if (reqTypes === "search") {
      const name = apiUrl.searchParams.get("name") || "";
      const count = Math.min(100, parseInt(apiUrl.searchParams.get("count") || "20", 10) || 20);
      const pages = Math.max(1, parseInt(apiUrl.searchParams.get("pages") || "1", 10) || 1);
      const data: any = await neteaseFetch(
        `/api/cloudsearch/pc?s=${encodeURIComponent(name)}&type=1&offset=${(pages - 1) * count}&limit=${count}`
      );
      const songs = data?.result?.songs || [];
      return jsonResponse(songs.map((song: any) => ({
        id: String(song.id),
        name: song.name,
        artist: (song.ar || []).map((a: any) => a.name),
        album: song.al?.name || "",
        pic_id: String(song.id),
        url_id: String(song.id),
        lyric_id: String(song.id),
        source: "netease",
        pic: song.al?.picUrl || "",
      })));
    }
    if (reqTypes === "url" && reqId) {
      const tryJson = async (fn: () => Promise<any>) => { try { return await fn(); } catch { return null; } };
      // 1) qjqq
      let data: any = await tryJson(async () => {
        const r = await fetch("https://metings.qjqq.cn/Song_V1", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "Mozilla/5.0" },
          body: `url=${encodeURIComponent(reqId)}&level=exhigh&type=json`,
        });
        return r.json();
      });
      if (data?.data?.url) return jsonResponse({ url: data.data.url, br: 320 });
      if (data?.url) return jsonResponse({ url: data.url, br: 320 });
      // 2) xinghai (with token retry)
      for (const host of ["https://yy.kxwa.top/lx/api/", "https://yy.zddyr.top/lx/api/"]) {
        const qs = `source=netease&songmid=${encodeURIComponent(reqId)}&quality=320k`;
        data = await tryJson(async () => (await fetch(`${host}?${qs}`, { headers: { "User-Agent": "Mozilla/5.0" } })).json());
        if (data?.code === 200 && (data.url || data.data?.url)) return jsonResponse({ url: data.url || data.data.url, br: 320 });
        const deviceId = "lx-" + Math.random().toString(36).slice(2, 10);
        const tok: any = await tryJson(async () => (await fetch(`${host}token.php?device_id=${deviceId}`, { headers: { "User-Agent": "lx-music", "X-Client": "LX-Music-Mobile" } })).json());
        const token = tok?.data?.token;
        if (token) {
          data = await tryJson(async () => (await fetch(`${host}?${qs}`, { headers: { "User-Agent": "Mozilla/5.0", "X-Token": token, "X-Client": "LX-Music-Mobile" } })).json());
          if (data?.code === 200 && (data.url || data.data?.url)) return jsonResponse({ url: data.url || data.data.url, br: 320 });
        }
      }
      // 3) lxmusicapi
      data = await tryJson(async () => (await fetch(`https://lxmusicapi.onrender.com/url/wy/${encodeURIComponent(reqId)}/320k`, { headers: { "X-Request-Key": "share-v3", "User-Agent": "lx-music-request/2.0" } })).json());
      if (data?.code === 0 && data?.url) return jsonResponse({ url: data.url, br: 320 });
      // 4) official outer link
      return jsonResponse({ url: `https://music.163.com/song/media/outer/url?id=${encodeURIComponent(reqId)}.mp3`, br: 128 });
    }
    if (reqTypes === "pic" && reqId) {
      const data: any = await neteaseFetch(
        `/api/song/detail/?id=${encodeURIComponent(reqId)}&ids=${encodeURIComponent(`[${reqId}]`)}`
      );
      const picUrl = data?.songs?.[0]?.album?.picUrl || "";
      if (picUrl) return jsonResponse({ url: picUrl });
    }
    if (reqTypes === "lyric" && reqId) {
      const data: any = await neteaseFetch(
        `/api/song/lyric?id=${encodeURIComponent(reqId)}&lv=1&kv=1&tv=-1`
      );
      return jsonResponse({
        lyric: data?.lrc?.lyric || "",
        tlyric: data?.tlyric?.lyric || "",
      });
    }
    if (reqTypes === "playlist" && reqId) {
      const data: any = await neteaseFetch(
        `/api/playlist/detail?id=${encodeURIComponent(reqId)}`
      );
      const tracks = data?.result?.tracks || [];
      return jsonResponse({
        playlist: {
          tracks: tracks.map((t: any) => ({
            id: t.id,
            name: t.name,
            ar: (t.artists || t.ar || []).map((a: any) => ({ name: a.name })),
            al: {
              name: t.album?.name || t.al?.name || "",
              picUrl: t.album?.picUrl || t.al?.picUrl || "",
              pic_str: String(t.id),
              pic: t.id,
            },
          })),
        },
      });
    }
  } catch (err: any) {
    return jsonResponse({ error: "netease-direct-failed", detail: String(err?.message || err), version: "proxy-v6" }, 502);
  }
  // ── 网易云直连结束，失败时走下面原 GD 逻辑 ───────────────────────

  // GD Studio API 目前只支持 netease / joox / bilibili，
  // kuwo、tencent 等旧源会直接返回 Unsupported source，导致前端提示搜索失败。
  // 统一映射到 netease，搜索结果的 id 与后续 url/pic/lyric 请求保持一致。
  const SUPPORTED_SOURCES = ["netease", "joox", "bilibili"];
  const requestedSource = (apiUrl.searchParams.get("source") || "").toLowerCase();
  if (requestedSource && !SUPPORTED_SOURCES.includes(requestedSource)) {
    apiUrl.searchParams.set("source", "netease");
  }

  const fetchUpstream = async (targetUrl: URL) => {
    const res = await fetch(targetUrl.toString(), {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Accept": "application/json, text/plain, */*",
        "Referer": "https://music.gdstudio.xyz/",
        "Accept-Language": "zh-CN,zh;q=0.9",
      },
    });
    return { res, text: await res.text() };
  };

  let { res: upstream, text: responseText } = await fetchUpstream(apiUrl);

  // 上游限流/故障（503）或返回 error 时，搜索自动回退到 netease 再试一次
  const upstreamFailed =
    upstream.status >= 500 ||
    responseText.includes('"error"') ||
    responseText.includes('"status":0');
  if (
    upstreamFailed &&
    apiUrl.searchParams.get("types") === "search" &&
    apiUrl.searchParams.get("source") !== "netease"
  ) {
    const fallbackUrl = new URL(apiUrl.toString());
    fallbackUrl.searchParams.set("source", "netease");
    const fallback = await fetchUpstream(fallbackUrl);
    if (fallback.res.status === 200 && !fallback.text.includes('"error"')) {
      upstream = fallback.res;
      responseText = fallback.text;
    }
  }
  const headers = createCorsHeaders(upstream.headers);
  if (!headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json; charset=utf-8");
  }

  headers.set("X-Cache-Status", "MISS");
  headers.set("Access-Control-Expose-Headers", "X-Cache-Status");

  // 判断是否应该缓存：必须是 200 状态，且内容不能是空数组或包含错误标识，且未指定强制刷新
  const isSearch = url.searchParams.get("types") === "search";
  const isEmptyResult = responseText.trim() === "[]";
  const isError = responseText.includes('"error"') || responseText.includes('"status":0');
  
  let shouldCache = upstream.status === 200 && request.method === "GET" && !isError && !bypassCache;
  
  // 如果是搜索请求且结果为空，通常是 API 繁忙或异常，不建议长缓存
  if (isSearch && isEmptyResult) {
    shouldCache = false;
  }

  if (shouldCache) {
    headers.set("Cache-Control", "public, s-maxage=300, max-age=300");
  } else {
    headers.set("Cache-Control", "no-store, no-cache, must-revalidate");
  }

  const response = new Response(responseText, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });

  // 写入缓存（不阻塞主流程）
  if (shouldCache && waitUntil) {
    waitUntil(cache.put(cacheKey, response.clone()));
    console.log(`[Cache PUT] Saved to cache: ${url.toString()}`);
  }

  return response;
}

export async function onRequest({ request, waitUntil, env }: { request: Request, waitUntil: (promise: Promise<any>) => void, env: any }): Promise<Response> {
  // 优先使用环境变量中配置的 API 地址，CF 部署未设置时 fallback 到默认节点
  const apiBaseUrl = (typeof env?.API_BASE_URL === "string" && env.API_BASE_URL) ? env.API_BASE_URL : DEFAULT_API_BASE_URL;
  if (request.method === "OPTIONS") {
    return handleOptions();
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405 });
  }

  const url = new URL(request.url);
  const target = url.searchParams.get("target");

  if (target) {
    return proxyKuwoAudio(target, request);
  }

  return proxyApiRequest(url, request, waitUntil, apiBaseUrl);
}
