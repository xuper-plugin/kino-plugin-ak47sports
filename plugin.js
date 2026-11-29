// Kino plugin: AK47 Sports
// Canales deportivos en vivo (fútbol, cricket, basketball, hockey, etc.)
//
// Flujo (reverse-engineered del APK app.aksports.live v1.7):
//   1. Firebase Remote Config → api_host (default: https://zerohazaarop.store/)
//   2. GET {api_host}app.txt → JSON con config + lista de categorías
//   3. Para cada categoría: GET {categoria.api} → JSON array de canales
//   4. resolve(ref):
//      - Si canal tiene "api" → GET {canal.api} → extrae URL del stream
//      - Si no → usa "link" directamente como URL de stream
//
// Estructura del JSON de cada canal (w5.g del APK):
//   { name, link, api?, tokenApi?, audio?, scheme?, secure_decoder?, visible? }

// ─── Config ──────────────────────────────────────────────────────────────────

// Firebase Remote Config del APK (proyecto: ak47-sports, clave: api_url)
// Se guarda en SharedPreferences como "api_host". Hardcodeamos el default conocido;
// el usuario puede sobreescribirlo desde settings si rota.
const DEFAULT_API = "https://zerohazaarop.store/";

function apiBase() {
  try {
    const s = kino.storage.get("ak47_api_base");
    if (s && s.startsWith("https://")) return s.endsWith("/") ? s : s + "/";
  } catch {}
  return DEFAULT_API;
}

// ─── JSON parsing ────────────────────────────────────────────────────────────

/**
 * Parsea texto a JSON. El APK puede devolver el contenido en texto plano o
 * codificado en base64. Se intenta ambas formas.
 */
function parseJson(text) {
  if (!text) return null;
  let t = text.trim();
  if (!t) return null;
  // Texto plano
  if (t.startsWith("[") || t.startsWith("{")) {
    try { return JSON.parse(t); } catch {}
  }
  // Podría estar en base64
  try {
    const decoded = atob(t).trim();
    if (decoded.startsWith("[") || decoded.startsWith("{")) {
      return JSON.parse(decoded);
    }
  } catch {}
  // Último intento
  try { return JSON.parse(t); } catch { return null; }
}

/**
 * Extrae un array desde distintas estructuras posibles de respuesta.
 * El APK usa "list" como clave principal para categorías y canales.
 */
function extractArray(data) {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== "object") return [];
  for (const key of ["list", "data", "channels", "categories", "items"]) {
    if (Array.isArray(data[key])) return data[key];
  }
  return [];
}

// ─── Caché ───────────────────────────────────────────────────────────────────

const CFG_KEY    = "ak47-cfg";
const CFG_TTL    = 5 * 60 * 1000;   // 5 min: las categorías cambian poco
const CH_KEY_PFX = "ak47-ch-";
const CH_TTL     = 2 * 60 * 1000;   // 2 min: los canales son más dinámicos

async function fetchAppConfig(force) {
  if (!force) {
    try {
      const c = kino.storage.get(CFG_KEY);
      if (c) return JSON.parse(c);
    } catch {}
  }
  const url = apiBase() + "app.txt";
  kino.log(`[ak47] GET ${url}`);
  const r = await kino.fetch(url);
  if (!r.ok) throw kino.error("unavailable", `app.txt devolvió ${r.status}`);
  const cfg = parseJson(r.text());
  if (!cfg) throw kino.error("unavailable", "app.txt tiene formato inesperado");
  kino.log(`[ak47] config OK, telegram=${cfg.telegram_url || "-"}`);
  try { kino.storage.set(CFG_KEY, JSON.stringify(cfg), { ttlMs: CFG_TTL }); } catch {}
  return cfg;
}

async function fetchCategoryChannels(catApiUrl, force) {
  const cacheKey = CH_KEY_PFX + catApiUrl;
  if (!force) {
    try {
      const c = kino.storage.get(cacheKey);
      if (c) return JSON.parse(c);
    } catch {}
  }
  kino.log(`[ak47] GET channels ${catApiUrl}`);
  const r = await kino.fetch(catApiUrl);
  if (!r.ok) throw kino.error("unavailable", `channels ${r.status}`);
  const data = parseJson(r.text());
  if (!data) throw kino.error("unavailable", "channel list inválida");
  const channels = extractArray(data)
    .filter((ch) => ch.visible !== false && ch.link)
    .map((ch) => ({
      name: String(ch.name || ""),
      link: String(ch.link || ""),
      api:  ch.api  ? String(ch.api)  : "",
      logo: String(ch.logo || ch.image || ""),
    }));
  kino.log(`[ak47] ${channels.length} canales desde ${catApiUrl}`);
  try { kino.storage.set(cacheKey, JSON.stringify(channels), { ttlMs: CH_TTL }); } catch {}
  return channels;
}

// ─── Modelos ─────────────────────────────────────────────────────────────────

/**
 * Parsea la lista de categorías desde app.txt.
 * Cada categoría tiene: name (sin prefijo "psp_"), logo, api, type.
 */
function parseCategories(cfg) {
  return extractArray(cfg)
    .filter((cat) => cat.api && cat.name)
    .map((cat, i) => ({
      id:   encodeURIComponent(cat.api),
      name: String(cat.name).replace(/^psp_/i, ""),
      logo: cat.logo || "",
      api:  cat.api,
      type: cat.type || "",
      pos:  i,
    }));
}

/**
 * Ref de un canal:
 *   - Con api:  "ak47://api={api}&link={link}"   → resolve() llama al api primero
 *   - Sin api:  la URL del stream directo
 * Usar ref corto y legible para el log de Kino.
 */
function channelRef(ch) {
  if (ch.api) return `ak47://api=${encodeURIComponent(ch.api)}&link=${encodeURIComponent(ch.link)}`;
  return ch.link;
}

function channelItem(ch, catId) {
  return {
    id:         encodeURIComponent(ch.name + "|" + ch.link).slice(0, 80),
    ref:        channelRef(ch),
    title:      ch.name,
    kind:       "live",
    categoryId: catId,
    ...(ch.logo ? { poster: ch.logo } : {}),
  };
}

function guessStreamMime(url) {
  if (/\.mpd(\?|$)/i.test(url))  return "application/dash+xml";
  if (/\.(ts|mts)(\?|$)/i.test(url)) return "video/mp2t";
  return "application/x-mpegURL"; // HLS por defecto
}

// ─── Exports principales ─────────────────────────────────────────────────────

export async function home() {
  const cfg  = await fetchAppConfig();
  const cats = parseCategories(cfg);
  if (!cats.length) throw kino.error("unavailable", "Sin categorías en app.txt");

  const sections = [];
  // Cargamos las primeras 8 categorías para home; el resto solo en liveChannels.
  for (const cat of cats.slice(0, 8)) {
    try {
      const chs = await fetchCategoryChannels(cat.api);
      if (!chs.length) continue;
      sections.push({
        id:    cat.id,
        title: cat.name,
        items: chs.slice(0, 20).map((ch) => channelItem(ch, cat.id)),
      });
    } catch (e) {
      kino.log(`[ak47] home: fallo ${cat.name}: ${e}`);
    }
  }
  if (!sections.length) throw kino.error("unavailable", "Sin canales disponibles");
  return sections;
}

export async function liveCategories() {
  const cfg = await fetchAppConfig();
  return parseCategories(cfg).map((cat) => ({
    id:    cat.id,
    title: cat.name,
    genre: "deportes",
  }));
}

export async function liveChannels({ categoryId }) {
  const catApi = decodeURIComponent(categoryId);
  const chs    = await fetchCategoryChannels(catApi);
  return { items: chs.map((ch) => channelItem(ch, categoryId)), next: null };
}

// ─── Resolve ─────────────────────────────────────────────────────────────────

/**
 * resolve(ref): convierte un ref de canal en una URL de stream lista para ExoPlayer.
 *
 * Casos:
 *   1. ak47://api=...&link=...  → llama al endpoint "api" para token/URL dinámica;
 *      si falla, cae al "link" directo.
 *   2. URL directa (https://...)→ la usa tal cual.
 *
 * El endpoint "api" puede devolver distintos formatos:
 *   - { link: "...", playlist?: "..." }
 *   - [ { link: "...", ... } ]    (array)
 *   - { playlist: "..." }         (solo playlist M3U)
 */
export async function resolve(ref) {
  const r = String(ref);
  kino.log(`[ak47] resolve ${r.slice(0, 120)}`);

  // ── Formato ak47://api=&link= ───────────────────────────────────────────
  if (r.startsWith("ak47://")) {
    const params = new URLSearchParams(r.slice("ak47://".length));
    const apiUrl  = decodeURIComponent(params.get("api") || "");
    const linkUrl = decodeURIComponent(params.get("link") || "");

    if (apiUrl.startsWith("http")) {
      try {
        const ar = await kino.fetch(apiUrl);
        if (ar.ok) {
          const body = ar.text();
          // ¿El api devolvió una URL directa (m3u8)?
          const trimmed = body.trim();
          if (trimmed.startsWith("http") && !trimmed.includes("\n")) {
            kino.log(`[ak47] resolve api → URL directa`);
            return { url: trimmed, mime: guessStreamMime(trimmed) };
          }
          // ¿JSON?
          const data = parseJson(body);
          if (data) {
            // Formato array: [ { link: "..." } ]
            const first = Array.isArray(data) ? data[0] : data;
            const streamUrl = first.link || first.url || first.stream || first.hls || first.m3u8;
            if (streamUrl && streamUrl.startsWith("http")) {
              kino.log(`[ak47] resolve api → JSON.link`);
              return { url: streamUrl, mime: guessStreamMime(streamUrl) };
            }
            // Formato { playlist: "..." }
            if (first.playlist && first.playlist.startsWith("http")) {
              const pl = first.playlist.includes("|")
                ? first.playlist.split("|")[0] : first.playlist;
              kino.log(`[ak47] resolve api → JSON.playlist`);
              return { url: pl, mime: "application/x-mpegURL" };
            }
          }
          // ¿M3U8 en texto plano?
          if (trimmed.startsWith("#EXTM3U")) {
            // Poco probable que el api devuelva el M3U directamente, pero por si acaso
            kino.log(`[ak47] resolve api → M3U inline (inesperado)`);
            // No podemos pasar texto inline como stream; usar el apiUrl como URL del playlist
            return { url: apiUrl, mime: "application/x-mpegURL" };
          }
        } else {
          kino.log(`[ak47] resolve api ${ar.status}`);
        }
      } catch (e) {
        kino.log(`[ak47] resolve api error: ${String(e).slice(0, 100)}`);
      }
    }

    // Fallback: link directo
    if (linkUrl.startsWith("http")) {
      kino.log(`[ak47] resolve → fallback link directo`);
      return { url: linkUrl, mime: guessStreamMime(linkUrl) };
    }
    throw kino.error("unavailable", "No se pudo resolver el canal");
  }

  // ── URL directa ────────────────────────────────────────────────────────
  if (r.startsWith("http")) {
    return { url: r, mime: guessStreamMime(r) };
  }

  throw kino.error("not_found", "Ref inválido");
}

// ─── Pantalla propia ──────────────────────────────────────────────────────────

async function loadScreenItems(force) {
  const cfg  = await fetchAppConfig(force);
  const cats = parseCategories(cfg);
  const items = [];
  for (const cat of cats) {
    try {
      const chs = await fetchCategoryChannels(cat.api, force);
      for (const ch of chs) {
        items.push({
          id:      encodeURIComponent(ch.name + "|" + ch.link).slice(0, 80),
          ref:     channelRef(ch),
          title:   ch.name,
          cat:     cat.id,
          catName: cat.name,
          logo:    ch.logo,
        });
      }
    } catch {}
  }
  return items;
}

function channelCard(it) {
  const img = it.logo
    ? { type: "Image", url: it.logo, aspect: "16:9", fit: "cover", width: 80, height: 45,
        fallback: { type: "Text", text: "📺", textAlign: "center" } }
    : { type: "Text", text: "📺", width: 80, textAlign: "center" };
  return {
    type: "Card",
    variant: "filled",
    padding: 10,
    onTap: { go: { play: { ref: it.ref, kind: "live", id: it.id, title: it.title } } },
    children: [{
      type: "Row",
      crossAxisAlignment: "center",
      gap: 12,
      children: [
        img,
        { type: "Column", flex: 1, gap: 4, children: [
          { type: "Text", text: it.title, style: "h5", maxLines: 1 },
          { type: "Text", text: it.catName, color: "muted", style: "caption" },
        ] },
      ],
    }],
  };
}

export async function screen({ state }) {
  const s   = state || {};
  const tab = s.tab || "all";
  const q   = s.q   || "";
  const items = s.items;

  const appBar = {
    type: "AppBar",
    mergeWithKinoBar: true,
    dense: true,
    leading: { type: "IconButton", icon: "close", labelText: "Cerrar", onPressed: { go: { close: true } } },
    title: "AK47 Sports",
    actions: [
      { type: "IconButton", icon: "refresh", labelText: "Actualizar", onPressed: { event: "refresh" } },
    ],
  };

  const search = { type: "TextField", key: "q", kind: "search", value: q,
    hint: "Buscar canal…", onChanged: { event: "search" } };

  let body;
  if (items == null) {
    body = { type: "Column", padding: 12, gap: 12,
      children: [search, { type: "CircularProgressIndicator", text: "Cargando canales…" }] };
  } else {
    // Tabs por categoría
    const seen = new Set();
    const tabs = [{ value: "all", label: "Todos" }];
    for (const it of items) {
      if (seen.has(it.cat)) continue;
      seen.add(it.cat);
      tabs.push({ value: it.cat, label: it.catName });
    }
    if (tabs.length > 2) {
      appBar.bottom = {
        type: "TabBar", tabs,
        value: tabs.some((t) => t.value === tab) ? tab : "all",
        onChanged: { event: "tab" },
      };
    }

    let vis = items;
    if (tab && tab !== "all") vis = vis.filter((it) => it.cat === tab);
    if (q) {
      const ql = q.toLowerCase();
      vis = vis.filter((it) => (it.title || "").toLowerCase().includes(ql));
    }

    const children = [search];
    if (!vis.length) {
      children.push({ type: "emptyState", title: q ? "Sin resultados" : "Sin canales", icon: "live" });
    } else {
      children.push({ type: "ListView", flex: 1, columns: 1, gap: 8, items: vis.map(channelCard) });
    }
    body = { type: "Column", padding: 12, gap: 12, children };
  }

  return { type: "Scaffold", appBar, body };
}

export async function screenEvent({ name, value, state }) {
  const s = state || {};
  let items   = s.items;
  let tab     = s.tab || "all";
  let q       = s.q   || "";

  if (name === "tab") {
    tab = String(value == null ? "all" : value);
  } else if (name === "search") {
    q = String(value == null ? "" : value);
  } else {
    // open / tick / refresh
    items = await loadScreenItems(name === "refresh");
  }
  if (!items) items = await loadScreenItems(false);

  const ans = { state: { items, tab, q } };
  if (name === "refresh") ans.toast = `${items.length} canales cargados`;
  return ans;
}
