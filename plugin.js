// Kino plugin: AK47 Sports — canales deportivos en vivo.
//
// Flujo (APK app.aksports.live v1.7):
//   1. Firebase Remote Config (proyecto ak47-sports) → api_url: el dominio ROTA, así que se pide en
//      tiempo real en cada carga (si Firebase falla: último host bueno → host por defecto).
//   2. {host}sports.txt (AES-128-CBC en base64) → [{cat:"{name,logo,type,api,visible}"}]
//   3. type "custom": {host}{api} (AES) → [{channel:"{name,logo,links,visible}"}]
//      type "m3u":    api es la URL absoluta de una lista M3U
//   4. {host}{links} (AES) → fuentes [{name, link:"url|user-agent=…", api:"kid:key"}]  (DASH + ClearKey o HLS)
// La clave AES va sellada en el manifest (secrets.aesKey); el IV es público.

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
      if (out.length >= 400) break;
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
  const batch = cats.slice(from, from + count);
  const lists = await pool(batch, 6, (c) => loadChannels(host, c));
  const found = [];
  batch.forEach((c, i) => { if (lists[i] && lists[i].length) found.push({ cat: c, list: lists[i] }); });
  return found;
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

// ─── Exports ─────────────────────────────────────────────────────────────────

/** home(): una fila con los canales de las primeras categorías con señal. */
export async function home() {
  const { host, cats } = await loadCategories();
  const found = await probe(host, cats, 0, PROBE_BATCH);
  const items = [];
  const ids = new Set();
  for (const { cat, list } of found) {
    for (const ch of list.slice(0, 30)) {
      const it = toItem(ch, cat);
      if (ids.has(it.id)) continue;
      ids.add(it.id);
      items.push(it);
    }
  }
  if (!items.length) throw kino.error("unavailable", "no hay canales disponibles ahora");
  return [{
    id: "live-now",
    title: "📺 Canales en vivo",
    items: items.slice(0, 60).map((it) => ({
      id: it.id, ref: it.ref, title: it.title, kind: "live",
      ...(it.logo ? { poster: it.logo } : {}),
    })),
  }];
}

/** liveCategories(): las categorías con canales. */
export async function liveCategories() {
  const { host, cats } = await loadCategories();
  const found = await probe(host, cats, 0, PROBE_BATCH);
  const out = found.map(({ cat }) => ({ id: cat.id, title: cat.name, genre: "deportes" }));
  return out.length ? out : [{ id: "otros", title: "Deportes", genre: "deportes" }];
}

/** liveChannels({categoryId}): los canales de ESA categoría. */
export async function liveChannels(arg) {
  const categoryId = arg && arg.categoryId;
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

export async function resolve(ref) {
  const r = String(ref);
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

// ─── Pantalla propia: tabs de categoría + buscador + botón (mismo diseño que rblive) ───
//
// Kino limita el state de la pantalla a 64 KB: se guarda compacto. Un ítem es [título, ref, logo, idCategoría];
// "mix" = unos pocos canales de cada categoría (pestaña Todos), "cur" = los de la pestaña elegida (se cargan al tocarla).

const STATE_MAX = 54000;
const MIX_PER_CAT = 6;
const CUR_MAX = 150;

const pk = (ref) => (ref.startsWith("ak47://L/") ? "~" + ref.slice(9) : ref);
const upk = (r) => (r[0] === "~" ? "ak47://L/" + r.slice(1) : r);
const pack = (ch, catId) => [ch.name, pk(ch.ref), ch.logo || "", catId];

function addMix(st, found) {
  for (const { cat, list } of found) {
    st.tabs.push([cat.id, cat.name, cat.type, cat.api]);
    for (const ch of list.slice(0, MIX_PER_CAT)) st.mix.push(pack(ch, cat.id));
  }
}

function fit(st) {
  let n = JSON.stringify(st).length;
  while (n > STATE_MAX && (st.cur.length > 20 || st.mix.length > 20 || (st.res || []).length > 20)) {
    for (const k of ["res", "cur", "mix"]) if (st[k] && st[k].length > 20) st[k].length = Math.floor(st[k].length * 0.8);
    n = JSON.stringify(st).length;
  }
  return st;
}

async function loadScreen(prev) {
  const { host, cats } = await loadCategories(true);
  const found = await probe(host, cats, 0, PROBE_BATCH);
  const st = { host, all: cats.slice(PROBE_BATCH).map((c) => [c.id, c.name, c.type, c.api]), tabs: [], mix: [], cur: [], res: null,
    tab: (prev && prev.tab) || "all", q: (prev && prev.q) || "" };
  addMix(st, found);
  if (st.tab !== "all" && !st.tabs.some((t) => t[0] === st.tab)) st.tab = "all";
  return st;
}

async function loadMore(st) {
  const batch = st.all.splice(0, PROBE_BATCH).map(([id, name, type, api]) => ({ id, name, type, api }));
  const lists = await pool(batch, 6, (c) => loadChannels(st.host, c));
  const found = [];
  batch.forEach((c, i) => { if (lists[i] && lists[i].length) found.push({ cat: c, list: lists[i] }); });
  addMix(st, found);
}

async function loadCur(st, catId) {
  const t = st.tabs.find((x) => x[0] === catId);
  st.cur = [];
  if (!t) return;
  const list = (await loadChannels(st.host, { id: t[0], name: t[1], type: t[2], api: t[3] })) || [];
  st.cur = list.slice(0, CUR_MAX).map((ch) => pack(ch, catId));
}

/** Búsqueda sobre todo lo que ya se descargó en esta sesión (caché en memoria) + el mix. */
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

function expand(st, arr) {
  const names = {};
  st.tabs.forEach((t) => { names[t[0]] = t[1]; });
  return arr.map((it) => ({ id: "k" + hash(it[1]), ref: upk(it[1]), title: it[0], logo: it[2], cat: it[3], catName: names[it[3]] || "" }));
}

function shownItems(s) {
  if (s.q) return s.res || s.mix.filter((it) => (it[0] || "").toLowerCase().includes(s.q.toLowerCase()));
  return s.tab === "all" ? s.mix : s.cur;
}

/** Una fila con el logo, el nombre y la categoría; al tocar, reproduce. */
function channelRow(it) {
  const logo = { type: "Image", aspect: "1:1", fit: "contain", width: 48, height: 48,
    fallback: { type: "Text", text: "📺", textAlign: "center", style: "h3" } };
  if (it.logo) logo.url = it.logo;
  return {
    type: "Card",
    variant: "filled",
    padding: 12,
    onTap: { go: { play: { ref: it.ref, kind: "live", id: it.id, title: it.title } } },
    children: [{
      type: "Row",
      crossAxisAlignment: "center",
      gap: 12,
      children: [
        logo,
        { type: "Column", flex: 1, gap: 4, children: [
          { type: "Text", text: it.title, style: "h5", maxLines: 2 },
          { type: "Text", text: `📺 ${it.catName}`, color: "muted", style: "caption" },
        ] },
      ],
    }],
  };
}

export async function screen({ state }) {
  const s = state || {};
  const tab = s.tab || "all";
  const q = s.q || "";

  const appBar = {
    type: "AppBar",
    mergeWithKinoBar: true,
    dense: true,
    leading: { type: "IconButton", icon: "close", labelText: "Cerrar", onPressed: { go: { close: true } } },
    title: "En Vivo",
    actions: [
      { type: "IconButton", icon: "refresh", labelText: "Actualizar", onPressed: { event: "refresh" } },
    ],
  };

  const search = { type: "TextField", key: "q", kind: "search", value: q,
    hint: "Buscar canal o categoría…", onChanged: { event: "search" } };

  let body;
  if (!s.tabs) {
    body = { type: "Column", padding: 12, gap: 12, children: [search, { type: "CircularProgressIndicator", text: "Cargando…" }] };
  } else {
    const tabs = [{ value: "all", label: "Todos" }].concat(s.tabs.map((t) => ({ value: t[0], label: t[1] })));
    if (tabs.length > 2) {
      appBar.bottom = { type: "TabBar", tabs, value: tabs.some((t) => t.value === tab) ? tab : "all", onChanged: { event: "tab" } };
    }
    const vis = expand(s, shownItems(Object.assign({}, s, { tab, q })));
    const children = [search];
    if (!vis.length) {
      children.push({ type: "emptyState", title: q ? "Sin resultados" : "Sin canales en vivo", icon: "live" });
    } else {
      children.push({ type: "ListView", flex: 1, columns: 1, gap: 12, items: vis.map(channelRow) });
    }
    body = { type: "Column", padding: 12, gap: 12, children };
  }

  return { type: "Scaffold", appBar, body };
}

/**
 * screenEvent(): open/refresh cargan (consultan Remote Config); tick no toca la red si ya hay datos;
 * tab carga los canales de esa categoría (y sondea el siguiente lote de categorías); search busca en lo ya descargado.
 */
export async function screenEvent({ name, value, state }) {
  let st = state && state.tabs ? state : null;
  const prev = state || {};

  if (name === "refresh" || !st) {
    st = await loadScreen(prev);
    if (st.tab !== "all") await loadCur(st, st.tab);
    if (st.q) st.res = searchLoaded(st, st.q);
  } else if (name === "tab") {
    st.tab = String(value == null ? "all" : value);
    st.q = "";
    st.res = null;
    if (st.all.length) await loadMore(st);
    if (st.tab === "all") st.cur = [];
    else await loadCur(st, st.tab);
  } else if (name === "search") {
    st.q = String(value == null ? "" : value);
    st.res = st.q ? searchLoaded(st, st.q) : null;
  }

  const ans = { state: fit(st) };
  if (name === "refresh") ans.toast = "Lista actualizada";
  return ans;
}
