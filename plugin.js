// Kino plugin: Deportes en Vivo — RBLive (partidos) + AK47 Sports (canales) en un solo plugin.
//
// RBLive:  tokens sfver → match/live (protobuf) → partidos por deporte. Reproducción: resolve DIRECTO
//   (match/detail → /api/stream/detail → token ROT47 → .m3u8); si falla, kino.browser.capture (WebView).
// AK47:    Firebase Remote Config (host en tiempo real) → sports.txt (AES-128-CBC) → categorías M3U/custom →
//   fuentes HLS o DASH + ClearKey. La clave AES va sellada en el manifest (secrets.aesKey); el IV es público.
// Cada fuente falla por separado: si una cae, la otra sigue funcionando.

const DATA_EU = "https://apis-data-defra10.tcpwe138stya.ru";
const DATA_US = "https://apis-data10.tcpwe138stya.ru";
const DIGIT   = "snd";

const H_DATA = {
  "Origin":  "https://www.rbtvplus18.website",
  "Referer": "https://www.rbtvplus18.website/es",
  "User-Agent": "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
};

// Headers de la app nativa (rbapp) para el resolve directo vía API (sin WebView). El servidor
// apis-data no pide firma; sólo este UA con formato rbapp/… y un origin/referer cualquiera.
const RB_HDRS = {
  "User-Agent": "rbapp/--dg-snd-app-324/3.0.324/android_31_12/Android/America_Bogota/es",
  "Origin":  "https://www.rbtv77.com",
  "Referer": "https://www.rbtv77.com/",
};
// Headers para reproducir el .m3u8 directo. El CDN (fhlsport…) acepta cualquier referer; xiaolin.live
// es el que la app inyecta a los segmentos (STINJ en Firebase), así que lo usamos por si acaso.
// CLAVE: "Accept-Encoding: identity" — el CDN entrega el .m3u8 con Content-Encoding: gzip y el
// DataSource de ExoPlayer/Media3 NO lo descomprime, así que ve bytes gzip crudos y falla con
// "Input does not start with #EXTM3U". Pidiendo identity, el servidor lo manda en texto plano.
const STREAM_HDRS = {
  "User-Agent": "Mozilla/5.0 (Linux; Android 12; Redmi Note 9 Pro) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  "Referer": "https://xiaolin.live/",
  "Origin":  "https://xiaolin.live",
  "Accept-Encoding": "identity",
};

// ─── Base64 (sin btoa — QuickJS puede no tenerlo) ───────────────────────────

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

// Decodifica base64 (std o url-safe) a Uint8Array. kino.fetch devuelve el
// cuerpo con r.base64(); no existe r.arrayBuffer() en el sandbox de Kino.
function unbase64(str) {
  const s = String(str).replace(/-/g, "+").replace(/_/g, "/").replace(/[^A-Za-z0-9+/]/g, "");
  const out = [];
  for (let i = 0; i < s.length; i += 4) {
    const a = B64.indexOf(s[i]), b = B64.indexOf(s[i+1]);
    const c = s[i+2] ? B64.indexOf(s[i+2]) : -1;
    const d = s[i+3] ? B64.indexOf(s[i+3]) : -1;
    out.push((a << 2) | (b >> 4));
    if (c >= 0) out.push(((b & 15) << 4) | (c >> 2));
    if (d >= 0) out.push(((c & 3) << 6) | d);
  }
  return new Uint8Array(out);
}

/** Cuerpo de una respuesta kino.fetch como Uint8Array. */
function bodyBytes(r) {
  return unbase64(r.base64());
}

// ─── Protobuf helpers ────────────────────────────────────────────────────────

function varint(buf, pos) {
  let v = 0, s = 0;
  while (pos < buf.length) {
    const b = buf[pos++];
    v |= (b & 0x7f) << s;
    s += 7;
    if (!(b & 0x80)) break;
  }
  return { v, pos };
}

/** Parser plano: devuelve {fieldNum: [valores]} para un bloque protobuf. */
function parseFlat(buf) {
  const out = {};
  let pos = 0;
  while (pos < buf.length) {
    const { v: tag, pos: p1 } = varint(buf, pos);
    pos = p1;
    if (!tag) break;
    const fn = tag >> 3;
    const wt = tag & 7;
    let val;
    if (wt === 0) {
      const r = varint(buf, pos); val = r.v; pos = r.pos;
    } else if (wt === 1) {
      val = buf.slice(pos, pos + 8); pos += 8;
    } else if (wt === 2) {
      const r = varint(buf, pos); pos = r.pos;
      val = buf.slice(pos, pos + r.v); pos += r.v;
    } else if (wt === 5) {
      val = buf.slice(pos, pos + 4); pos += 4;
    } else break;
    (out[fn] || (out[fn] = [])).push(val);
  }
  return out;
}

function bytes2str(b) {
  try {
    let s = "";
    for (let i = 0; i < b.length; i++) {
      const c = b[i];
      if (c < 128) s += String.fromCharCode(c);
      else if ((c & 0xe0) === 0xc0 && i+1 < b.length) { s += String.fromCharCode(((c & 0x1f) << 6) | (b[++i] & 0x3f)); }
      else if ((c & 0xf0) === 0xe0 && i+2 < b.length) { s += String.fromCharCode(((c & 0x0f) << 12) | ((b[++i] & 0x3f) << 6) | (b[++i] & 0x3f)); }
      else s += "?";
    }
    return s;
  } catch { return ""; }
}

/** Verificar que PBResponse.code == 200 y devolver field[10] (data). */
function pbData(raw) {
  if (!raw || raw.length < 4) return null;
  const top = parseFlat(raw);
  const code = (top[2] || [])[0];
  // En éxito el campo 2 (code) se omite; sólo descartar si viene un code de error explícito.
  if (code !== undefined && code !== 200 && code !== 0) {
    kino.log(`[rblive] pb code=${code} msg=${bytes2str((top[3]||[])[0]||new Uint8Array())}`);
    return null;
  }
  return (top[10] || [])[0] || null;
}

// ─── Tokens sfver ────────────────────────────────────────────────────────────
// Mapa endpoint_id → path (IDs decimales del APK: ApiConstants.smali)
const EP_MAP = {
  100: "/api/match/live", 101: "/api/match/schedule", 190: "/api/match/count",
  102: "/api/match/detail", 103: "/api/match/event",   104: "/api/match/statistic",
  105: "/api/match/trend",  106: "/api/match/lineup",  107: "/api/match/analysis",
  200: "/api/league/detail", 210: "/api/league/season/list",
  220: "/api/league/match/list", 230: "/api/league/team/total/list",
  231: "/api/league/player/total/list", 240: "/api/league/team/standing/list",
};

function parseBsTokens(raw) {
  const tokens = {};
  const top = parseFlat(raw);
  const data = (top[10] || [])[0];
  if (!(data instanceof Uint8Array)) return tokens;
  // data = { 1: [ {1: epId, 2: sig}, ... ] }
  const df = parseFlat(data);
  for (const entryBuf of (df[1] || [])) {
    if (!(entryBuf instanceof Uint8Array)) continue;
    const ef = parseFlat(entryBuf);
    const epId = (ef[1] || [])[0];
    const sigBuf = (ef[2] || [])[0];
    if (epId !== undefined && sigBuf instanceof Uint8Array) {
      const path = EP_MAP[epId] || `ep_${epId}`;
      tokens[path] = bytes2str(sigBuf);
    }
  }
  return tokens;
}

async function fetchTokens() {
  const tokens = {};
  for (const [group, sportType] of [["home", 0], ["match", 1]]) {
    const url = `${DATA_EU}/api/common/bs/${group}?sportType=${sportType}`;
    const r = await kino.fetch(url, { headers: H_DATA });
    if (!r.ok) { kino.log(`[rblive] bs/${group} ${r.status}`); continue; }
    const raw = bodyBytes(r);
    Object.assign(tokens, parseBsTokens(raw));
  }
  return tokens;
}

// ─── Match/live → lista de canales ──────────────────────────────────────────

// PBSportType → segmento de URL del sitio (del enum del APK).
const SPORT_SEG = {
  1: "football", 2: "basketball", 3: "tennis", 4: "baseball", 6: "cricket",
  7: "moto", 8: "rugby", 9: "american-football", 10: "aussie-rules", 11: "hockey",
  12: "badminton", 13: "volleyball", 14: "fighting", 15: "cycling", 16: "handball",
  17: "golf", 18: "darts", 19: "athletics",
};
function sportSegment(sport) { return SPORT_SEG[sport] || "football"; }

// Inverso de SPORT_SEG: segmento de URL → PBSportType (para recuperar el deporte desde el ref en resolve).
const SEG_SPORT = {};
for (const k in SPORT_SEG) SEG_SPORT[SPORT_SEG[k]] = Number(k);

function subStr(sub, field) {
  const v = (sub[field] || [])[0];
  return v instanceof Uint8Array ? bytes2str(v) : "";
}

/** Primera URL http(s) dentro de un sub-mensaje protobuf (recursivo). */
function firstHttp(buf, depth) {
  if (!(buf instanceof Uint8Array) || (depth || 0) > 3) return "";
  const sub = parseFlat(buf);
  for (const vals of Object.values(sub)) {
    for (const v of vals) {
      if (v instanceof Uint8Array) {
        const s = bytes2str(v);
        // quitar el sufijo de redimensión del CDN (…png!w80) para tener resolución completa
        if (s.startsWith("http")) return s.split(/[\s"']/)[0].replace(/!.*$/, "");
        const deep = firstHttp(v, (depth || 0) + 1);
        if (deep) return deep;
      }
    }
  }
  return "";
}

/** URL de la página del partido en el sitio (el WebView la reproduce). */
function matchWatchUrl(m) {
  const seg    = sportSegment(m.sport);
  const league = m.leagueSlug || "live";
  const teams  = m.teamsSlug || "match";
  return `https://www.rbtvplus18.website/es/${seg}/${league}-${m.matchId}/${teams}.html`;
}

/** Extrae entradas de match/live: {matchId, sport, title, teamsSlug, leagueSlug} */
function parseLive(data) {
  const matches = [];
  const seen = new Set();

  function walk(buf, depth) {
    if (depth > 6) return;
    const f = parseFlat(buf);
    const mId   = (f[1] || [])[0];
    const sport = (f[2] || [])[0];
    const isMatch = typeof mId === "number" && mId >= 2_000_000 && mId <= 5_500_000 &&
                    typeof sport === "number" && sport >= 1 && sport <= 90 && f[30];

    if (isMatch && !seen.has(mId)) {
      seen.add(mId);
      // título: el sub-mensaje f30 con s2 = "Equipo A vs Equipo B"
      let title = "";
      for (const x of (f[30] || [])) {
        if (!(x instanceof Uint8Array)) continue;
        const t = subStr(parseFlat(x), 2);
        if (t && t.includes(" vs ")) { title = t; break; }
        if (t && !title) title = t;
      }
      // slug: cualquier sub-campo con s20 (equipos) y s21 (liga)
      let teamsSlug = "", leagueSlug = "";
      for (const vals of Object.values(f)) {
        for (const x of vals) {
          if (!(x instanceof Uint8Array) || x.length < 8) continue;
          const sub = parseFlat(x);
          const s20 = subStr(sub, 20);
          if (s20 && /^[a-z0-9-]+$/.test(s20)) { teamsSlug = s20; leagueSlug = subStr(sub, 21); }
        }
      }
      // logos de los equipos: campo 4 de cada PBDataTeam (f30[i].10). Vienen con el host viejo
      // (tcrbg61levl.cfd, NXDOMAIN); teamLogo() lo cambia por el host actual.
      const teamLogos = [];
      for (const x of (f[30] || [])) {
        if (!(x instanceof Uint8Array)) continue;
        const tf = parseFlat(x);
        const tv = tf[10] && tf[10][0] instanceof Uint8Array ? parseFlat(tf[10][0]) : null;
        if (!tv) continue;
        const lg = tv[4] && tv[4][0] instanceof Uint8Array ? bytes2str(tv[4][0]) : "";
        teamLogos.push(lg);
      }
      matches.push({ matchId: mId, sport, title, teamsSlug, leagueSlug, homeLogo: teamLogos[0] || "", awayLogo: teamLogos[1] || "" });
    }

    for (const vals of Object.values(f)) {
      for (const v of vals) {
        if (v instanceof Uint8Array && v.length > 4) walk(v, depth + 1);
      }
    }
  }

  walk(data, 0);
  return matches;
}

function sportLabel(sport) {
  return { 1:"⚽", 2:"🏀", 3:"🎾", 4:"⚾", 6:"🏏", 7:"🏍", 8:"🏉", 9:"🏈", 10:"🏉",
           11:"🏒", 12:"🏸", 13:"🏐", 14:"🥊", 15:"🚴", 16:"🤾", 17:"⛳", 18:"🎯", 19:"🏃" }[sport] || "🔴";
}

const SPORT_NAME = {
  1:"Fútbol", 2:"Basketball", 3:"Tenis", 4:"Béisbol", 6:"Cricket", 7:"Motor",
  8:"Rugby", 9:"Fútbol Americano", 10:"Fútbol Australiano", 11:"Hockey",
  12:"Bádminton", 13:"Voleibol", 14:"Combate", 15:"Ciclismo", 16:"Balonmano",
  17:"Golf", 18:"Dardos", 19:"Atletismo",
};
function sportName(sport) { return SPORT_NAME[sport] || "Otros"; }
function sportCat(sport) { return SPORT_NAME[sport] ? String(sport) : "otros"; }

// Color por deporte para la tarjeta genérica (los logos reales viven en un CDN que no resuelve).
const SPORT_COLOR = {
  1:"16a34a", 2:"ea580c", 3:"65a30d", 4:"dc2626", 6:"0891b2", 7:"7c3aed",
  8:"b45309", 9:"9333ea", 10:"a16207", 11:"2563eb", 12:"db2777", 13:"0d9488",
  14:"be123c", 15:"0284c7", 16:"ca8a04", 17:"15803d", 18:"78350f", 19:"4f46e5",
};
/** Acorta un texto con … para que el placeholder lo muestre grande y parejo. */
function shortText(str, max) {
  str = String(str).trim();
  return str.length > max ? str.slice(0, max - 1).trim() + "…" : str;
}

const LOGO_HOST = "https://logos1.tcpwe138stya.ru";
/**
 * Corrige la URL del logo del equipo: el protobuf trae el host viejo (tcrbg61levl.cfd, que ya no
 * resuelve). Se reemplaza por el host actual (LOGO_HOST) y se quita el sufijo de resize (!w80)
 * para traer el logo a resolución completa. La ruta (/aelogo/... o /linlogo/...) se conserva.
 */
function teamLogo(raw) {
  const m = String(raw || "").match(/https?:\/\/[^/]+(\/[^\s"']+)/);
  return m ? LOGO_HOST + m[1].replace(/!.*$/, "") : "";
}

/** Placa de color con el título (cuando el equipo no tiene logo real). */
function placaTitulo(m) {
  const bg = SPORT_COLOR[m.sport] || "334155";
  const raw = m.title || sportName(m.sport);
  const vs = raw.split(/\s+vs\s+/i);
  const text = vs.length === 2
    ? `${shortText(vs[0], 16)}\nvs\n${shortText(vs[1], 16)}`
    : shortText(raw, 22);
  return `https://placehold.co/400x600/${bg}/ffffff/png?text=${encodeURIComponent(text)}`;
}

/**
 * Imagen de tarjeta: el logo real del equipo local, encajado con su proporción (sin estirarlo a 2:3)
 * sobre un fondo del color del deporte, vía el proxy de imágenes images.weserv.nl. Si el equipo no
 * tiene logo, una placa de color con el título del partido.
 */
function matchImage(m) {
  const bg = SPORT_COLOR[m.sport] || "334155";
  const home = teamLogo(m.homeLogo);
  if (home) {
    const src = "ssl:" + home.replace(/^https?:\/\//, "");
    return `https://images.weserv.nl/?url=${encodeURIComponent(src)}&w=400&h=600&fit=contain&cbg=${bg}&pad=24`;
  }
  return placaTitulo(m);
}


// ─── RBLive: partidos ────────────────────────────────────────────────────────
const MATCHES_CACHE_KEY = "matches-cache";
const MATCHES_TTL = 60 * 1000; // 60s: suaviza las múltiples llamadas (una por categoría) y refresca al rotar

/**
 * Descarga y parsea los partidos en vivo, con caché corta en kino.storage.
 * Kino llama liveCategories + liveChannels (una por categoría) casi a la vez: la caché
 * evita N peticiones a match/live (y el 429). Al expirar, un fetch nuevo trae los partidos rotados.
 * force=true ignora la caché (para el refresco manual).
 */
async function fetchMatches(force) {
  if (!force) {
    try {
      const cached = kino.storage.get(MATCHES_CACHE_KEY);
      if (cached) { const arr = JSON.parse(cached); if (Array.isArray(arr)) return arr; }
    } catch {}
  }
  const tokens = await fetchTokens();
  const tokenLive = tokens["/api/match/live"];
  if (!tokenLive) throw kino.error("unavailable", "no sfver token for match/live");

  const url = `${DATA_EU}/sfver${tokenLive}/api/match/live?sportType=0&language=4&stream=true`;
  const r = await kino.fetch(url, { headers: H_DATA });
  if (!r.ok) throw kino.error("unavailable", `match/live ${r.status}`);

  const data = pbData(bodyBytes(r));
  if (!data) throw kino.error("unavailable", "match/live response invalid");

  const matches = parseLive(data);
  kino.log(`[rblive] ${matches.length} matches en vivo (force=${!!force})`);
  try { kino.storage.set(MATCHES_CACHE_KEY, JSON.stringify(matches), { ttlMs: MATCHES_TTL }); } catch {}
  return matches;
}

function matchToItem(m) {
  const icon  = sportLabel(m.sport);
  const title = m.title || `Match ${m.matchId}`;
  return {
    id:         `m${m.matchId}`,
    ref:        matchWatchUrl(m),
    title:      `${icon} ${title}`,
    categoryId: sportCat(m.sport),
    logo:       matchImage(m),
  };
}

// ─── Resolve directo (sin WebView) ───────────────────────────────────────────

/** ROT47 sobre bytes: descifra el token del stream en /api/stream/detail. Es su propia inversa. */
function rot47Bytes(b) {
  let o = "";
  for (let i = 0; i < b.length; i++) {
    const x = b[i];
    o += (x >= 33 && x <= 126) ? String.fromCharCode(33 + (x - 33 + 47) % 94) : String.fromCharCode(x);
  }
  return o;
}

/**
 * resolveDirect(watchUrl): replica el flujo nativo de la app (hallado por MITM) para el .m3u8 en
 * ~1-2 s, sin WebView. matchId y deporte salen del propio ref. Pasos:
 *  1. match/detail(matchId, sportType) [sfver] → canales con streamId (f1) y siteType (f9).
 *  2. /api/stream/detail(…, siteType, continent, country, digit) → protobuf con el token ROT47.
 *  3. ROT47(body) → el .m3u8 (host fhlsport…). Va por apis-data, NO por el muro "oklp" de /channel/detail.
 * Devuelve {url, mime, headers} o null si algo falla (entonces resolve cae al WebView).
 */
let RB_NO_CHANNELS = false;   // resolveDirect lo activa cuando match/detail no trae ningún canal

async function resolveDirect(watchUrl) {
  const mid = (watchUrl.match(/-(\d{6,8})\//) || [])[1];
  const seg = (watchUrl.match(/\/es\/([a-z-]+)\//) || [])[1];
  const sport = SEG_SPORT[seg];
  if (!mid || !sport) { kino.log(`[rblive] directo: no pude extraer matchId/sport de ${watchUrl}`); return null; }

  const tokens = await fetchTokens();
  const mdTok = tokens["/api/match/detail"];
  if (!mdTok) { kino.log("[rblive] directo: sin token match/detail"); return null; }

  // geo (continent/country): el stream/detail los exige; fallback SA/CO.
  let cont = "SA", ctry = "CO";
  try {
    const ui = await kino.fetch(`${DATA_EU}/api/user/info`, { headers: RB_HDRS });
    if (ui.ok) {
      const uf = parseFlat(pbData(bodyBytes(ui)) || new Uint8Array());
      const c2 = (uf[2] || [])[0], c3 = (uf[3] || [])[0];
      if (c2 instanceof Uint8Array) ctry = bytes2str(c2) || ctry;
      if (c3 instanceof Uint8Array) cont = bytes2str(c3) || cont;
    }
  } catch {}

  // match/detail → canales (streamId + siteType)
  const md = await kino.fetch(`${DATA_EU}/sfver${mdTok}/api/match/detail?matchId=${mid}&sportType=${sport}&language=4&stream=true`, { headers: RB_HDRS });
  if (!md.ok) { kino.log(`[rblive] directo: match/detail ${md.status}`); return null; }
  const detail = pbData(bodyBytes(md));
  if (!detail) { kino.log("[rblive] directo: match/detail sin data"); return null; }

  const chans = [];
  const top = parseFlat(detail);
  for (const key in top) {
    if (key === "1") continue;
    for (const v of top[key]) {
      if (!(v instanceof Uint8Array)) continue;
      const f = parseFlat(v);
      const sid = (f[1] || [])[0];
      const site = (f[9] || [])[0];
      if (typeof sid === "number" && sid > 100000 && typeof site === "number") {
        chans.push({ sid, site, name: subStr(f, 3) });
      }
    }
  }
  kino.log(`[rblive] directo: m${mid} sport=${sport} geo=${cont}/${ctry} → ${chans.length} canales`);
  if (!chans.length) { RB_NO_CHANNELS = true; return null; }   // la API no tiene señal para este partido

  // probar cada canal hasta obtener un .m3u8
  for (const ch of chans) {
    const url = `${DATA_EU}/api/stream/detail?matchId=${mid}&sportType=${sport}&streamId=${ch.sid}&siteType=${ch.site}&continent=${cont}&country=${ctry}&digit=${DIGIT}`;
    const r = await kino.fetch(url, { headers: RB_HDRS });
    if (!r.ok) { kino.log(`[rblive] directo: stream/detail ${ch.sid} ${r.status}`); continue; }
    const dec = rot47Bytes(bodyBytes(r));
    const m = dec.match(/https?:\/\/[^\s"'\x00-\x1f]+?\.m3u8(?:\?[^\s"'\x00-\x1f]*)?/);
    if (m) {
      if (!(await segmentsWork(m[0], STREAM_HDRS))) { kino.log(`[rblive] directo: canal '${ch.name}' con segmentos rotos, pruebo otro`); continue; }
      kino.log(`[rblive] directo OK canal '${ch.name}' → ${m[0].slice(0, 110)}`);
      return { url: m[0], mime: "application/x-mpegURL", headers: STREAM_HDRS };
    }
  }
  kino.log("[rblive] directo: ningún canal dio m3u8");
  return null;
}

/**
 * resolve(ref): primero intenta el resolve DIRECTO (API nativa, ~1-2 s). Si no da stream,
 * cae a kino.browser.capture: abre la página del partido en un WebView real, que ejecuta su
 * propio JS (tokens sfver, firma, el check anti-bot "oklp"), y captura el .m3u8 con sus headers.
 * ref = URL de la página del partido (ver matchWatchUrl).
 */
/** ¿Se puede bajar el primer segmento del .m3u8? El CDN a veces entrega playlists cuyos segmentos redirigen en bucle. */
async function segmentsWork(url, headers) {
  try {
    let base = url;
    let text = "";
    for (let hop = 0; hop < 2; hop++) {
      const r = await kino.fetch(base, { headers: headers || {} });
      if (!r.ok) return false;
      text = r.text();
      const line = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l && l[0] !== "#");
      if (!line) return false;
      const next = /^https?:\/\//i.test(line) ? line
        : line[0] === "/" ? base.replace(/^(https?:\/\/[^/]+).*$/i, "$1") + line
        : base.replace(/[?#].*$/, "").replace(/[^/]*$/, "") + line;
      if (/\.m3u8(\?|$)/i.test(line)) { base = next; continue; }
      const s = await kino.fetch(next, { headers: headers || {} });
      return !!s.ok;
    }
    return false;
  } catch (e) {
    kino.log(`[rblive] segmentsWork: ${String(e).slice(0, 100)}`);
    return false;
  }
}

async function resolveRb(ref) {
  const watchUrl = String(ref);
  RB_NO_CHANNELS = false;
  if (!/^https:\/\//.test(watchUrl)) throw kino.error("not_found", "invalid ref");

  kino.log(`[rblive] resolve ${watchUrl}`);

  // 1) Resolve directo (rápido). Ante cualquier fallo, cae al WebView.
  try {
    const direct = await resolveDirect(watchUrl);
    if (direct) {
      return direct;
    }
  } catch (e) {
    kino.log(`[rblive] directo excepción: ${String(e).slice(0, 120)}`);
  }

  // 2) Fallback: WebView. Hasta 2 intentos: algunos partidos cargan la página pero disparan el .m3u8 tarde
  // (justo al límite del timeout). Sólo se reintenta si la página se movió (redirección o
  // varias peticiones) pero no alcanzó a soltar el stream; un partido realmente fuera de
  // línea no da señales y no vale la pena hacer esperar otros 24 s al usuario.
  // Si la API dijo "0 canales", el WebView casi nunca encuentra nada: un solo intento corto (falla en ~10 s, no en ~50 s).
  const maxAttempts = RB_NO_CHANNELS ? 1 : 2;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // sin "match": usa el patrón de medios por defecto (m3u8, mpd, mp4, /hls/…) para no perder nada.
    const opts = { timeoutMs: RB_NO_CHANNELS ? 10000 : 24000 };
    if (kino.browser.captureAll) { opts.captureAll = true; opts.returnCookiesOnTimeout = true; }
    const cap = await kino.browser.capture(watchUrl, opts) || {};

    const media = cap.media || [];
    const reqs  = cap.requests || [];
    kino.log(`[rblive] cap#${attempt} finalUrl=${cap.finalUrl} media=${media.length} reqs=${reqs.length} timedOut=${cap.timedOut}`);
    media.slice(0, 5).forEach((m, i) => kino.log(`[rblive]  media[${i}] mime=${m.mime} ${String(m.url).slice(0, 120)}`));

    const hls = media.find((m) => /\.m3u8/i.test(m.url)) || media[0];
    if (hls) {
      kino.log(`[rblive] OK (intento ${attempt}) ${String(hls.url).slice(0, 120)}`);
      return {
        url:  hls.url,
        mime: hls.mime || "application/x-mpegURL",
        headers: hls.headers || {},
      };
    }

    // Solo cuenta como "avanzó" si la página hizo peticiones de verdad; un simple cambio de dominio no basta.
    const movedOn = reqs.length > 3;
    if (attempt === 1 && cap.timedOut && movedOn) {
      kino.log(`[rblive] reintento: la página cargó pero el stream no disparó a tiempo`);
      continue;
    }
    reqs.slice(0, 10).forEach((r, i) => kino.log(`[rblive]  req[${i}] ${String(r.url).slice(0, 120)}`));
    break;
  }

  throw kino.error("unavailable", "Este partido no tiene transmisión disponible todavía. Prueba con otro o vuelve cuando empiece.");
}

// ─── AK47: canales ───────────────────────────────────────────────────────────
const RC_URL = "https://firebaseremoteconfig.googleapis.com/v1/projects/987682933046/namespaces/firebase:fetch";
const RC_KEY = "AIzaSyCOhPo6X5o8517oC_tFtH_L8ka3ElacTu0";
const RC_APP_ID = "1:987682933046:android:b0d2f52255416b34cb0b97";
const RC_PKG = "app.aksports.live";
const DEFAULT_HOST = "https://alexander-4n8.pages.dev/";
const AES_IV = "k5K4nN7oU8hL6l19";
const LAST_HOST_KEY = "ak47-last-host";
const IID_KEY = "ak47-iid";
const H_API = { "User-Agent": "okhttp/4.12.0" };

const HOST_MEMO_MS = 30 * 1000;     // varias llamadas seguidas (categorías + canales) comparten una consulta
const CH_TTL = 2 * 60 * 1000;
const PROBE_BATCH = 30;             // categorías que se sondean por llamada (límite: 60 peticiones/llamada)
const CH_CACHE = new Map();
let CATS_MEMO = null;

// ─── Utilidades ──────────────────────────────────────────────────────────────

function hash(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

/** Corre fn sobre items con n en paralelo; un fallo deja null en esa posición. */
async function pool(items, n, fn) {
  const out = new Array(items.length).fill(null);
  let i = 0;
  const worker = async () => {
    while (i < items.length) {
      const k = i++;
      try { out[k] = await fn(items[k]); } catch (e) { out[k] = null; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return out;
}

function normHost(u) {
  const s = String(u || "").trim();
  if (!/^https:\/\/[^/\s]+/i.test(s)) return "";
  return s.endsWith("/") ? s : s + "/";
}

/** Un elemento puede venir como objeto o como JSON dentro de un string, a veces bajo una clave ({cat:"…"}). */
function unwrap(x, key) {
  let v = x;
  if (v && typeof v === "object" && key && v[key] !== undefined) v = v[key];
  if (typeof v === "string") { try { v = JSON.parse(v); } catch (e) { return null; } }
  return v && typeof v === "object" && !Array.isArray(v) ? v : null;
}

function aes(text) {
  const t = String(text || "").trim();
  if (!t || t[0] === "<") return null;                 // la página "Welcome" de pages.dev = el archivo ya no existe
  if (t[0] === "[" || t[0] === "{") return t;
  try {
    return kino.crypto.decrypt("aes-128-cbc", {
      key: kino.secret("aesKey"),
      iv: AES_IV, ivEncoding: "utf8",
      data: t, inputEncoding: "base64",
      outputEncoding: "utf8",
    });
  } catch (e) { return null; }
}

async function apiText(url) {
  const r = await kino.fetch(url, { headers: H_API });
  if (!r.ok) { kino.log(`[ak47] ${r.status} ${url.slice(0, 90)}`); return null; }
  return r.text();
}

async function apiJson(url) {
  const t = await apiText(url);
  if (t == null) return null;
  const d = aes(t);
  if (d == null) return null;
  try { return JSON.parse(d); } catch (e) { return null; }
}

// ─── Remote Config (host en tiempo real) ─────────────────────────────────────

function installId() {
  try { const v = kino.storage.get(IID_KEY); if (v) return v; } catch (e) {}
  const abc = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_";
  let id = "c";
  for (let i = 0; i < 21; i++) id += abc[Math.floor(Math.random() * abc.length)];
  try { kino.storage.set(IID_KEY, id); } catch (e) {}
  return id;
}

async function remoteHost() {
  try {
    const r = await kino.fetch(RC_URL, {
      method: "POST",
      headers: { "X-Goog-Api-Key": RC_KEY, "X-Android-Package": RC_PKG, "Content-Type": "application/json" },
      body: JSON.stringify({
        appId: RC_APP_ID, appInstanceId: installId(), appInstanceIdToken: "",
        sdkVersion: "22.0.0", languageCode: "en-US", platformVersion: "33", timeZone: "UTC", packageName: RC_PKG,
      }),
    });
    if (!r.ok) { kino.log(`[ak47] remote config ${r.status}`); return ""; }
    const e = (JSON.parse(r.text()) || {}).entries || {};
    return normHost(e.api_url || e.api_host);
  } catch (e) {
    kino.log(`[ak47] remote config error: ${String(e).slice(0, 100)}`);
    return "";
  }
}

// ─── Categorías y canales ────────────────────────────────────────────────────

async function loadCategories(force) {
  if (!force && CATS_MEMO && Date.now() - CATS_MEMO.at < HOST_MEMO_MS) return CATS_MEMO;

  const cands = [];
  const rc = await remoteHost();
  if (rc) cands.push(rc);
  try { const l = normHost(kino.storage.get(LAST_HOST_KEY)); if (l && !cands.includes(l)) cands.push(l); } catch (e) {}
  if (!cands.includes(DEFAULT_HOST)) cands.push(DEFAULT_HOST);

  for (const host of cands) {
    const arr = await apiJson(host + "sports.txt");
    if (!Array.isArray(arr) || !arr.length) { kino.log(`[ak47] sports.txt no disponible en ${host}`); continue; }
    const seen = new Set();
    const cats = [];
    for (const x of arr) {
      const c = unwrap(x, "cat");
      if (!c || c.visible === false || !c.name || !c.api) continue;
      const type = String(c.type || "custom");
      const api = String(c.api);
      const k = type + "|" + api;
      if (seen.has(k)) continue;
      seen.add(k);
      cats.push({ id: "c" + hash(k), name: String(c.name).trim(), type, api });
    }
    if (!cats.length) continue;
    try { kino.storage.set(LAST_HOST_KEY, host); } catch (e) {}
    kino.log(`[ak47] host=${host} categorías=${cats.length}`);
    CATS_MEMO = { at: Date.now(), host, cats };
    return CATS_MEMO;
  }
  throw kino.error("unavailable", "No se pudo leer la lista de AK47 Sports (¿cambió el servidor?)");
}

/** "kid:key" (32 hex cada uno, varios separados por coma) → { kid: key } o null. */
function clearKeys(s) {
  const keys = {};
  let n = 0;
  for (const part of String(s || "").split(",")) {
    const m = part.trim().match(/^([0-9a-f]{32}):([0-9a-f]{32})$/i);
    if (m) { keys[m[1].toLowerCase()] = m[2].toLowerCase(); n++; }
  }
  return n ? keys : null;
}

/** "url|user-agent=…&referer=…" → { url, headers }. */
function parseLink(raw) {
  const s = String(raw || "").replace(/[\\\]"]/g, "").trim();
  const i = s.indexOf("|");
  const url = (i < 0 ? s : s.slice(0, i)).trim();
  const headers = {};
  if (i >= 0) {
    const names = { "user-agent": "User-Agent", referer: "Referer", referrer: "Referer", origin: "Origin", cookie: "Cookie" };
    for (const part of s.slice(i + 1).split(/[&|]/)) {
      const j = part.indexOf("=");
      if (j < 1) continue;
      const name = names[part.slice(0, j).trim().toLowerCase()];
      if (name) headers[name] = part.slice(j + 1).trim();
    }
  }
  return { url, headers };
}

function streamRef(s) {
  const hasH = s.headers && Object.keys(s.headers).length;
  if (!hasH && !s.keys) return s.url;
  return "ak47://U/" + encodeURIComponent(JSON.stringify({ u: s.url, h: s.headers || {}, k: s.keys || null }));
}

function parseM3u(text) {
  const out = [];
  let cur = null;
  for (const raw of String(text).split(/\r?\n/)) {
    const l = raw.trim();
    if (!l) continue;
    if (l.startsWith("#EXTINF")) {
      const c = l.indexOf(",", Math.max(l.lastIndexOf('"'), 0));
      const name = c >= 0 ? l.slice(c + 1).trim() : "";
      cur = {
        name: name || (l.match(/tvg-name="([^"]*)"/) || [])[1] || "",
        logo: (l.match(/tvg-logo="([^"]*)"/) || [])[1] || "",
        headers: {}, keys: null,
      };
    } else if (cur && l.startsWith("#EXTVLCOPT:")) {
      const m = l.slice(11), j = m.indexOf("=");
      if (j > 0) {
        const k = m.slice(0, j).toLowerCase(), v = m.slice(j + 1);
        if (k === "http-user-agent") cur.headers["User-Agent"] = v;
        else if (k === "http-referrer" || k === "http-referer") cur.headers.Referer = v;
        else if (k === "http-origin") cur.headers.Origin = v;
      }
    } else if (cur && l.startsWith("#KODIPROP:")) {
      const m = l.slice(10);
      if (m.startsWith("inputstream.adaptive.license_key=")) cur.keys = clearKeys(m.slice(33));
    } else if (l[0] === "#") {
      continue;
    } else if (cur) {
      const p = parseLink(l);
      if (/^https:\/\//i.test(p.url)) {
        out.push({
          name: cur.name || p.url,
          logo: cur.logo,
          ref: streamRef({ url: p.url, headers: Object.assign({}, cur.headers, p.headers), keys: cur.keys }),
        });
      }
      cur = null;
      if (out.length >= 6000) break;
    }
  }
  return out;
}

/** Canales de una categoría ([{name, logo, ref}]); null si la petición falló (no se cachea). */
async function loadChannels(host, cat) {
  const key = host + cat.id;
  const hit = CH_CACHE.get(key);
  if (hit && Date.now() - hit.at < CH_TTL) return hit.list;
  let list = [];
  try {
    if (cat.type === "m3u") {
      if (!/^https:\/\//i.test(cat.api)) return [];
      const t = await apiText(cat.api);
      if (t == null) return null;
      list = parseM3u(t);
    } else {
      const arr = await apiJson(host + cat.api.replace(/^\/+/, ""));
      if (arr === null) { CH_CACHE.set(key, { at: Date.now(), list: [] }); return []; }
      if (Array.isArray(arr)) {
        for (const x of arr) {
          const c = unwrap(x, "channel");
          if (!c || c.visible === false || !c.name || !/^[A-Za-z0-9_\/.\-]+$/.test(String(c.links || ""))) continue;
          list.push({ name: String(c.name).trim(), logo: String(c.logo || ""), ref: "ak47://L/" + c.links });
        }
      }
    }
  } catch (e) {
    kino.log(`[ak47] ${cat.name}: ${String(e).slice(0, 100)}`);
    return null;
  }
  CH_CACHE.set(key, { at: Date.now(), list });
  return list;
}

function toItem(ch, cat) {
  return { id: "k" + hash(ch.ref), ref: ch.ref, title: ch.name, logo: ch.logo, cat: cat.id, catName: cat.name };
}

/** Sondea categorías [from, from+count) y devuelve las que tienen canales. */
async function probe(host, cats, from, count) {
  const batch = aliveCats(cats).slice(from, from + count);
  const lists = await pool(batch, 6, (c) => loadChannels(host, c));
  const found = [];
  const dead = [];
  batch.forEach((c, i) => {
    if (lists[i] && lists[i].length) found.push({ cat: c, list: lists[i] });
    else if (lists[i]) dead.push(c.id);                 // lista vacía o archivo inexistente (null = fallo de red: no se marca)
  });
  markDead(dead);
  return found;
}

// Categorías muertas (el servidor devuelve la página "Welcome" o una lista vacía): hoy 97 de 120. Se recuerdan 6 h para no
// volver a pedirlas en cada apertura y dejar presupuesto de peticiones a las que sí tienen canales.
const DEAD_KEY = "ak47-dead";
const DEAD_TTL = 6 * 60 * 60 * 1000;

function deadMap() {
  try {
    const o = JSON.parse(kino.storage.get(DEAD_KEY) || "{}");
    const now = Date.now();
    const out = {};
    for (const k in o) if (now - o[k] < DEAD_TTL) out[k] = o[k];
    return out;
  } catch (e) { return {}; }
}

function markDead(ids) {
  if (!ids.length) return;
  const m = deadMap();
  const now = Date.now();
  ids.forEach((id) => { m[id] = now; });
  try { kino.storage.set(DEAD_KEY, JSON.stringify(m)); } catch (e) {}
}

function aliveCats(cats) {
  const m = deadMap();
  return cats.filter((c) => !m[c.id]);
}

function itemsOf(found, seen) {
  const items = [];
  for (const { cat, list } of found) {
    for (const ch of list) {
      const it = toItem(ch, cat);
      if (seen.has(it.id + "|" + cat.id)) continue;
      seen.add(it.id + "|" + cat.id);
      items.push(it);
    }
  }
  return items;
}

// ─── Resolve ─────────────────────────────────────────────────────────────────

function mimeOf(url) {
  if (/\.mpd(\?|$)/i.test(url)) return "application/dash+xml";
  if (/\.(ts|mts)(\?|$)/i.test(url)) return "video/mp2t";
  if (/\.mp4(\?|$)/i.test(url)) return "video/mp4";
  return "application/x-mpegURL";
}

function finish(s) {
  const out = { url: s.url, mime: mimeOf(s.url) };
  if (s.headers && Object.keys(s.headers).length) out.headers = s.headers;
  if (s.keys) out.drm = { type: "clearkey", keys: s.keys };
  return out;
}

/** ¿Responde el manifiesto? Solo se comprueba .m3u8/.mpd (pequeños); lo demás se da por bueno. */
async function alive(url, headers) {
  if (!/\.(m3u8|mpd)(\?|$)/i.test(url)) return true;
  try {
    const r = await kino.fetch(url, { headers: headers || {} });
    return !!r.ok;
  } catch (e) { return false; }
}

async function resolveLinks(path) {
  if (!/^[A-Za-z0-9_\/.\-]+$/.test(path)) throw kino.error("not_found", "ref inválido");
  const { host } = await loadCategories();
  const arr = await apiJson(host + path);
  if (!Array.isArray(arr) || !arr.length) throw kino.error("unavailable", "Este canal no tiene señal disponible ahora.");

  let tried = 0;
  for (const x of arr) {
    if (tried >= 6) break;
    const o = unwrap(x, "");
    if (!o || !o.link) continue;
    const p = parseLink(o.link);
    if (!/^https:\/\//i.test(p.url)) continue;
    const keys = clearKeys(o.api);
    let url = p.url;
    if (!keys && /^https:\/\//i.test(String(o.api || ""))) {
      try {
        const t = ((await apiText(o.api)) || "").trim();
        if (/^https:\/\/\S+$/.test(t)) url = t;
      } catch (e) {}
    }
    tried++;
    if (await alive(url, p.headers)) {
      kino.log(`[ak47] resolve OK '${String(o.name || "").trim()}' ${keys ? "(clearkey) " : ""}${url.slice(0, 100)}`);
      return finish({ url, headers: p.headers, keys });
    }
    kino.log(`[ak47] fuente caída '${String(o.name || "").trim()}'`);
  }
  throw kino.error("unavailable", "Este canal no tiene transmisión disponible ahora. Prueba con otro.");
}

// ─── Exports ─────────────────────────────────────────────────────────────────

const isRbCat = (id) => /^\d+$/.test(String(id)) || id === "otros";

async function rbSafe(fn, what) {
  try { return await fn(); } catch (e) { kino.log(`[deportes] ${what}: ${String(e && e.message || e).slice(0, 120)}`); return null; }
}

/** home(): fila de partidos (RBLive) + fila de canales (AK47). Si una fuente cae, queda la otra. */
export async function home() {
  const [matches, ak] = await Promise.all([
    rbSafe(() => fetchMatches(), "rb home"),
    rbSafe(async () => {
      const { host, cats } = await loadCategories();
      return probe(host, cats, 0, PROBE_BATCH);
    }, "ak home"),
  ]);
  const rows = [];
  if (matches && matches.length) {
    rows.push({
      id: "live-matches",
      title: "⚽ Partidos en vivo",
      items: matches.slice(0, 60).map((m) => {
        const it = matchToItem(m);
        return { id: it.id, ref: it.ref, title: it.title, kind: "live", ...(it.logo ? { poster: it.logo } : {}) };
      }),
    });
  }
  const items = [];
  const ids = new Set();
  for (const { cat, list } of ak || []) {
    for (const ch of list.slice(0, 30)) {
      const it = toItem(ch, cat);
      if (ids.has(it.id)) continue;
      ids.add(it.id);
      items.push(it);
    }
  }
  if (items.length) {
    rows.push({
      id: "live-channels",
      title: "📺 Canales en vivo",
      items: items.slice(0, 60).map((it) => ({
        id: it.id, ref: it.ref, title: it.title, kind: "live",
        ...(it.logo ? { poster: it.logo } : {}),
      })),
    });
  }
  if (!rows.length) throw kino.error("unavailable", "no hay partidos ni canales disponibles ahora");
  return rows;
}

/** liveCategories(): un deporte por cada tipo de partido en vivo + las categorías de canales con señal. */
export async function liveCategories() {
  const [matches, ak] = await Promise.all([
    rbSafe(() => fetchMatches(), "rb cats"),
    rbSafe(async () => {
      const { host, cats } = await loadCategories();
      return probe(host, cats, 0, PROBE_BATCH);
    }, "ak cats"),
  ]);
  const out = [];
  const seen = new Set();
  for (const m of matches || []) {
    const id = sportCat(m.sport);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, title: `${sportLabel(m.sport)} ${sportName(m.sport)}`, genre: "deportes" });
  }
  for (const { cat } of ak || []) out.push({ id: cat.id, title: `📺 ${cat.name}`, genre: "deportes" });
  return out.length ? out : [{ id: "otros", title: "Deportes", genre: "deportes" }];
}

/** liveChannels({categoryId}): partidos (deporte) o canales (categoría AK47) según el id. */
export async function liveChannels(arg) {
  const categoryId = arg && arg.categoryId;
  if (!categoryId || isRbCat(categoryId)) {
    const matches = (await fetchMatches()) || [];
    const list = categoryId ? matches.filter((m) => sportCat(m.sport) === categoryId) : matches;
    return { items: list.slice(0, 200).map(matchToItem), next: null };
  }
  const { host, cats } = await loadCategories();
  const cat = cats.find((c) => c.id === categoryId);
  if (!cat) return { items: [], next: null };
  const list = (await loadChannels(host, cat)) || [];
  return {
    items: list.slice(0, 400).map((ch) => {
      const it = toItem(ch, cat);
      return { id: it.id, ref: it.ref, title: it.title, kind: "live", categoryId: cat.id, ...(it.logo ? { poster: it.logo } : {}) };
    }),
    next: null,
  };
}

// ─── Resolve ─────────────────────────────────────────────────────────────────

const RB_WATCH = /^https:\/\/www\.rbtvplus18\.website\//;

export async function resolve(ref) {
  const r = String(ref);
  if (RB_WATCH.test(r)) return resolveRb(r);
  kino.log(`[ak47] resolve ${r.slice(0, 120)}`);
  if (r.startsWith("ak47://L/")) return resolveLinks(r.slice(9));
  if (r.startsWith("ak47://U/")) {
    let o;
    try { o = JSON.parse(decodeURIComponent(r.slice(9))); } catch (e) { throw kino.error("not_found", "ref inválido"); }
    if (!o || !/^https:\/\//i.test(String(o.u || ""))) throw kino.error("not_found", "ref inválido");
    return finish({ url: o.u, headers: o.h || {}, keys: o.k || null });
  }
  if (/^https:\/\//i.test(r)) return finish({ url: r, headers: {}, keys: null });
  throw kino.error("not_found", "ref inválido");
}

// ─── Pantalla propia: tabs (Todos · deportes de RBLive · categorías de AK47) + buscador + botón ───
//
// Kino limita el state de la pantalla a 64 KB, así que se guarda compacto:
//   rb  = partidos  [título, ref sin prefijo, logo local, logo visita, deporte]
//   mix = unos pocos canales de cada categoría AK47 [título, ref, logo, idCategoría]
//   cur = canales de la pestaña AK47 elegida (se cargan al tocarla)

const STATE_MAX = 54000;
const MIX_PER_CAT = 6;
const CUR_BYTES = 18000;            // presupuesto del estado para la página visible: se llena por tamaño, nunca se recorta
const PAGE = 100;                    // canales por página en una pestaña de AK47 (el resto se alcanza con Anterior / Siguiente)
const RB_MAX = 90;
const RB_PREFIX = "https://www.rbtvplus18.website/es/";

const pk = (ref) => (ref.startsWith("ak47://L/") ? "~" + ref.slice(9) : ref);
const upk = (r) => (r[0] === "~" ? "ak47://L/" + r.slice(1) : r);
const pack = (ch, catId) => [ch.name, pk(ch.ref), ch.logo || "", catId];
const logoTail = (raw) => teamLogo(raw).slice(LOGO_HOST.length);

function packMatch(m) {
  const ref = matchWatchUrl(m);
  return [m.title || `Match ${m.matchId}`, ref.startsWith(RB_PREFIX) ? ref.slice(RB_PREFIX.length) : ref,
    logoTail(m.homeLogo), logoTail(m.awayLogo), m.sport];
}

function addMix(st, found) {
  for (const { cat, list } of found) {
    st.tabs.push([cat.id, cat.name, cat.type, cat.api]);
    for (const ch of list.slice(0, MIX_PER_CAT)) st.mix.push(pack(ch, cat.id));
  }
}

function fit(st) {
  let n = JSON.stringify(st).length;
  // Se recorta primero lo que no es la página visible (res, mix, rb) y solo al final la lista actual.
  while (n > STATE_MAX) {
    const k = ["res", "mix", "rb"].find((x) => st[x] && st[x].length > 10);
    if (!k) break;                                        // la página visible (cur) no se recorta: se arma ya dentro de su presupuesto
    st[k].length = Math.max(10, Math.floor(st[k].length * 0.8));
    n = JSON.stringify(st).length;
  }
  return st;
}

async function loadRb(force) {
  const matches = await rbSafe(() => fetchMatches(force), "rb screen");
  return (matches || []).slice(0, RB_MAX).map(packMatch);
}

async function loadScreen(prev) {
  const [rb, ak] = await Promise.all([
    loadRb(true),
    rbSafe(async () => {
      const { host, cats } = await loadCategories(true);
      const alive = aliveCats(cats);
      return { host, cats: alive, found: await probe(host, alive, 0, PROBE_BATCH) };
    }, "ak screen"),
  ]);
  const st = { rb, host: ak ? ak.host : "", all: ak ? ak.cats.slice(PROBE_BATCH).map((c) => [c.id, c.name, c.type, c.api]) : [],
    tabs: [], mix: [], cur: [], res: null, tab: (prev && prev.tab) || "all", q: (prev && prev.q) || "" };
  if (ak) addMix(st, ak.found);
  validTab(st);
  return st;
}

function validTab(st) {
  const ok = st.tab === "all" || st.tabs.some((t) => t[0] === st.tab) || st.rb.some((m) => "s" + m[4] === st.tab);
  if (!ok) st.tab = "all";
}

async function loadMore(st) {
  if (!st.host) return;
  const batch = st.all.splice(0, PROBE_BATCH).map(([id, name, type, api]) => ({ id, name, type, api }));
  addMix(st, await probe(st.host, batch, 0, PROBE_BATCH));
}

async function loadCur(st, catId) {
  const t = st.tabs.find((x) => x[0] === catId);
  st.cur = [];
  st.tot = 0;
  if (!t || !st.host) return;
  const list = (await loadChannels(st.host, { id: t[0], name: t[1], type: t[2], api: t[3] })) || [];
  st.tot = list.length;
  // Páginas por tamaño: offs[i] = índice del primer canal de la página i (se aprende al recorrerlas).
  if (!Array.isArray(st.offs) || !st.offs.length) st.offs = [0];
  st.pg = Math.min(Math.max(0, st.pg || 0), st.offs.length - 1);
  const start = Math.min(st.offs[st.pg], Math.max(0, list.length - 1));
  let bytes = 0;
  const page = [];
  for (let i = start; i < list.length && page.length < PAGE; i++) {
    const it = pack(list[i], catId);
    const n = JSON.stringify(it).length + 1;
    if (page.length && bytes + n > CUR_BYTES) break;
    page.push(it);
    bytes += n;
  }
  st.cur = page;
  st.from = start;
  st.offs.length = st.pg + 1;
  if (start + page.length < list.length) st.offs.push(start + page.length);
}

/** Búsqueda sobre todo lo ya descargado en esta sesión (caché en memoria) + el mix de canales. */
function searchLoaded(st, q) {
  const ql = q.toLowerCase();
  const names = {};
  st.tabs.forEach((t) => { names[t[0]] = t[1]; });
  const out = [];
  const seen = new Set();
  const take = (it) => {
    const k = it[1];
    if (seen.has(k) || out.length >= 120) return;
    if ((it[0] || "").toLowerCase().includes(ql) || (names[it[3]] || "").toLowerCase().includes(ql)) { seen.add(k); out.push(it); }
  };
  for (const [key, v] of CH_CACHE) {
    const catId = key.slice(st.host.length);
    if (!names[catId]) continue;
    for (const ch of v.list) take(pack(ch, catId));
  }
  st.mix.forEach(take);
  return out;
}

const chanItems = (st, arr) => {
  const names = {};
  st.tabs.forEach((t) => { names[t[0]] = t[1]; });
  return arr.map((it) => ({ k: "c", id: "k" + hash(it[1]), ref: upk(it[1]), title: it[0], logo: it[2], catName: names[it[3]] || "" }));
};

const matchItems = (arr) => arr.map((m) => ({
  k: "m", id: "m" + hash(m[1]), ref: m[1].startsWith("http") ? m[1] : RB_PREFIX + m[1], title: m[0],
  home: m[2] ? LOGO_HOST + m[2] : "", away: m[3] ? LOGO_HOST + m[3] : "", icon: sportLabel(m[4]), catName: sportName(m[4]),
}));

/** Lo que muestra la pestaña actual: partidos y/o canales ya expandidos. */
function visible(s) {
  const q = (s.q || "").toLowerCase();
  const tab = s.tab || "all";
  if (q) {
    const ms = s.rb.filter((m) => m[0].toLowerCase().includes(q) || sportName(m[4]).toLowerCase().includes(q));
    const cs = s.res || s.mix.filter((it) => (it[0] || "").toLowerCase().includes(q));
    return matchItems(ms).concat(chanItems(s, cs));
  }
  if (tab === "all") return matchItems(s.rb).concat(chanItems(s, s.mix));
  if (tab[0] === "s" && !s.tabs.some((t) => t[0] === tab)) return matchItems(s.rb.filter((m) => "s" + m[4] === tab));
  return chanItems(s, s.cur);
}

/** Fila de partido: escudos lado a lado, equipos y deporte. */
function matchRow(it) {
  const logo = (url) => {
    const n = { type: "Image", aspect: "1:1", fit: "contain", width: 48, height: 48,
      fallback: { type: "Text", text: it.icon, textAlign: "center", style: "h3" } };
    if (url) n.url = url;
    return n;
  };
  return {
    type: "Card", variant: "filled", padding: 12, border: { width: 2, color: "warning" }, badge: { text: "RB", color: "warning" },
    onTap: { go: { play: { ref: it.ref, kind: "live", id: it.id, title: it.title } } },
    children: [{
      type: "Row", crossAxisAlignment: "center", gap: 12,
      children: [
        logo(it.home),
        { type: "Text", text: "vs", color: "muted", style: "caption" },
        logo(it.away),
        { type: "Column", flex: 1, gap: 4, children: [
          { type: "Text", text: it.title, style: "h5", maxLines: 2 },
          { type: "Text", text: `${it.icon} ${it.catName}`, color: "warning", style: "caption" },
        ] },
      ],
    }],
  };
}

/** Fila de canal: logo, nombre y categoría. */
function channelRow(it) {
  const logo = { type: "Image", aspect: "1:1", fit: "contain", width: 48, height: 48,
    fallback: { type: "Text", text: "📺", textAlign: "center", style: "h3" } };
  if (it.logo) logo.url = it.logo;
  return {
    type: "Card", variant: "filled", padding: 12, border: { width: 2, color: "primary" }, badge: { text: "AK", color: "primary" },
    onTap: { go: { play: { ref: it.ref, kind: "live", id: it.id, title: it.title } } },
    children: [{
      type: "Row", crossAxisAlignment: "center", gap: 12,
      children: [
        logo,
        { type: "Column", flex: 1, gap: 4, children: [
          { type: "Text", text: it.title, style: "h5", maxLines: 2 },
          { type: "Text", text: `📺 ${it.catName}`, color: "primary", style: "caption" },
        ] },
      ],
    }],
  };
}

async function screenBase({ state }) {
  const s = state || {};
  const tab = s.tab || "all";
  const q = s.q || "";

  const appBar = {
    type: "AppBar", mergeWithKinoBar: true, dense: true,
    leading: { type: "IconButton", icon: "close", labelText: "Cerrar", onPressed: { go: { close: true } } },
    title: "En Vivo",
    actions: [{ type: "IconButton", icon: "refresh", labelText: "Actualizar", onPressed: { event: "refresh" } }],
  };

  const search = { type: "TextField", key: "q", kind: "search", value: q,
    hint: "Buscar equipo, canal o categoría…", onChanged: { event: "search" } };

  let body;
  if (!s.tabs) {
    body = { type: "Column", padding: 12, gap: 12, children: [search, { type: "CircularProgressIndicator", text: "Cargando…" }] };
  } else {
    const tabs = [{ value: "all", label: "Todos" }];
    const seen = new Set();
    for (const m of s.rb) {
      const v = "s" + m[4];
      if (seen.has(v)) continue;
      seen.add(v);
      tabs.push({ value: v, label: `${sportLabel(m[4])} ${sportName(m[4])}` });
    }
    for (const t of s.tabs) tabs.push({ value: t[0], label: `📺 ${t[1]}` });
    if (tabs.length > 2) {
      appBar.bottom = { type: "TabBar", tabs, value: tabs.some((t) => t.value === tab) ? tab : "all", onChanged: { event: "tab" } };
    }
    const vis = visible(Object.assign({}, s, { tab, q }));
    const children = [search];
    if (!vis.length) {
      children.push({ type: "emptyState", title: q ? "Sin resultados" : "Nada en vivo ahora", icon: "live" });
    } else {
      const from = s.from || 0;
      const to = from + (s.cur ? s.cur.length : 0);
      if (!q && tab !== "all" && s.tabs.some((t) => t[0] === tab) && (from > 0 || to < (s.tot || 0))) {
        const pager = [];
        if (from > 0) pager.push({ type: "TextButton", labelText: "‹ Anterior", onPressed: { event: "pgprev" } });
        pager.push({ type: "Text", text: `${from + 1}–${to} de ${s.tot} canales`, color: "muted", style: "caption", flex: 1, textAlign: "center" });
        if (to < s.tot) pager.push({ type: "TextButton", labelText: "Siguiente ›", onPressed: { event: "pgnext" } });
        children.push({ type: "Row", crossAxisAlignment: "center", gap: 8, children: pager });
      }
// Kino draws at most 600 nodes per screen and reads the Scaffold's floatingActionButton after the body: a row is ~10 nodes,
      // so more than 50 rows would push the Telegram button out (and the rows past ~58 were dropped anyway).
      const MAX_ROWS = 50;
      if (vis.length > MAX_ROWS) children.push({ type: "Text", text: `Mostrando ${MAX_ROWS} de ${vis.length}: usa el buscador o las pestañas para ver el resto`, color: "muted", style: "caption" });
      children.push({ type: "ListView", flex: 1, columns: 1, gap: 12, items: vis.slice(0, MAX_ROWS).map((it) => (it.k === "m" ? matchRow(it) : channelRow(it))) });
    }
    body = { type: "Column", padding: 12, gap: 12, children };
  }

  return { type: "Scaffold", appBar, body };
}

/**
 * screenEvent(): open/refresh cargan ambas fuentes (consultan Remote Config); tick solo renueva los partidos;
 * tab carga los canales de esa categoría (y el siguiente lote de categorías); search busca en lo ya descargado.
 */
async function screenEventBase({ name, value, state }) {
  let st = state && state.tabs && state.rb ? state : null;
  const prev = state || {};

  if (name === "refresh" || !st) {
    st = await loadScreen(prev);
    if (st.tab !== "all" && st.tabs.some((t) => t[0] === st.tab)) await loadCur(st, st.tab);
    if (st.q) st.res = searchLoaded(st, st.q);
  } else if (name === "tick") {
    const rb = await loadRb(false);
    if (rb.length) st.rb = rb;
    if (st.all.length) await loadMore(st);               // sigue descubriendo categorías en segundo plano
  } else if (name === "tab") {
    st.tab = String(value == null ? "all" : value);
    st.q = "";
    st.res = null;
    st.pg = 0;
    st.offs = [0];
    if (st.all.length) await loadMore(st);
    if (st.tabs.some((t) => t[0] === st.tab)) await loadCur(st, st.tab);
    else st.cur = [];
  } else if (name === "pgnext" || name === "pgprev") {
    st.pg = Math.max(0, (st.pg || 0) + (name === "pgnext" ? 1 : -1));
    if (st.tabs.some((t) => t[0] === st.tab)) await loadCur(st, st.tab);
  } else if (name === "search") {
    st.q = String(value == null ? "" : value);
    st.res = st.q ? searchLoaded(st, st.q) : null;
  }

  const ans = { state: fit(st) };
  if (name === "refresh") ans.toast = "Lista actualizada";
  return ans;
}

// ─── Telegram: bienvenida y botón flotante (interruptor remoto del dueño) ───
// The only screen of this plugin is its home. The module below is _standard/src/std/telegram.js (golden copy), inlined because
// this plugin is a single hand-written file with no build.

export async function screen(ctx) {
  return tgDecorate(await screenBase(ctx), ctx);
}

export async function screenEvent(ev) {
  if (ev && ev.name === "tgJoin") return tgHandle(ev);
  const answer = await screenEventBase(ev);
  return ev && ev.name === "open" ? tgOpen(answer, ev, { id: "ak47sports", allowWelcome: tgPlainHome(ev) }) : answer;
}

// telegram 1.2.0 — the Telegram welcome and floating button of the xuper-plugin plugins (owner request 2026-12-19; spec:
// C:\dev\xuper-plugin\_standard\TELEGRAM-WELCOME.md; golden copy: C:\dev\xuper-plugin\_standard\src\std\telegram.js).
// Self-contained (no imports): std plugins get it inside src/std; any other plugin copies this file as it is.
//
// Everything is behind the owner's remote switch (CONFIG_URL, key `telegram`), read from the answer to the reserved `open`
// event and kept 15 minutes in kino.storage; a failed read uses the last one kept, and with none ever read nothing shows.
// - Welcome, once per device and welcomeVersion: drawn IN PLACE of the home (1.2.0; the 1.1.0 pop-up opened through `ui` never
//   showed on a phone: Kino drops it when std's background tab tick supersedes the render it waits for). TV: the picture (a QR
//   to scan) and Close; phone: the picture (a tap or "Unirme" opens the group) and Close. Marked seen on Close or Join.
// - The floating button on the home: opens the group through Kino's own link sheet (a QR on a TV).
// screen() stays pure: both come from `state.tg`, which the `open` answer sets (tgOpen) and `tgJoin` updates (tgHandle).

const CONFIG_URL = "https://raw.githubusercontent.com/xuper-plugin/kino-assets/main/config.json";
// Shape defaults only: nothing is ever drawn without a valid config, which gives the real url and pictures.
const TG_URL = "https://t.me/Kinoapptv";
const IMG_TV = "https://raw.githubusercontent.com/xuper-plugin/kino-assets/main/telegram/welcome-tv.jpg";
const IMG_PHONE = "https://raw.githubusercontent.com/xuper-plugin/kino-assets/main/telegram/welcome-phone.jpg";
/** kino.storage key of the welcome shown on this device: JSON `{ at, v }` (v: the config's welcomeVersion then). */
const KEY = "tgSeen"; // 1.2.0: not "tgWelcome", which 1.1.0 marked at open even when Kino dropped the pop-up
/** kino.storage key of the last config read: JSON `{ at, cfg }` (cfg null: read but switched off or not valid). */
const CFG_KEY = "tgConfig";
const CFG_TTL_MS = 5 * 60 * 1000; // a change to the switch reaches people within ~10 min (GitHub raw ~5 + this)
const CFG_TIMEOUT_MS = 8000; // mobile data on a first connection can take a few seconds
const CFG_RETRY_MS = 60 * 1000; // after a failed read, try again a minute later (not 15: one bad moment must not hide it for long)

// `k` defaults to the runtime's global `kino`; std passes its own (tests give a fake one).
const host = (k) => k || globalThis.kino;
const isHttps = (s) => typeof s === "string" && s.length <= 2048 && /^https:\/\/[^\s/]+\.[^\s/]+\/\S*$/.test(s);
const isTgUrl = (s) => isHttps(s) && (s.startsWith("https://t.me/") || s.startsWith("https://telegram.me/"));

/**
 * The config's `telegram` object, checked strictly: the normalized config, or null (= off) when anything is not valid.
 * Booleans are true only when `true`; url must be a t.me / telegram.me https link, the pictures https; welcomeVersion an
 * integer >= 1; exclude (optional) a list of plugin ids.
 */
function tgParse(t) {
  if (!t || typeof t !== "object" || Array.isArray(t)) return null;
  if (!isTgUrl(t.url) || !isHttps(t.imageTv) || !isHttps(t.imagePhone)) return null;
  if (!Number.isInteger(t.welcomeVersion) || t.welcomeVersion < 1) return null;
  const exclude = t.exclude === undefined ? [] : t.exclude;
  if (!Array.isArray(exclude) || !exclude.every((x) => typeof x === "string")) return null;
  return { enabled: t.enabled === true, welcome: t.welcome === true, button: t.button === true, welcomeVersion: t.welcomeVersion,
    url: t.url, imageTv: t.imageTv, imagePhone: t.imagePhone, exclude };
}

const readCache = (k) => {
  try { const o = JSON.parse(host(k).storage.get(CFG_KEY) || "null"); return o && typeof o === "object" && Number.isFinite(o.at) ? o : null; } catch (_) { return null; }
};

/**
 * The switch: the kept copy within 15 minutes, else a fresh read; a failed read gives the last copy kept whatever its age
 * (none ever = null, off) and is not tried again for 15 minutes.
 */
async function tgLoad(k) {
  const now = Date.now();
  const kept = readCache(k);
  if (kept && kept.cfg && now - kept.at >= 0 && now - kept.at < CFG_TTL_MS) return tgParse(kept.cfg);
  // A read failed a moment ago: the last good copy (none: off) without waiting on the network again.
  if (kept && Number.isFinite(kept.failAt) && now - kept.failAt >= 0 && now - kept.failAt < CFG_RETRY_MS) return kept.cfg ? tgParse(kept.cfg) : null;
  try {
    const r = await host(k).fetch(CONFIG_URL, { timeoutMs: CFG_TIMEOUT_MS });
    if (!r || !r.ok) throw new Error("config " + (r && r.status));
    let o = null;
    try { o = JSON.parse(await r.text()); } catch (_) { o = null; } // read but broken: off (kept, so it is not asked every opening)
    const cfg = tgParse(o && o.telegram);
    try { host(k).storage.set(CFG_KEY, JSON.stringify({ at: now, cfg })); } catch (_) { /* full storage: asked again next time */ }
    return cfg;
  } catch (_) {
    // The last good copy (none: off), its age kept, so the next opening after CFG_RETRY_MS asks again.
    const cfg = kept && kept.cfg ? tgParse(kept.cfg) : null;
    try { host(k).storage.set(CFG_KEY, JSON.stringify({ at: kept && kept.cfg ? kept.at : 0, cfg, failAt: now })); } catch (_) { /* full storage */ }
    return cfg;
  }
}

/** Whether this device has not seen the welcome of this config's welcomeVersion. A storage that fails reads as seen. */
function tgShouldWelcome(cfg, k) {
  if (!cfg) return false;
  try {
    const o = JSON.parse(host(k).storage.get(KEY) || "null");
    const v = o && Number.isInteger(o.v) ? o.v : o ? 0 : -1;
    return v < cfg.welcomeVersion;
  } catch (_) { return false; }
}

/** Notes the welcome as seen (on its Close or Join: tgHandle). */
function tgMarkWelcomed(v, k) {
  try { host(k).storage.set(KEY, JSON.stringify({ at: Date.now(), v })); } catch (_) { /* full storage: it may show once more */ }
}

/** The opening is the plain home: route "main" (or none) with no deep link's args. */
function tgPlainHome(ev) {
  const r = ev && ev.route;
  return !r || ((r.name == null || r.name === "main") && !(r.args && typeof r.args === "object" && Object.keys(r.args).length));
}

/**
 * The `open` answer with the switch applied: `state.tg` = { fab, welcome, url, img } (or null: nothing shows). `welcome` is
 * true when the welcome is due and `allowWelcome` (the plain home, no gate or paywall on show); it is marked seen only when
 * the person closes or joins (tgHandle), so the home is drawn as the welcome until then. `id`: this plugin's manifest id (the
 * config's `exclude`); without one nothing shows. Never throws.
 */
async function tgOpen(answer, ev, { id, allowWelcome = true, kino: k } = {}) {
  const base = answer && typeof answer === "object" ? answer : {};
  let tg = null;
  try {
    const cfg = typeof id === "string" && id ? await tgLoad(k) : null; // no id: nothing to show, nothing to read
    if (cfg && cfg.enabled && !cfg.exclude.includes(id)) {
      const welcome = !!allowWelcome && cfg.welcome && tgShouldWelcome(cfg, k);
      const tv = !!ev && ev.device === "tv";
      tg = { fab: cfg.button, welcome, url: cfg.url, img: tv ? cfg.imageTv : cfg.imagePhone };
    }
  } catch (_) { tg = null; }
  return { ...base, state: { ...(base.state || {}), tg } };
}

/** `state.tg` when it is one the `open` answer made (urls checked again), else null. */
const tgOf = (ctx) => {
  const t = ctx && ctx.state && ctx.state.tg;
  return t && typeof t === "object" && isTgUrl(t.url) && isHttps(t.img) ? t : null;
};
// Kino's own «Abrir un enlace» sheet shows this under «Texto del plugin:» (at most 60 characters): say where the person goes.
const LINK_TITLE = { es: "Vas a salir al grupo de Telegram oficial de Kino", en: "You will go to Kino's official Telegram group" };
const goUrl = (url, lang) => ({ go: { url: { href: url, title: lang === "en" ? LINK_TITLE.en : LINK_TITLE.es } } });
const JOIN = { event: "tgJoin", arg: "join" };
const CLOSE = { event: "tgJoin", arg: "close" };

/**
 * The welcome's body, drawn in place of the home while `state.tg.welcome` (no pop-up: Kino drops a pending `ui` open when a
 * background tick supersedes the render it waits for). TV: the 16:9 picture (its QR is scanned with the phone) and Close,
 * focused. Phone: the 3:4 picture (a tap joins), Join and Close. Centered and scrollable.
 */
function tgWelcomeView(ctx) {
  const tv = !!ctx && ctx.device === "tv";
  const t = tgOf(ctx);
  const image = { type: "Image", key: "tgWelcomeImage", url: t ? t.img : tv ? IMG_TV : IMG_PHONE, aspect: tv ? "16:9" : "3:4", fit: "contain",
    alt: "Únete a Kino en Telegram", altEn: "Join Kino on Telegram" };
  const picture = tv ? { ...image, maxWidth: 560 } : { type: "Card", key: "tgWelcomeCard", flush: true, maxWidth: 400, onTap: JOIN, children: [image] };
  // Joining is optional: Close is a full button as visible as Join (owner, 2026-12-19), plus the usual X in the top right corner.
  // "Continuar", not "Cerrar": it goes on into the plugin, so nobody reads it as closing the plugin (owner, 2026-12-19).
  const close = { type: tv ? "ElevatedButton" : "Button", ...(tv ? {} : { variant: "secondary" }), key: "tgClose", icon: "arrow_forward",
    labelText: "Continuar", labelTextEn: "Continue", onPressed: CLOSE, ...(tv ? { autofocus: true } : {}) };
  const corner = { type: "IconButton", key: "tgCloseX", icon: "close", labelText: "Cerrar", labelTextEn: "Close", onPressed: CLOSE,
    positioned: { top: 8, right: 8 } };
  const framed = { type: "Stack", key: "tgWelcomeFrame", children: [picture, corner] };
  const buttons = tv ? [close] : [{ type: "ElevatedButton", key: "tgJoinButton", icon: "send", labelText: "Unirme", labelTextEn: "Join", onPressed: JOIN }, close];
  return { type: "SingleChildScrollView", key: "tgWelcome", flex: 1, children: [{ type: "Column", key: "tgWelcomeColumn", fill: true,
    padding: { compact: 16, expanded: 24 }, gap: 16, crossAxisAlignment: "center", children: [
      framed, { type: "Row", key: "tgWelcomeButtons", gap: 12, mainAxisAlignment: "center", children: buttons }] }] };
}

/** The floating "Telegram" button of the home: Kino's own link sheet (a QR on a TV), no plugin call. */
function tgFab(ctx) {
  const t = tgOf(ctx);
  return { type: "FloatingActionButton", key: "tgFab", icon: "send", labelText: "Telegram", labelTextEn: "Telegram", onPressed: goUrl(t ? t.url : TG_URL, ctx && ctx.lang) };
}

/**
 * The answer to `tgJoin`: arg "close" (the welcome's Close) marks the welcome seen and draws the home again; anything else (the
 * welcome's picture or Join, or none) opens the link, marking a showing welcome seen. Null for any other event, or without a
 * `state.tg`. `k`: as tgOpen's (the welcomeVersion comes from the config kept by tgLoad).
 */
function tgHandle(event, k) {
  const name = event && (event.name != null ? event.name : event.event);
  if (name !== "tgJoin") return null;
  const t = tgOf(event);
  if (!t) return null;
  const closing = event.arg === "close";
  if (!closing && !t.welcome) return goUrl(t.url, event.lang);
  const kept = readCache(k);
  const cfg = kept && tgParse(kept.cfg);
  if (cfg) tgMarkWelcomed(cfg.welcomeVersion, k);
  const state = { state: { tg: { ...t, welcome: false } } };
  return closing ? state : { ...goUrl(t.url, event.lang), ...state };
}

/**
 * A home tree with what `state.tg` allows. While the welcome is due: the welcome in place of the home, on a Scaffold that keeps
 * the home's `appBar` (a Scaffold's) and `every` (the background loading goes on); no FAB. Else the floating button (unless the
 * tree has one: Kino draws one per screen): a Scaffold gets it in its slot, any other root with children as a child, a root with
 * neither is wrapped in a Scaffold. Without a `state.tg` the tree comes back as it was. Never mutates the tree.
 */
function tgDecorate(tree, ctx) {
  const t = tgOf(ctx);
  if (!t || (!t.fab && !t.welcome) || !tree || typeof tree !== "object") return tree;
  if (!t.welcome && ctx && ctx.device === "tv") return tree; // no floating button on a TV (owner, 2026-12-26)
  if (t.welcome) {
    // Back is left to Kino (it closes the screen; the welcome shows again on the next opening).
    return { type: "Scaffold", ...(tree.type === "Scaffold" && tree.appBar ? { appBar: tree.appBar } : {}),
      ...(tree.every ? { every: tree.every } : {}), ...(tree.lifecycle ? { lifecycle: tree.lifecycle } : {}), body: tgWelcomeView(ctx) };
  }
  if (tree.type !== "Scaffold") {
    // Kino draws a FAB only as a Scaffold's slot or a plain layout's child, never inside a list (a ListView root dropped it on a
    // phone, 2026-12-19): any root that is not a Scaffold goes into one, its own root keys (timers, lifecycle) lifted with it.
    if (Array.isArray(tree.children) && tree.children.some((n) => n && n.type === "FloatingActionButton")) return tree;
    const { every, lifecycle, layout, ...inner } = tree;
    return tgDecorate({ type: "Scaffold", ...(every ? { every } : {}), ...(lifecycle ? { lifecycle } : {}), ...(layout ? { layout } : {}), body: inner }, ctx);
  }
  return tree.floatingActionButton ? tree : { ...tree, floatingActionButton: tgFab(ctx) };
}
