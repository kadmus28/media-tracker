// Supabase Edge Function: price-check
// Seguimiento de precios de la lista "Comprar (Físico)" de Media Tracker.
//
// Acciones (POST, cuerpo JSON):
//   { "action": "preview", "url": "https://..." }
//       Lee una página de producto y devuelve título, imagen, precio, disponibilidad,
//       EAN y formato. Sirve para añadir artículos pegando solo el enlace.
//   { "action": "search", "item_id": "..." }
//       Búsqueda ampliada: anuncios de Wallapop y otras ediciones del Setanta (tabla market_offers).
//   { "action": "check", "watch_ids": ["..."]? }
//       Revisa los precios guardados en price_watches (todos, o solo los indicados),
//       guarda el histórico en price_history y marca avisos cuando el precio baja,
//       llega al precio objetivo o un artículo agotado vuelve a estar disponible.
//
// Quién puede llamarla:
//   - Un usuario con sesión iniciada en Media Tracker (solo ve y revisa lo suyo).
//   - La tarea diaria de pg_cron, con la cabecera x-cron-secret igual al secreto CRON_SECRET.
//
// Amazon no se lee (bloquea a los robots): sus enlaces se guardan y la app enlaza a Keepa.

import { createClient, SupabaseClient } from "npm:@supabase/supabase-js@2";

const ALLOWED_ORIGINS = ["https://kadmus28.github.io", "http://localhost", "http://127.0.0.1"];
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const MAX_HTML = 2_000_000;

type Availability = "in_stock" | "out_of_stock" | "unknown";
interface Product {
  shop: string;
  url: string;
  title: string | null;
  image: string | null;
  price: number | null;
  currency: string;
  availability: Availability;
  availability_text: string | null;
  ean: string | null;
  format: string | null;
  asin?: string | null;
  manual?: boolean; // tienda que no se puede leer (Amazon)
}

function corsHeaders(origin: string): Record<string, string> {
  const allowed = ALLOWED_ORIGINS.some((o) => origin === o || origin.startsWith(o + ":"));
  return {
    "Access-Control-Allow-Origin": allowed ? origin : ALLOWED_ORIGINS[0],
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}

function json(status: number, body: unknown, cors: Record<string, string>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json; charset=utf-8" },
  });
}

// ---------- utilidades de lectura de HTML ----------

function decodeEntities(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&nbsp;/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function clean(s: string | null | undefined): string | null {
  if (!s) return null;
  const t = decodeEntities(s.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
  return t || null;
}

function meta(html: string, prop: string): string | null {
  const p = prop.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const a = new RegExp(`<meta[^>]+(?:property|name|itemprop)=["']${p}["'][^>]*content=["']([^"']*)["']`, "i").exec(html);
  if (a) return decodeEntities(a[1]);
  const b = new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name|itemprop)=["']${p}["']`, "i").exec(html);
  return b ? decodeEntities(b[1]) : null;
}

// "1.234,56 €" / "14,99" / "14.99" / 14.99 -> número
function parsePrice(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") return isFinite(raw) && raw > 0 ? Math.round(raw * 100) / 100 : null;
  let s = String(raw).replace(/[^\d.,]/g, "");
  if (!s) return null;
  const lastComma = s.lastIndexOf(",");
  const lastDot = s.lastIndexOf(".");
  if (lastComma > lastDot) s = s.replace(/\./g, "").replace(",", ".");
  else s = s.replace(/,/g, "");
  const n = Number(s);
  return isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
}

function availabilityFrom(text: string | null | undefined): Availability {
  const t = (text || "").toLowerCase();
  if (!t) return "unknown";
  if (/outofstock|soldout|discontinued|agotad|sin stock|no disponible|consulta/.test(t)) return "out_of_stock";
  if (/instock|onlineonly|limitedavailability|disponible|en stock|preorder|reserva/.test(t)) return "in_stock";
  return "unknown";
}

// Formato físico a partir del título ("Película - Blu-Ray")
function detectFormat(title: string | null): string | null {
  const t = (title || "").toLowerCase();
  if (/steelbook/.test(t)) return "Steelbook";
  if (/4k|uhd/.test(t)) return "4K UHD Blu-ray";
  if (/blu-?ray|\bbd\b/.test(t)) return "Blu-ray";
  if (/\bdvd\b/.test(t)) return "DVD";
  if (/vinilo|\blp\b|vinyl/.test(t)) return "Vinilo LP";
  if (/\bcd\b/.test(t)) return "CD";
  if (/\bvhs\b/.test(t)) return "VHS";
  if (/laserdisc/.test(t)) return "Laserdisc";
  return null;
}

// Quita el sufijo de formato: "Los Muertos No Mueren - Blu-Ray" -> "Los Muertos No Mueren"
function stripFormat(title: string | null): string | null {
  if (!title) return null;
  return title
    .replace(/\s+[-–|]\s+(4k[^-–|]*|uhd[^-–|]*|blu-?ray[^-–|]*|dvd[^-–|]*|steelbook[^-–|]*|vinilo[^-–|]*|cd[^-–|]*|lp)\s*$/i, "")
    .trim();
}

function shopName(host: string): string {
  if (host.includes("elsetantanou")) return "El Setanta Nou";
  if (/amazon\./.test(host)) return "Amazon";
  if (host.includes("fnac")) return "FNAC";
  if (host.includes("dvdgo")) return "DVDGO";
  if (host.includes("elcorteingles")) return "El Corte Inglés";
  if (host.includes("casadellibro")) return "Casa del Libro";
  if (host.includes("todostuslibros")) return "Todos tus libros";
  if (host.includes("zavvi")) return "Zavvi";
  return host.replace(/^www\./, "");
}

// ---------- lectores por tienda ----------

function parseSetanta(html: string): Partial<Product> {
  const h1 = clean(/<h1[^>]*itemprop=["']name["'][^>]*>([\s\S]*?)<\/h1>/i.exec(html)?.[1]) ||
    meta(html, "og:title");
  const priceRaw = /itemprop=["']price["'][^>]*>([^<]+)</i.exec(html)?.[1];
  const avail = /itemprop=["']availability["'][^>]*href=["'][^"']*\/(\w+)["'][^>]*>([^<]*)</i.exec(html);
  const ref = /class=["']referencia["'][^>]*>\s*Ref\.?\s*([0-9A-Za-z-]+)/i.exec(html)?.[1] || null;
  return {
    title: h1,
    image: meta(html, "og:image"),
    price: parsePrice(priceRaw),
    availability: availabilityFrom(avail?.[1]),
    availability_text: clean(avail?.[2]),
    ean: ref && /^\d{8,14}$/.test(ref) ? ref : null,
  };
}

// Cualquier tienda con datos estructurados (JSON-LD, microdatos u Open Graph)
function parseGeneric(html: string): Partial<Product> {
  const out: Partial<Product> = {};
  const blocks = html.match(/<script[^>]+application\/ld\+json[^>]*>[\s\S]*?<\/script>/gi) || [];
  const nodes: any[] = [];
  const collect = (n: any) => {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) return n.forEach(collect);
    nodes.push(n);
    if (n["@graph"]) collect(n["@graph"]);
  };
  for (const b of blocks) {
    try {
      collect(JSON.parse(b.replace(/^<script[^>]*>|<\/script>$/gi, "")));
    } catch { /* JSON-LD roto: se ignora */ }
  }
  const product = nodes.find((n) => [].concat(n["@type"] || []).some((t: string) => /product|book|movie|musicalbum/i.test(t)));
  if (product) {
    const offers = [].concat(product.offers || []).flatMap((o: any) => o?.offers ? [].concat(o.offers) : [o]);
    const offer: any = offers[0] || {};
    out.title = clean(product.name);
    const img = [].concat(product.image || [])[0] as any;
    out.image = typeof img === "string" ? img : img?.url || null;
    out.price = parsePrice(offer.price ?? offer.lowPrice ?? product.offers?.lowPrice);
    out.currency = offer.priceCurrency || "EUR";
    out.availability = availabilityFrom(offer.availability);
    out.ean = product.gtin13 || product.gtin || product.isbn || product.gtin12 || null;
  }
  out.title ||= meta(html, "og:title") || clean(/<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html)?.[1]);
  out.image ||= meta(html, "og:image");
  out.price ??= parsePrice(
    meta(html, "product:price:amount") || meta(html, "og:price:amount") || meta(html, "price") ||
      /itemprop=["']price["'][^>]*content=["']([^"']+)["']/i.exec(html)?.[1] ||
      /itemprop=["']price["'][^>]*>([^<]+)</i.exec(html)?.[1],
  );
  if (!out.availability || out.availability === "unknown") {
    out.availability = availabilityFrom(
      meta(html, "product:availability") || meta(html, "og:availability") ||
        /itemprop=["']availability["'][^>]*(?:href|content)=["']([^"']+)["']/i.exec(html)?.[1],
    );
  }
  return out;
}

function amazonAsin(url: URL): string | null {
  return /\/(?:dp|gp\/product|gp\/aw\/d|exec\/obidos\/asin)\/([A-Z0-9]{10})/i.exec(url.pathname)?.[1]?.toUpperCase() || null;
}

function checkUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(String(raw || "").trim());
  } catch {
    throw new Error("El enlace no es válido.");
  }
  if (!/^https?:$/.test(url.protocol)) throw new Error("Solo se admiten enlaces http(s).");
  const host = url.hostname.toLowerCase();
  if (
    host === "localhost" || !host.includes(".") || /^(\d+\.){3}\d+$/.test(host) || host.includes(":") ||
    host.endsWith(".internal") || host.endsWith(".local") || host.endsWith(".supabase.co")
  ) throw new Error("Ese enlace no está permitido.");
  return url;
}

async function readProduct(rawUrl: string): Promise<Product> {
  const url = checkUrl(rawUrl);
  const host = url.hostname.toLowerCase();
  const shop = shopName(host);

  if (/(^|\.)amazon\.|amzn\./.test(host)) {
    return {
      shop, url: url.toString(), title: null, image: null, price: null, currency: "EUR",
      availability: "unknown", availability_text: null, ean: null, format: null,
      asin: amazonAsin(url), manual: true,
    };
  }

  const res = await fetch(url, {
    headers: { "User-Agent": USER_AGENT, "Accept": "text/html,application/xhtml+xml", "Accept-Language": "es-ES,es;q=0.9" },
    redirect: "follow",
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`La tienda respondió ${res.status}.`);
  const html = (await res.text()).slice(0, MAX_HTML);

  const generic = parseGeneric(html);
  const specific = host.includes("elsetantanou") ? parseSetanta(html) : {};
  const merged: Partial<Product> = { ...generic };
  for (const [k, v] of Object.entries(specific)) {
    if (v !== null && v !== undefined && !(k === "availability" && v === "unknown")) (merged as any)[k] = v;
  }
  const fullTitle = merged.title || null;
  return {
    shop,
    url: url.toString(),
    title: stripFormat(fullTitle),
    image: merged.image ? new URL(merged.image, url).toString() : null,
    price: merged.price ?? null,
    currency: merged.currency || "EUR",
    availability: merged.availability || "unknown",
    availability_text: merged.availability_text || null,
    ean: merged.ean ? String(merged.ean) : null,
    format: detectFormat(fullTitle),
  };
}

// ---------- revisión de precios ----------

async function checkWatches(db: SupabaseClient, userId: string | null, ids: string[] | null) {
  let q = db.from("price_watches").select("*").eq("active", true).order("last_checked_at", { ascending: true, nullsFirst: true });
  if (userId) q = q.eq("user_id", userId);
  if (ids?.length) q = q.in("id", ids.slice(0, 50));
  const { data: watches, error } = await q.limit(200);
  if (error) throw error;

  const results: { id: string; ok: boolean; price?: number | null; alert?: string | null; error?: string }[] = [];
  for (const w of watches || []) {
    if (w.manual) continue; // Amazon: se sigue en Keepa
    const now = new Date().toISOString();
    try {
      const p = await readProduct(w.url);
      const prev = w.last_price === null ? null : Number(w.last_price);
      const target = w.target_price === null ? null : Number(w.target_price);
      let alert: string | null = null;
      if (p.price !== null && prev !== null && p.price < prev) alert = "drop";
      if (p.price !== null && target !== null && p.price <= target && (prev === null || prev > target)) alert = "target";
      if (p.availability === "in_stock" && w.last_availability === "out_of_stock") alert = alert || "back_in_stock";

      const update: Record<string, unknown> = {
        last_price: p.price ?? w.last_price,
        last_availability: p.availability,
        last_availability_text: p.availability_text,
        last_checked_at: now,
        last_error: p.price === null ? "No se encontró el precio en la página." : null,
      };
      if (p.price !== null && (w.lowest_price === null || p.price < Number(w.lowest_price))) update.lowest_price = p.price;
      if (p.price !== null && prev !== null && p.price !== prev) {
        update.previous_price = prev;
        update.last_change_at = now;
      }
      if (alert) {
        update.alert = alert;
        update.alert_old_price = prev;
        update.alert_at = now;
        update.alert_seen = false;
      }
      await db.from("price_watches").update(update).eq("id", w.id);
      if (p.price !== null || p.availability !== "unknown") {
        await db.from("price_history").insert({ watch_id: w.id, user_id: w.user_id, price: p.price, availability: p.availability });
      }
      results.push({ id: w.id, ok: true, price: p.price, alert });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await db.from("price_watches").update({ last_checked_at: now, last_error: msg }).eq("id", w.id);
      results.push({ id: w.id, ok: false, error: msg });
    }
    await new Promise((r) => setTimeout(r, 800)); // sin prisas, para no molestar a las tiendas
  }
  return results;
}


// ---------- búsqueda ampliada (segunda mano y otras ediciones) ----------
// Desde Supabase responden Wallapop (API pública) y el buscador del Setanta.
// Vinted, eBay, FNAC, Todocolección y DVDGO bloquean servidores: la app pone botones de búsqueda.

interface Offer {
  source: string;
  external_id: string;
  title: string;
  price: number | null;
  url: string;
  image: string | null;
  location: string | null;
}

function normalize(s: string): string {
  return String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}
const STOP = new Set(["el", "la", "los", "las", "un", "una", "de", "del", "en", "y", "the", "of", "and", "a", "serie", "completa", "blu", "ray", "dvd", "4k", "uhd", "edicion"]);
function keyWords(query: string): string[] {
  return normalize(query).split(" ").filter((w) => w.length > 1 && !STOP.has(w));
}
// Un anuncio vale si contiene todas las palabras importantes del título
function relevant(title: string, words: string[]): boolean {
  const t = " " + normalize(title) + " ";
  return words.length > 0 && words.every((w) => t.includes(" " + w + " ") || (w.length > 4 && t.includes(w)));
}

const FORMATS: [string, RegExp][] = [
  ["vhs", /\bvhs\b/], ["dvd", /\bdvd\b/], ["bluray", /\bblu ?ray\b|\bbd\b/], ["4k", /\b4k\b|\buhd\b/], ["laserdisc", /\blaser ?disc\b/],
];
function formatsIn(text: string): Set<string> {
  const t = normalize(text);
  return new Set(FORMATS.filter(([, re]) => re.test(t)).map(([k]) => k));
}
// Descarta merchandising y, si sigues una edición concreta, los anuncios que dicen ser de otro formato
function fitsItem(title: string, category: string, editions: Set<string>): boolean {
  const t = normalize(title);
  const junk = /\b(poster|cartel|camiseta|figura|funko|llavero|taza|guion|press ?book|lobby)\b/;
  if (junk.test(t)) return false;
  if (!["book", "comic"].includes(category) && /\b(libro|novela|comic)\b/.test(t)) return false;
  if (category !== "music" && /\b(banda sonora|soundtrack|vinilo)\b/.test(t)) return false;
  if (!editions.size) return true;
  // Formato estricto: el anuncio tiene que decir que es el mismo formato que sigues
  const f = formatsIn(title);
  if (!f.size || ![...f].some((x) => editions.has(x))) return false;
  if (f.has("4k") && !editions.has("4k")) return false; // un 4K no es la edición en Blu-ray
  return true;
}
const FORMAT_WORD: Record<string, string> = { bluray: "blu-ray", "4k": "4k", dvd: "dvd", vhs: "vhs", laserdisc: "laserdisc" };

async function wallapopSearch(query: string): Promise<Offer[]> {
  const url = `https://api.wallapop.com/api/v3/search?keywords=${encodeURIComponent(query)}&source=search_box&latitude=40.4168&longitude=-3.7038&order_by=most_relevance`;
  const res = await fetch(url, {
    headers: { "User-Agent": USER_AGENT, "X-DeviceOS": "0", "Accept": "application/json", "Accept-Language": "es-ES,es;q=0.9" },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Wallapop respondió ${res.status}`);
  const j: any = await res.json();
  const items: any[] = j?.data?.section?.payload?.items || [];
  return items.filter((i) => !i?.reserved?.flag).map((i) => ({
    source: "Wallapop",
    external_id: String(i.id),
    title: String(i.title || ""),
    price: parsePrice(i.price?.amount),
    url: `https://es.wallapop.com/item/${i.web_slug}`,
    image: i.images?.[0]?.urls?.medium || i.images?.[0]?.urls?.small || null,
    location: i.location?.city || null,
  }));
}

async function setantaSearch(query: string): Promise<Offer[]> {
  const res = await fetch(`https://www.elsetantanou.com/producto/listadobuscar?buscar=${encodeURIComponent(query)}`, {
    headers: { "User-Agent": USER_AGENT, "Accept-Language": "es-ES,es;q=0.9" },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`El Setanta respondió ${res.status}`);
  const html = await res.text();
  return html.split('id="panel-producto-').slice(1, 25).map((blk) => {
    const id = /^(\d+)/.exec(blk)?.[1] || "";
    const name = decodeEntities(/itemprop=["']name["'][^>]*content=["']([^"']+)["']/i.exec(blk)?.[1] || "");
    const href = /itemprop=["']url["'][^>]*content=["']([^"']+)["']/i.exec(blk)?.[1] || /href=["'](\/products\/[^"']+)["']/i.exec(blk)?.[1] || "";
    const img = /<img[^>]+src=["']([^"']+)["']/i.exec(blk)?.[1] || null;
    const price = parsePrice(/itemprop=["']price["'][^>]*content=["']([^"']+)["']/i.exec(blk)?.[1] || /class=["']precio["'][^>]*>([^<]+)</i.exec(blk)?.[1]);
    const avail = clean(/class=["']disponibilidad disponibilidad-\d+["'][^>]*>([^<]*)</i.exec(blk)?.[1]);
    return {
      source: "El Setanta Nou",
      external_id: id,
      title: name + (avail ? ` · ${avail}` : ""),
      price,
      url: href ? new URL(href, "https://www.elsetantanou.com").toString() : "",
      image: img ? new URL(img, "https://www.elsetantanou.com").toString() : null,
      location: null,
    };
  }).filter((o) => o.external_id && o.url);
}

async function searchItem(db: SupabaseClient, item: any, search: any, watches: any[]) {
  // Por defecto, el título sin lo que va entre paréntesis (los anuncios suelen ser más cortos)
  const query = String(search?.query || String(item.title || "").replace(/\s*\([^)]*\)\s*/g, " ") || item.title || "").replace(/\s+/g, " ").trim();
  const words = keyWords(query);
  const editions = new Set<string>(watches.flatMap((w) => [...formatsIn(String(w.edition || ""))]));
  // Si sigues un formato, se busca con él (p. ej. "ulises 31 dvd"), salvo que ya lo lleve tu texto
  const fmtWord = [...editions].map((e) => FORMAT_WORD[e]).find(Boolean);
  const searchText = fmtWord && !formatsIn(query).size ? `${query} ${fmtWord}` : query;
  const found: Offer[] = [];
  const errors: string[] = [];
  for (const [name, fn] of [["Wallapop", wallapopSearch], ["El Setanta Nou", setantaSearch]] as const) {
    try {
      found.push(...(await fn(searchText)).filter((o) => o.price !== null && relevant(o.title, words) && fitsItem(o.title, item.category, editions)));
    } catch (e) {
      errors.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const watchedUrls = new Set(watches.map((w) => String(w.url).split("?")[0]));
  const offers = found.filter((o) => !watchedUrls.has(o.url.split("?")[0])).slice(0, 40);

  // Umbral del aviso: tu precio objetivo más bajo o, si no hay, el mejor precio nuevo
  const targets = watches.map((w) => w.target_price).filter((v) => v !== null).map(Number);
  const news = watches.map((w) => w.last_price).filter((v) => v !== null).map(Number);
  const threshold = targets.length ? Math.min(...targets) : news.length ? Math.min(...news) : null;
  const firstSearch = !search?.last_search_at;

  const { data: existing } = await db.from("market_offers").select("id, source, external_id, price").eq("item_id", item.id);
  const known = new Map((existing || []).map((o: any) => [`${o.source}|${o.external_id}`, o]));
  const now = new Date().toISOString();
  let alerts = 0;
  for (const o of offers) {
    const key = `${o.source}|${o.external_id}`;
    const prev: any = known.get(key);
    const cheap = threshold !== null && o.price !== null && o.price < threshold;
    const isAlert = !firstSearch && cheap && (!prev || (prev.price !== null && o.price! < Number(prev.price)));
    if (isAlert) alerts++;
    const row: Record<string, unknown> = {
      user_id: item.user_id, item_id: item.id, source: o.source, external_id: o.external_id, title: o.title.slice(0, 300),
      price: o.price, url: o.url, image: o.image, location: o.location, last_seen_at: now, active: true,
    };
    if (!prev) row.first_seen_at = now;
    if (isAlert) Object.assign(row, { alert_seen: false, alert_at: now, alert_old_price: prev ? prev.price : threshold });
    await db.from("market_offers").upsert(row, { onConflict: "item_id,source,external_id" });
    known.delete(key);
  }
  // Lo que ya no aparece se marca como retirado (solo de las webs que han respondido)
  const okSources = new Set(["Wallapop", "El Setanta Nou"].filter((s) => !errors.some((e) => e.startsWith(s))));
  const gone = [...known.values()].filter((o: any) => okSources.has(o.source)).map((o: any) => o.id);
  if (gone.length) await db.from("market_offers").update({ active: false }).in("id", gone);
  await db.from("market_searches").upsert({ item_id: item.id, user_id: item.user_id, query: search?.query || null, last_search_at: now, last_error: errors.join(" · ") || null }, { onConflict: "item_id" });
  return { item_id: item.id, offers: offers.length, alerts, errors };
}

async function runSearches(db: SupabaseClient, userId: string | null, itemIds: string[] | null, deadline: number) {
  let q = db.from("media_items").select("id, user_id, title, category").eq("to_buy", true);
  if (userId) q = q.eq("user_id", userId);
  if (itemIds?.length) q = q.in("id", itemIds.slice(0, 20));
  const { data: items, error } = await q.limit(500);
  if (error) throw error;
  const ids = (items || []).map((i: any) => i.id);
  if (!ids.length) return [];
  const { data: searches } = await db.from("market_searches").select("*").in("item_id", ids);
  const { data: watches } = await db.from("price_watches").select("item_id, url, last_price, target_price, edition").in("item_id", ids);
  const sMap = new Map((searches || []).map((s: any) => [s.item_id, s]));
  const ordered = [...(items || [])]
    .filter((i: any) => sMap.get(i.id)?.enabled !== false)
    .sort((a: any, b: any) => String(sMap.get(a.id)?.last_search_at || "").localeCompare(String(sMap.get(b.id)?.last_search_at || "")));
  const results = [];
  for (const item of ordered) {
    if (Date.now() > deadline) break; // lo que falte se busca en la próxima vuelta
    results.push(await searchItem(db, item, sMap.get(item.id), (watches || []).filter((w: any) => w.item_id === item.id)));
    await new Promise((r) => setTimeout(r, 600));
  }
  return results;
}

Deno.serve(async (req) => {
  const cors = corsHeaders(req.headers.get("Origin") || "");
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (req.method !== "POST") return json(405, { error: "Usa POST." }, cors);

  const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
  const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
  const CRON_SECRET = Deno.env.get("CRON_SECRET") || "";

  // ¿Quién llama?
  const isCron = CRON_SECRET.length >= 16 && req.headers.get("x-cron-secret") === CRON_SECRET;
  let userId: string | null = null;
  if (!isCron) {
    const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    const auth = createClient(SUPABASE_URL, ANON_KEY);
    const { data } = await auth.auth.getUser(token);
    if (!data?.user) return json(401, { error: "Inicia sesión en Media Tracker." }, cors);
    userId = data.user.id;
  }

  let body: any = {};
  try {
    body = await req.json();
  } catch { /* cuerpo vacío */ }

  try {
    if (body.action === "preview") {
      if (!userId) return json(403, { error: "Solo para usuarios." }, cors);
      const urls: string[] = (Array.isArray(body.urls) ? body.urls : [body.url]).filter(Boolean).slice(0, 25);
      const products = [];
      for (const u of urls) {
        try {
          products.push({ ok: true, ...(await readProduct(u)) });
        } catch (e) {
          products.push({ ok: false, url: u, error: e instanceof Error ? e.message : String(e) });
        }
      }
      return json(200, { products }, cors);
    }

    if (body.action === "check") {
      const started = Date.now();
      const db = createClient(SUPABASE_URL, SERVICE_KEY);
      const ids = Array.isArray(body.watch_ids) ? body.watch_ids.map(String) : null;
      const results = await checkWatches(db, userId, ids);
      // La revisión completa (sin ids concretos) también hace la búsqueda ampliada, con tope de tiempo
      const searches = ids ? [] : await runSearches(db, userId, null, started + 110_000);
      return json(200, { checked: results.length, results, searched: searches.length }, cors);
    }

    if (body.action === "search") {
      if (!userId) return json(403, { error: "Solo para usuarios." }, cors);
      const db = createClient(SUPABASE_URL, SERVICE_KEY);
      const itemIds = Array.isArray(body.item_ids) ? body.item_ids.map(String) : body.item_id ? [String(body.item_id)] : null;
      if (!itemIds?.length) return json(400, { error: "Falta el artículo." }, cors);
      const searches = await runSearches(db, userId, itemIds, Date.now() + 100_000);
      return json(200, { searches }, cors);
    }

    return json(400, { error: "Acción desconocida." }, cors);
  } catch (e) {
    console.error(e);
    return json(500, { error: e instanceof Error ? e.message : "Error interno." }, cors);
  }
});
