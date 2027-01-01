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

async function proxyApiRequest(url: URL, request: Request, waitUntil?: (promise: Promise<any>) => void, apiBaseUrl: string = "https://example.com/"): Promise<Response> {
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
      return jsonResponse({ version: "proxy-v15", neteaseDirect: true });
    }
    if (reqTypes === "search") {
      const name = apiUrl.searchParams.get("name") || "";
      const count = Math.min(100, parseInt(apiUrl.searchParams.get("count") || "20", 10) || 20);
      const pages = Math.max(1, parseInt(apiUrl.searchParams.get("pages") || "1", 10) || 1);
      const src = (apiUrl.searchParams.get("source") || "netease").toLowerCase();
      if (src === "all") {
        const origin = url.origin;
        const fetchSrc = async (one: string) => {
          try {
            const r = await fetch(`${origin}/proxy?types=search&source=${one}&name=${encodeURIComponent(name)}&count=${count}&pages=${pages}&nocache=true`);
            const d: any = await r.json();
            return Array.isArray(d) ? d : [];
          } catch { return []; }
        };
        const [ne, kw, qq, kg, mg] = await Promise.all([fetchSrc("netease"), fetchSrc("kuwo"), fetchSrc("tencent"), fetchSrc("kugou"), fetchSrc("migu")]);
        const merged: any[] = [];
        const seen = new Set<string>();
        const norm = (t: string) => String(t || "").toLowerCase().replace(/[\s\u3000·.,，。!！?？\-—–()（）\[\]【】]/g, "");
        const push = (song: any) => {
          const key = norm(song.name) + "|" + norm((song.artist || []).join("/"));
          if (!song.name || seen.has(key)) return;
          seen.add(key);
          merged.push(song);
        };
        const maxLen = Math.max(ne.length, kw.length, qq.length, kg.length, mg.length);
        for (let i = 0; i < maxLen; i++) {
          if (ne[i]) push(ne[i]);
          if (kw[i]) push(kw[i]);
          if (qq[i]) push(qq[i]);
          if (kg[i]) push(kg[i]);
          if (mg[i]) push(mg[i]);
        }
        const kwNorm = norm(name);
        merged.sort((a, b) => {
          const score = (x: any) => {
            const t = norm(x.name) + norm((x.artist || []).join(""));
            if (norm(x.name) === kwNorm) return 0;
            if (kwNorm.includes(norm(x.name)) && norm(x.name)) return 1;
            if (t && kwNorm && (t.includes(kwNorm) || kwNorm.includes(t))) return 2;
            return 3;
          };
          return score(a) - score(b);
        });
        return jsonResponse(merged.slice(0, count * 2));
      }
      if (src === "kuwo") {
        const kwUrl = `https://search.kuwo.cn/r.s?client=kt&all=${encodeURIComponent(name)}&pn=${pages - 1}&rn=${count}&uid=794762570&ver=kwplayer_ar_9.2.2.1&vipver=1&show_copyright_off=1&newver=1&ft=music&cluster=0&strategy=2012&encoding=utf8&rformat=json&vermerge=1&mobi=1&issubtitle=1`;
        const data: any = await (await fetch(kwUrl, { headers: { "User-Agent": "Mozilla/5.0" } })).json();
        const list = data?.abslist || [];
        return jsonResponse(list.map((song: any) => {
          const rid = String(song.MUSICRID || "").replace("MUSIC_", "") || String(song.DC_TARGETID || "");
          const picShort = song.web_albumpic_short || "";
          return {
            id: rid, name: song.SONGNAME || song.NAME || "",
            artist: [song.ARTIST || ""], album: song.ALBUM || "",
            pic_id: picShort, url_id: rid, lyric_id: rid, source: "kuwo",
            pic: picShort ? `https://img1.kuwo.cn/star/albumcover/${picShort}` : "",
          };
        }));
      }
      if (src === "tencent" || src === "qq") {
        let list: any[] = [];
        try {
          const r = await fetch("https://u.y.qq.com/cgi-bin/musicu.fcg", {
            method: "POST",
            headers: { "Content-Type": "application/json", "User-Agent": "Mozilla/5.0", "Referer": "https://y.qq.com/" },
            body: JSON.stringify({ comm: { ct: 24, cv: 0 }, req: { method: "DoSearchForQQMusicDesktop", module: "music.search.SearchCgiService", param: { num_per_page: count, page_num: pages, query: name, search_type: 0 } } }),
          });
          const data: any = await r.json();
          list = data?.req?.data?.body?.song?.list || [];
          if (list.length) {
            return jsonResponse(list.map((song: any) => ({
              id: song.mid, name: song.name,
              artist: (song.singer || []).map((a: any) => a.name),
              album: song.album?.name || "",
              pic_id: song.album?.mid || "", url_id: song.mid, lyric_id: song.mid, source: "tencent",
              pic: song.album?.mid ? `https://y.gtimg.cn/music/photo_new/T002R300x300M000${song.album.mid}.jpg` : "",
            })));
          }
        } catch {}
        const sb: any = await (await fetch(`https://c.y.qq.com/splcloud/fcgi-bin/smartbox_new.fcg?key=${encodeURIComponent(name)}&format=json&g_tk=5381`, { headers: { "User-Agent": "Mozilla/5.0", "Referer": "https://y.qq.com/" } })).json();
        list = sb?.data?.song?.itemlist || [];
        return jsonResponse(list.map((song: any) => ({
          id: song.mid, name: song.name, artist: [song.singer || ""], album: "",
          pic_id: "", url_id: song.mid, lyric_id: song.mid, source: "tencent", pic: "",
        })));
      }
      if (src === "kugou" || src === "kg") {
        const d: any = await (await fetch(`https://mobiles.kugou.com/api/v3/search/song?format=json&keyword=${encodeURIComponent(name)}&page=${pages}&pagesize=${count}&showtype=1`, { headers: { "User-Agent": "Mozilla/5.0" } })).json();
        const list = d?.data?.info || [];
        return jsonResponse(list.map((song: any) => {
          const hash = song["320hash"] || song.hash || "";
          const id = hash + "_" + (song.album_id || "");
          return {
            id, name: song.songname || song.songname_original || "",
            artist: [song.singername || ""], album: song.album_name || "",
            pic_id: id, url_id: id, lyric_id: id, source: "kugou", pic: "",
          };
        }).filter((x: any) => x.name));
      }
      if (src === "migu" || src === "mg") {
        const d: any = await (await fetch(`https://app.u.nf.migu.cn/pc/resource/song/item/search/v1.0?text=${encodeURIComponent(name)}&pageNo=${pages}&pageSize=${count}`, { headers: { "User-Agent": "Mozilla/5.0", "Referer": "https://music.migu.cn/", "appid": "h5", "channel": "014X031", "platform": "H5" } })).json();
        const list = Array.isArray(d) ? d : (d?.data || []);
        return jsonResponse(list.map((song: any) => {
          const cid = song.copyrightId || song.ringCopyrightId || "";
          const id = cid + "_" + (song.contentId || "");
          const singers = song.singers || song.singerList || song.artists || [];
          return {
            id, name: song.songName || song.name || "",
            artist: Array.isArray(singers) ? singers.map((a: any) => a.name || a.singerName || a).filter(Boolean) : [song.singerName || ""],
            album: song.albumName || song.album?.name || "",
            pic_id: id, url_id: id, lyric_id: id, source: "migu",
            pic: song.img1 || song.img2 || song.picUrl || song.albumPic || "",
          };
        }).filter((x: any) => x.name));
      }
      const data: any = await neteaseFetch(
        `/api/cloudsearch/pc?s=${encodeURIComponent(name)}&type=1&offset=${(pages - 1) * count}&limit=${count}`
      );
      const songs = data?.result?.songs || [];
      return jsonResponse(songs.map((song: any) => ({
        id: String(song.id), name: song.name,
        artist: (song.ar || []).map((a: any) => a.name),
        album: song.al?.name || "",
        pic_id: String(song.id), url_id: String(song.id), lyric_id: String(song.id),
        source: "netease", pic: song.al?.picUrl || "",
      })));
    }
    if (reqTypes === "url" && reqId) {
      const src = (apiUrl.searchParams.get("source") || "netease").toLowerCase();
      const tryJson = async (fn: () => Promise<any>) => { try { return await fn(); } catch { return null; } };
      const shuffle = <T,>(arr: T[]): T[] => { const a=[...arr]; for(let i=a.length-1;i>0;i--){const j=Math.floor(Math.random()*(i+1)); [a[i],a[j]]=[a[j],a[i]];} return a; };
      const crossFallback = async (): Promise<Response | null> => {
        const songName = apiUrl.searchParams.get("name") || "";
        const songArtist = apiUrl.searchParams.get("artist") || "";
        if (!songName || apiUrl.searchParams.get("xfallback") === "0") return null;
        const norm = (t: string) => String(t || "").toLowerCase().replace(/[\s\u3000·.,，。!！?？\-—–()（）\[\]【】/]/g, "");
        const others = ["kuwo", "tencent", "kugou", "migu", "netease"].filter((x) => x !== src && !(src === "qq" && x === "tencent"));
        for (const other of shuffle(others)) {
          const list: any = await tryJson(async () => (await fetch(`${url.origin}/proxy?types=search&source=${other}&name=${encodeURIComponent(songName + " " + songArtist)}&count=10&pages=1&nocache=true`)).json());
          if (!Array.isArray(list)) continue;
          const hit = list.find((x: any) => norm(x.name) === norm(songName) && (!songArtist || (x.artist || []).some((a: string) => norm(a) && (norm(songArtist).includes(norm(a)) || norm(a).includes(norm(songArtist))))));
          if (!hit) continue;
          const d: any = await tryJson(async () => (await fetch(`${url.origin}/proxy?types=url&source=${other}&id=${encodeURIComponent(hit.id)}&xfallback=0&nocache=true`)).json());
          if (d?.url && !String(d.url).includes("music.163.com/song/media/outer")) return jsonResponse({ url: d.url, br: d.br || 320, via: other });
        }
        return null;
      };
      if (src === "kuwo" || src === "tencent" || src === "qq" || src === "kugou" || src === "kg" || src === "migu" || src === "mg") {
        const plat = src === "kuwo" ? "kw" : (src === "kugou" || src === "kg") ? "kg" : (src === "migu" || src === "mg") ? "mg" : "tx";
        const playId = reqId.split("_")[0];
        let d: any = await tryJson(async () => (await fetch(`https://lxmusicapi.onrender.com/url/${plat}/${encodeURIComponent(playId)}/320k`, { headers: { "X-Request-Key": "share-v3", "User-Agent": "lx-music-request/2.0" } })).json());
        if (d?.code === 0 && d?.url) return jsonResponse({ url: d.url, br: 320 });
        if (plat === "kw") {
          for (const host of shuffle(["https://yy.kxwa.top/lx/api/", "https://yy.zddyr.top/lx/api/"])) {
            const qs = `source=kw&songmid=${encodeURIComponent(reqId)}&quality=320k&name=&singer=&albumName=&interval=`;
            d = await tryJson(async () => (await fetch(`${host}?${qs}`, { headers: { "User-Agent": "Mozilla/5.0" } })).json());
            if (d?.code === 200 && (d.url || d.data?.url)) return jsonResponse({ url: d.url || d.data.url, br: 320 });
            const deviceId = "lx-" + Math.random().toString(36).slice(2, 10);
            const tok: any = await tryJson(async () => (await fetch(`${host}token.php?device_id=${deviceId}`, { headers: { "User-Agent": "lx-music", "X-Client": "LX-Music-Mobile" } })).json());
            if (tok?.data?.token) {
              d = await tryJson(async () => (await fetch(`${host}?${qs}`, { headers: { "User-Agent": "Mozilla/5.0", "X-Token": tok.data.token, "X-Client": "LX-Music-Mobile" } })).json());
              if (d?.code === 200 && (d.url || d.data?.url)) return jsonResponse({ url: d.url || d.data.url, br: 320 });
            }
          }
          d = await tryJson(async () => (await fetch(`https://www.kuwo.cn/api/v1/www/music/playUrl?mid=${encodeURIComponent(reqId)}&type=music&httpsStatus=1`, { headers: { "User-Agent": "Mozilla/5.0", "Referer": "https://www.kuwo.cn/" } })).json());
          if (d?.data?.url) return jsonResponse({ url: d.data.url, br: 128 });
          for (const host of shuffle(["https://nmobi.kuwo.cn", "https://mobi.kuwo.cn"])) {
            d = await tryJson(async () => (await fetch(`${host}/mobi.s?f=web&user=0&source=kwplayerhd_ar_1.1.4.5_tianbao_T1A_qirui.apk&type=convert_url_with_sign&rid=${encodeURIComponent(reqId)}&br=320kmp3`, { headers: { "User-Agent": "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36" } })).json());
            const u = d?.data?.url || d?.url || d?.data?.surl;
            if (u) return jsonResponse({ url: u, br: 320 });
          }
          const kwName = apiUrl.searchParams.get("name") || "";
          const kwArtist = apiUrl.searchParams.get("artist") || "";
          if (kwName) {
            d = await tryJson(async () => (await fetch(`https://oiapi.net/api/Kuwo?msg=${encodeURIComponent((kwName + " " + kwArtist).trim())}&n=1&br=5`, { headers: { "User-Agent": "Mozilla/5.0" } })).json());
            const u = d?.data?.url || d?.url;
            if (u && /^https?:\/\//.test(u)) return jsonResponse({ url: u, br: 320 });
          }
        } else if (plat === "tx") {
          const qqUrls = [
            `https://api.vkeys.cn/v2/music/tencent/geturl?mid=${encodeURIComponent(reqId)}&quality=8`,
            `https://api.vkeys.cn/music/tencent/song/link?mid=${encodeURIComponent(reqId)}&quality=8`,
            `https://cyapi.top/API/qq_music.php?apikey=1ffdf5733f5d538760e63d7e46ba17438d9f7b9dfc18c51be1109386fd74c3a1&type=json&mid=${encodeURIComponent(reqId)}`,
            `https://api-v2.yuafeng.cn/API/qqmusic.php?type=HQ&mid=${encodeURIComponent(reqId)}&apikey=3ff23523e47465224a3f48579acf41f241540ce04b6cc0b94164f37a5b6299d5`,
            `http://103.79.184.97/api/music/url?source=tx&songId=${encodeURIComponent(reqId)}&quality=320k&key=6C1F-53W0-GRKI-EVFG`,
          ];
          for (const qqUrl of shuffle(qqUrls)) {
            d = await tryJson(async () => (await fetch(qqUrl, { headers: { "User-Agent": "Mozilla/5.0", "X-Card-Key": "6C1F-53W0-GRKI-EVFG" } })).json());
            const u = (typeof d?.data === "string" ? d.data : "") || d?.url || d?.data?.url || d?.data?.music || d?.music;
            if (u && /^https?:\/\//.test(u)) return jsonResponse({ url: u, br: 320 });
          }
        }
        if (plat === "kg") {
          d = await tryJson(async () => (await fetch(`http://103.79.184.97/api/music/url?source=kg&songId=${encodeURIComponent(playId)}&quality=320k&key=6C1F-53W0-GRKI-EVFG`, { headers: { "User-Agent": "Mozilla/5.0", "X-Card-Key": "6C1F-53W0-GRKI-EVFG" } })).json());
          const hu = d?.url || d?.data?.url;
          if (hu) return jsonResponse({ url: hu, br: 320 });
          const albumId = reqId.split("_")[1] || "";
          d = await tryJson(async () => (await fetch(`https://wwwapi.kugou.com/yy/index.php?r=play/getdata&hash=${encodeURIComponent(playId)}&album_id=${encodeURIComponent(albumId)}`, { headers: { "User-Agent": "Mozilla/5.0", "Referer": "https://www.kugou.com/", "Cookie": "kg_mid=a3001cca17c3b3b76e49b97da09132d4" } })).json());
          if (d?.data?.play_url) return jsonResponse({ url: d.data.play_url, br: 128 });
        }
        if (plat === "mg") {
          const contentId = reqId.split("_")[1] || "";
          for (const tone of ["HQ", "PQ"]) {
            d = await tryJson(async () => (await fetch(`https://app.c.nf.migu.cn/MIGUM3.0/strategy/pc/listen/v1.0?resourceType=2&copyrightId=${encodeURIComponent(playId)}&contentId=${encodeURIComponent(contentId)}&toneFlag=${tone}`, { headers: { "User-Agent": "Mozilla/5.0", "Referer": "https://music.migu.cn/", "appid": "h5", "channel": "014X031", "platform": "H5" } })).json());
            const u = d?.data?.url || d?.url;
            if (u) return jsonResponse({ url: u, br: tone === "HQ" ? 320 : 128 });
          }
        }
        return (await crossFallback()) || jsonResponse({ url: "", br: 0 }, 502);
      }
      const wyQjqq = async (): Promise<Response | null> => {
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
              return null;
      };
      const wyXinghai = async (): Promise<Response | null> => {
      let data: any;
// 2) xinghai (with token retry)
      for (const host of shuffle(["https://yy.kxwa.top/lx/api/", "https://yy.zddyr.top/lx/api/"])) {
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
              return null;
      };
      const wyLx = async (): Promise<Response | null> => {
      let data: any;
// 3) lxmusicapi
      data = await tryJson(async () => (await fetch(`https://lxmusicapi.onrender.com/url/wy/${encodeURIComponent(reqId)}/320k`, { headers: { "X-Request-Key": "share-v3", "User-Agent": "lx-music-request/2.0" } })).json());
      if (data?.code === 0 && data?.url) return jsonResponse({ url: data.url, br: 320 });
        return null;
      };
      for (const fn of shuffle([wyQjqq, wyXinghai, wyLx])) { const r = await fn(); if (r) return r; }
      // 4) cross-platform fallback, then official outer link
      const cross = await crossFallback();
      if (cross) return cross;
      return jsonResponse({ url: `https://music.163.com/song/media/outer/url?id=${encodeURIComponent(reqId)}.mp3`, br: 128 });
    }
    if (reqTypes === "pic" && reqId) {
      const picSrc = (apiUrl.searchParams.get("source") || "").toLowerCase();
      if (picSrc === "kuwo") return jsonResponse({ url: `https://img1.kuwo.cn/star/albumcover/${reqId}` });
      if (picSrc === "kugou" || picSrc === "migu") return jsonResponse({ url: "" });
      if (picSrc === "tencent" || picSrc === "qq") return jsonResponse({ url: `https://y.gtimg.cn/music/photo_new/T002R300x300M000${reqId}.jpg` });
      const data: any = await neteaseFetch(
        `/api/song/detail/?id=${encodeURIComponent(reqId)}&ids=${encodeURIComponent(`[${reqId}]`)}`
      );
      const picUrl = data?.songs?.[0]?.album?.picUrl || "";
      if (picUrl) return jsonResponse({ url: picUrl });
    }
    if (reqTypes === "lyric" && reqId) {
      const lyrSrc = (apiUrl.searchParams.get("source") || "").toLowerCase();
      if (lyrSrc === "kuwo") {
        const d: any = await (await fetch(`https://m.kuwo.cn/newh5/singles/songinfoandlrc?musicId=${encodeURIComponent(reqId)}`, { headers: { "User-Agent": "Mozilla/5.0" } })).json();
        const lines = (d?.data?.lrclist || []).map((l: any) => {
          const t = parseFloat(l.time || "0");
          const mm = String(Math.floor(t / 60)).padStart(2, "0");
          const ss = (t % 60).toFixed(2).padStart(5, "0");
          return `[${mm}:${ss}]${l.lineLyric || ""}`;
        });
        return jsonResponse({ lyric: lines.join("\n"), tlyric: "" });
      }
      if (lyrSrc === "tencent" || lyrSrc === "qq") {
        const d: any = await (await fetch(`https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=${encodeURIComponent(reqId)}&format=json&nobase64=1&g_tk=5381`, { headers: { "User-Agent": "Mozilla/5.0", "Referer": "https://y.qq.com/portal/player.html" } })).json();
        return jsonResponse({ lyric: d?.lyric || "", tlyric: d?.trans || "" });
      }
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
    return jsonResponse({ error: "netease-direct-failed", detail: String(err?.message || err), version: "proxy-v15" }, 502);
  }
  return jsonResponse({ error: "unsupported types", version: "proxy-v15" }, 400);
}

export async function onRequest({ request, waitUntil, env }: { request: Request, waitUntil: (promise: Promise<any>) => void, env: any }): Promise<Response> {
  // 优先使用环境变量中配置的 API 地址，CF 部署未设置时 fallback 到默认节点
  const apiBaseUrl = "https://example.com/";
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
