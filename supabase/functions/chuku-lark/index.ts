// chuku-lark: reads from Lark (or Feishu) with the app credentials in LARK_APP_ID / LARK_APP_SECRET.
// Reads tables only, never changes them. The one thing it sends to Lark are the Inbound Log messages (and their photos)
// through each group's own bot link. Never returns the credentials, the Lark token or a bot link.
// Body: { action: "probe" }                    is the hookup alive, and which files can the app see
//       { action: "tables", base: "<Base link or app token>" }   tables, fields and row counts of one Base
//       { action: "rows", base, table: "tbl...", fields?: [names], find?: [texts], limit?: n }   rows of one table as plain text
//       { action: "locations", skus: ["TOY-DL-0048", ...], products?: ["JIE STAR ...", ...] }   shelf locations of those
//                                                     SKUs, from the internal master (Lark). With products (names as the
//                                                     slips print them) it also answers, for the names on the approved match
//                                                     list (table sku_matches), the SKU and its shelves. A SKU on the bundle
//                                                     list (table sku_bundles) is answered with the shelves of its items:
//                                                     bundles: { sku: [{ sku, qty, bins }] }, every item has to be picked.
//       { action: "photos", skus: ["TOY-DL-0048"] }   product photos of those SKUs. Each photo is copied once from Lark
//                                                     into this project's own storage (bucket sku-photos) and served from there
//       { action: "inbound_run" }             every 5 minutes, sync key only: new products to the shops' chats, then the SKU check
//       { action: "inbound_..." }            the settings on the Keys page (signed-in allowed user only)
// Called with x-sync-key (value in chuku_settings) or by a signed-in allowed user.
// "locations" and "photos" need no sign-in: the public label sorter shows shelves and product photos on its count
// list. They answer only for the SKU codes they are given, with shelf codes and photo links (no names, stock or costs).
import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const APP_ID = (Deno.env.get("LARK_APP_ID") ?? "").trim();
const APP_SECRET = (Deno.env.get("LARK_APP_SECRET") ?? "").trim();
const HOSTS = ["https://open.larksuite.com", "https://open.feishu.cn"];   // Lark first, then Feishu
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-sync-key",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

let cache: { host: string; token: string; until: number } | null = null;
async function larkToken(): Promise<{ host: string; token: string; tried: any[] }> {
  if (cache && Date.now() < cache.until) return { host: cache.host, token: cache.token, tried: [] };
  if (!APP_ID || !APP_SECRET) throw new Error("LARK_APP_ID / LARK_APP_SECRET are not set");
  const tried: any[] = [];
  for (const host of HOSTS) {
    const r = await fetch(`${host}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: "POST", headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ app_id: APP_ID, app_secret: APP_SECRET }), signal: AbortSignal.timeout(15000),
    });
    const b: any = await r.json().catch(() => ({}));
    tried.push({ host, http: r.status, code: b.code ?? null, msg: b.msg ?? null });
    if (r.ok && b.code === 0 && b.tenant_access_token) {
      cache = { host, token: b.tenant_access_token, until: Date.now() + Math.max(60, (Number(b.expire) || 7200) - 300) * 1000 };
      return { host, token: b.tenant_access_token, tried };
    }
  }
  const e: any = new Error("Lark did not accept the App ID / App Secret"); e.tried = tried; throw e;
}
async function lark(path: string, ms = 30000): Promise<{ http: number; code: number | null; msg: string | null; data: any }> {
  const { host, token } = await larkToken();
  const r = await fetch(host + path, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(ms) });
  const b: any = await r.json().catch(() => ({}));
  return { http: r.status, code: b.code ?? null, msg: b.msg ?? null, data: b.data ?? null };
}
async function pages(path: string, max = 5): Promise<{ items: any[]; err: any }> {
  const items: any[] = []; let pt = "";
  for (let i = 0; i < max; i++) {
    const res = await lark(`${path}${path.includes("?") ? "&" : "?"}page_size=100${pt ? "&page_token=" + encodeURIComponent(pt) : ""}`);
    if (res.code !== 0) return { items, err: { http: res.http, code: res.code, msg: res.msg } };
    items.push(...(res.data?.items ?? res.data?.files ?? []));
    if (!res.data?.has_more) break; pt = res.data.page_token ?? res.data.next_page_token ?? ""; if (!pt) break;
  }
  return { items, err: null };
}
// A Base link looks like https://x.larksuite.com/base/<token>?table=tbl... or .../wiki/<token>
function parseBase(input: string): { kind: "base" | "wiki"; token: string } | null {
  const s = String(input || "").trim(); if (!s) return null;
  const m = s.match(/\/(base|wiki)\/([A-Za-z0-9]+)/);
  if (m) return { kind: m[1] as "base" | "wiki", token: m[2] };
  if (/^[A-Za-z0-9]{10,}$/.test(s)) return { kind: "base", token: s };
  return null;
}
// The app token of a Base, from a /base/ link, a bare token, or a /wiki/ page that holds a Base.
async function baseToken(input: string): Promise<{ appToken?: string; via?: any; fail?: any }> {
  const p = parseBase(input); if (!p) return { fail: { error: "give the Base link or its token as base" } };
  if (p.kind === "base") return { appToken: p.token, via: null };
  const node = await lark(`/open-apis/wiki/v2/spaces/get_node?token=${encodeURIComponent(p.token)}`);
  if (node.code !== 0) return { fail: { ok: false, step: "wiki lookup", lark: { http: node.http, code: node.code, msg: node.msg } } };
  const via = { wiki_title: node.data?.node?.title, obj_type: node.data?.node?.obj_type };
  if (node.data?.node?.obj_type !== "bitable") return { fail: { ok: false, step: "wiki lookup", note: "that wiki page is not a Base", via } };
  return { appToken: node.data.node.obj_token, via };
}
// One cell as plain text, whatever shape Lark gives it (text runs, people, links, lookups, numbers).
function flat(v: any): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return v.map(flat).filter(Boolean).join(v.every((x) => x && typeof x === "object" && "text" in x && !("record_ids" in x)) ? "" : ", ");
  if (typeof v === "object") {
    if ("value" in v && "type" in v) return flat(v.value);
    if (v.text === "" && !v.name && !v.link) return "";         // an empty piece of text
    for (const k of ["text", "name", "full_address", "link"]) if (typeof v[k] === "string" && v[k]) return v[k];
    if (Array.isArray(v.text_arr)) return v.text_arr.join(", ");
    if (Array.isArray(v.link_record_ids)) return v.link_record_ids.join(", ");
    return JSON.stringify(v);
  }
  return String(v);
}

// ---- shelf locations and photos by SKU (the two actions open without sign-in) ----
// The label sorter's shelves and photos come from the internal master in Lark: every product of every shop, one row
// per SKU. Nothing else is read for them: no 4Seller, and not the older SKU table, whose shelves are out of date.
const MASTER_BASE = "S6XdboWsgaeLJxsbGk2lTFIigFb", MASTER_TABLE = "tbloS3SUzGm8pA4W";
// The older list: every product from before the internal master. Only the Inbound Log still reads it.
const SKU_BASE = "S7m7bso5DaFEyDsX4lZlPuwugpd", SKU_TABLE = "tblsi49Ofp4iR1Ra";
// Each shop's own sheet. items: the tab Lark fills about once an hour with the master's products for that shop (read-only
// copy, so a product gets a new row id when it comes back). people: its Assistants tab.
type Sheet = { base: string; items: string; people: string };
const SHEETS: Record<string, Sheet> = {
  shopbluefish: { base: SKU_BASE, items: "tblI9lRsYM8S58iJ", people: "tblqkweAC9wV8mHA" },
  routetcg: { base: "ZjwJbYmXaaqvQVsBPpUlr6qGg1f", items: "tblIRyh8qD26strC", people: "tblIH34lirl8VtrM" },
};
const F_SKU = "SKU编码 SKU Code", F_LOC = "库位 Locations", F_IMG = "商品图片 Product Image";
const skuKey = (v: unknown) => String(v ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");   // TOY-BK0141-A = TOY-BK-0141-A
type SkuImage = { token: string; name: string; tmp: string };   // tmp: Lark's own "give me a temporary link" address for this file
type SkuRow = { shelves: string[]; images: SkuImage[]; older: SkuImage[] };   // older: not filled any more (it was the older list's photos)
// The whole master table, or an error: a part of it, or an empty answer, would show products as "not in Lark".
async function readMaster(): Promise<Map<string, SkuRow>> {
  const map = new Map<string, SkuRow>(); let pt = ""; let n = 0, sawSku = false, sawLoc = false, sawIds = false, whole = false;
  for (let i = 0; i < 40; i++) {
    // 20 seconds at most: the label sorter waits 30, and the last good list has to reach it before that.
    const res = await lark(`/open-apis/bitable/v1/apps/${MASTER_BASE}/tables/${MASTER_TABLE}/records?page_size=500${pt ? "&page_token=" + encodeURIComponent(pt) : ""}`, 20000);
    if (res.code !== 0) throw new Error(`Lark did not return the master table (${res.code ?? res.http}: ${res.msg ?? ""})`);
    for (const r of res.data?.items ?? []) {
      n++; if (F_SKU in (r.fields ?? {})) sawSku = true; if (F_LOC in (r.fields ?? {})) sawLoc = true;
      const k = skuKey(flat(r.fields?.[F_SKU])); if (!k) continue;
      const row = map.get(k) ?? { shelves: [], images: [], older: [] };
      // A shelf code is never a Lark row id: one of those means Lark gave the link itself, not its text.
      for (const x of flat(r.fields?.[F_LOC]).split(/[,，;；、\s]+/).map((x) => x.trim()).filter(Boolean)) { if (/^rec[A-Za-z0-9]{6,40}$/.test(x)) sawIds = true; else if (!row.shelves.includes(x)) row.shelves.push(x); }
      const att = r.fields?.[F_IMG];
      for (const a of Array.isArray(att) ? att : []) if (a?.file_token && !row.images.some((im) => im.token === a.file_token)) row.images.push({ token: String(a.file_token), name: String(a.name ?? ""), tmp: String(a.tmp_url ?? "") });
      map.set(k, row);
    }
    if (!res.data?.has_more) { whole = true; break; }
    pt = res.data.page_token ?? ""; if (!pt) break;
  }
  if (!whole) throw new Error("Lark gave only a part of the master table");
  if (!n) throw new Error("Lark gave an empty master table");
  // A column renamed in Lark must not look like "no shelves anywhere": say so, and the sorter keeps its Boxes column.
  if (!sawSku || !sawLoc) throw new Error(`the master table has no "${!sawSku ? F_SKU : F_LOC}" column (renamed in Lark?)`);
  if (sawIds) throw new Error(`Lark gave row ids, not shelf codes, for "${F_LOC}" (column type changed?)`);
  return map;
}
// Lark is asked for the table at most once every 2 minutes, and by one question at a time. When it cannot be read,
// Lark is left alone for 20 seconds and the last good list is used (the answer says how old it is). That list is only
// this worker's own memory: a worker that starts while Lark cannot be read has none, and says so.
const SKU_FRESH = 2 * 60 * 1000, SKU_KEEP = 30 * 60 * 1000;
let skuCache: { map: Map<string, SkuRow>; at: number } | null = null;
let skuFail: { at: number; e: unknown } | null = null, skuReading: Promise<Map<string, SkuRow>> | null = null;
async function skuList(): Promise<{ map: Map<string, SkuRow>; at: number }> {
  const kept = () => skuCache && Date.now() - skuCache.at < SKU_KEEP ? skuCache : null;
  if (skuCache && Date.now() - skuCache.at < SKU_FRESH) return skuCache;
  if (skuFail && Date.now() - skuFail.at < 20_000) { const old = kept(); if (old) return old; throw skuFail.e; }
  skuReading ??= readMaster().finally(() => { skuReading = null; });
  try { const map = await skuReading; skuCache = { map, at: Date.now() }; skuFail = null; return skuCache; }
  catch (e) {
    skuFail = { at: Date.now(), e };
    const old = kept(); if (!old) throw e;
    console.error("the master could not be read for the label sorter, the last good list is used:", String((e as Error)?.message ?? e));
    return old;
  }
}
const skuMap = async () => (await skuList()).map;

// ---- the approved match list and the bundle list (both kept on the Keys page), for the public lookup ----
// A slip that prints no SKU, or one Lark does not have: the product's name on the approved match list gives its SKU.
// nameKey has to stay the same as in chuku-4seller, which saves the keys.
const NAME_MAX = 200;
function nameKey(v: unknown): string {
  let s = String(v ?? "").slice(0, NAME_MAX).normalize("NFKC").replace(/\s+/g, " ").trim();
  s = s.replace(/^[XYZ]\s?(?:\d{1,2}\s?[-\u2013\u2014]|[-\u2013\u2014](?!\s?(?:wing|large|small|long|ray|men|shaped?|axis)\b))\s?/i, "");
  const m = s.match(/^(.{6,}?)\s?\*\s?[KNCZ](?![A-Za-z])/i); if (m) s = m[1];
  return s.toLowerCase().replace(/(?<!\d)[.:\/-]|[.:\/-](?!\d)|[^\p{L}\p{N}.:\/+-]/gu, "");
}
type MatchRow = { sku: string | null; status: string };
let matchMem: { read: number; map: Map<string, MatchRow> } | null = null;      // remembered for 20 seconds
async function matchesNow(): Promise<Map<string, MatchRow>> {
  if (matchMem && Date.now() - matchMem.read < 20_000) return matchMem.map;
  const map = new Map<string, MatchRow>();
  for (let from = 0; from < 20_000; from += 1000) {
    const { data, error } = await admin.from("sku_matches").select("name_key, sku, status").order("name_key").range(from, from + 999);
    if (error) throw new Error("the match list could not be read: " + error.message);
    for (const r of data ?? []) map.set(String(r.name_key), { sku: r.sku == null ? null : String(r.sku), status: String(r.status) });
    if ((data ?? []).length < 1000) break;
  }
  matchMem = { read: Date.now(), map };
  return map;
}
type Part = { sku: string; qty: number };
let bundleMem: { read: number; map: Map<string, Part[]> } | null = null;      // remembered for 20 seconds; the last list, or none, when it cannot be read
async function bundlesNow(): Promise<Map<string, Part[]>> {
  if (bundleMem && Date.now() - bundleMem.read < 20_000) return bundleMem.map;
  const { data, error } = await admin.from("sku_bundles").select("sku_key, parts").limit(1000);
  if (error) return bundleMem?.map ?? new Map();
  bundleMem = { read: Date.now(), map: new Map((data ?? []).filter((r) => Array.isArray(r.parts) && r.parts.length).map((r) => [String(r.sku_key), r.parts as Part[]])) };
  return bundleMem.map;
}
type Found = { bins: string[]; parts: { sku: string; qty: number; bins: string[] }[] | null };
// A SKU's shelves. A shelf the master itself gives for the SKU wins; a bundle gets the shelves of its items. bins is
// every shelf of every item, and empty when an item has none: part of a bundle must never look like all of it.
// null = the master does not have the SKU and it is not a bundle.
function find(sku: string, map: Map<string, SkuRow>, bundles: Map<string, Part[]>): Found | null {
  const own = map.get(skuKey(sku))?.shelves, bundle = own?.length ? undefined : bundles.get(skuKey(sku));
  if (!bundle) return own ? { bins: own, parts: null } : null;
  const parts = bundle.map((p) => ({ sku: String(p?.sku ?? ""), qty: Number(p?.qty) || 1, bins: map.get(skuKey(p?.sku))?.shelves ?? [] }));
  return { bins: parts.every((p) => p.bins.length) ? [...new Set(parts.flatMap((p) => p.bins))] : [], parts };
}
// Links that open the given attachment files without a Lark sign-in. Lark's links are valid for 24 hours; each one is
// remembered here for 12, so repeat questions cost no Lark calls. Each file is asked through the address Lark gave with
// the record (it carries the table permission Lark wants for Base attachments), at most 4 files at a time.
const linkCache = new Map<string, { url: string; until: number }>();
async function tmpLinks(images: SkuImage[]): Promise<{ links: Map<string, string>; err: any }> {
  const links = new Map<string, string>(); let err: any = null; const now = Date.now();
  const todo: SkuImage[] = [];
  for (const im of images) {
    const hit = linkCache.get(im.token);
    if (hit && hit.until > now) links.set(im.token, hit.url);
    else if (!todo.some((t) => t.token === im.token)) todo.push(im);
  }
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const im = todo[next++];
      const m = im.tmp.match(/^https?:\/\/[^/]+(\/open-apis\/drive\/v1\/medias\/batch_get_tmp_download_url\?.*)$/);
      const res = await lark(m ? m[1] : `/open-apis/drive/v1/medias/batch_get_tmp_download_url?file_tokens=${encodeURIComponent(im.token)}`);
      if (res.code !== 0) { err = { http: res.http, code: res.code, msg: res.msg }; continue; }
      const u = (res.data?.tmp_download_urls ?? []).find((x: any) => x?.tmp_download_url);
      if (u) { links.set(im.token, u.tmp_download_url); linkCache.set(im.token, { url: u.tmp_download_url, until: Date.now() + 12 * 3600 * 1000 }); }
      else err = err ?? { http: res.http, code: res.code, msg: "Lark returned no link for " + im.name };
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  if (linkCache.size > 5000) linkCache.clear();   // keeps memory small; links are simply asked again
  return { links, err };
}

// ---- photo copies in this project's own storage ----
// A Lark photo link has to be asked for and lasts 24 hours. So each photo is copied once into the public bucket below,
// under its Lark file token, and the page loads it from there. A photo replaced in Lark has a new token, so it is
// copied again by itself. Only real images are copied (checked by their first bytes), 10 MB at most.
const BUCKET = "sku-photos";
const MAX_PHOTO = 10 * 1024 * 1024;
const MIME_EXT: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" };
const publicUrl = (name: string) => `${SUPABASE_URL}/storage/v1/object/public/${BUCKET}/${name}`;
function sniff(b: Uint8Array): string | null {
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return "image/gif";
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  return null;
}
let stored: { names: Map<string, string>; until: number } | null = null;   // Lark file token -> name of its copy
let bucketReady = false;
async function storedPhotos(): Promise<Map<string, string>> {
  if (stored && Date.now() < stored.until) return stored.names;
  const sb = createClient(SUPABASE_URL, SERVICE_KEY);
  if (!bucketReady) {
    const got = await sb.storage.getBucket(BUCKET);
    if (got.error) {
      const made = await sb.storage.createBucket(BUCKET, { public: true, fileSizeLimit: MAX_PHOTO, allowedMimeTypes: Object.keys(MIME_EXT) });
      if (made.error && !/exist/i.test(made.error.message)) throw new Error("photo storage: " + made.error.message);
    }
    bucketReady = true;
  }
  const names = new Map<string, string>();
  for (let off = 0; off < 20000; off += 1000) {
    const { data, error } = await sb.storage.from(BUCKET).list("", { limit: 1000, offset: off, sortBy: { column: "name", order: "asc" } });
    if (error) throw new Error("photo storage: " + error.message);
    for (const o of data ?? []) { const m = String(o.name).match(/^([A-Za-z0-9_-]+)\.(jpg|png|webp|gif)$/); if (m) names.set(m[1], o.name); }
    if ((data ?? []).length < 1000) break;
  }
  stored = { names, until: Date.now() + 5 * 60 * 1000 };
  return names;
}
// Copies one photo from its Lark link into the bucket. Returns the copy's name, null when the copy failed (tried again
// next time), or "" for a file that is never copied (not an image, or too big); that one keeps using its Lark link.
const neverCopy = new Set<string>();
async function copyPhoto(im: SkuImage, link: string, names: Map<string, string>): Promise<string | null> {
  if (!/^[A-Za-z0-9_-]{6,80}$/.test(im.token)) { neverCopy.add(im.token); return ""; }
  const r = await fetch(link, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) { await r.body?.cancel(); return null; }
  if (Number(r.headers.get("content-length") ?? 0) > MAX_PHOTO) { await r.body?.cancel(); neverCopy.add(im.token); return ""; }
  const bytes = new Uint8Array(await r.arrayBuffer());
  const mime = bytes.length <= MAX_PHOTO ? sniff(bytes) : null; if (!mime) { neverCopy.add(im.token); return ""; }
  const name = `${im.token}.${MIME_EXT[mime]}`;
  const { error } = await createClient(SUPABASE_URL, SERVICE_KEY).storage.from(BUCKET).upload(name, bytes, { contentType: mime, cacheControl: "31536000", upsert: true });
  if (error) return null;
  names.set(im.token, name);
  return name;
}
// The address of each photo: its copy in the bucket when there is one (made now if missing), otherwise the Lark link.
async function photoUrls(images: SkuImage[]): Promise<{ urls: Map<string, string>; err: any; storage: string | null; copied: number }> {
  const uniq: SkuImage[] = []; for (const im of images) if (!uniq.some((u) => u.token === im.token)) uniq.push(im);
  const urls = new Map<string, string>(); let names = new Map<string, string>(); let storage: string | null = null; let copied = 0;
  const stopAt = Date.now() + 12000; let left = 0;   // copying gets 12 s (the page gives up after 30); the rest is copied on a later ask
  try { names = await storedPhotos(); } catch (e) { storage = String((e as any)?.message ?? e); }
  const missing = uniq.filter((im) => !names.has(im.token));
  const { links, err } = missing.length ? await tmpLinks(missing) : { links: new Map<string, string>(), err: null };
  if (!storage) {
    const todo = missing.filter((im) => links.has(im.token) && !neverCopy.has(im.token)); let next = 0;
    const worker = async () => {
      while (next < todo.length) {
        if (Date.now() > stopAt) { left = todo.length - next; next = todo.length; break; }
        const im = todo[next++];
        try {
          // a copy that hangs counts as failed after 8 s; that photo keeps its Lark link for now
          const made = await Promise.race([copyPhoto(im, links.get(im.token)!, names), new Promise<null>((r) => setTimeout(() => r(null), 8000))]);
          if (made) copied++; else if (made === null) storage = storage ?? "a photo could not be copied: " + im.name;
        } catch (e) { storage = storage ?? String((e as any)?.message ?? e); }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    if (left) storage = storage ?? left + " photos are not copied yet";
  }
  for (const im of uniq) { const n = names.get(im.token); if (n) urls.set(im.token, publicUrl(n)); else if (links.has(im.token)) urls.set(im.token, links.get(im.token)!); }
  return { urls, err, storage, copied };
}

// ---- Inbound Log messages: a product added with the master's Lark form, posted in the inventory chat of every shop ticked on it ----
const admin = createClient(SUPABASE_URL, SERVICE_KEY);
class Fail extends Error { constructor(public status: number, message: string, public wait = true) { super(message); } }      // wait: not about one product, so the others would fail too
const must = <T>(r: { data: T | null; error: { message: string } | null }, what: string): T | null => { if (r.error) throw new Fail(500, `${what} (is chuku/inbound.sql run?): ${r.error.message}`); return r.data; };
const F_NAME = "商品名称 Product Name", F_TITLE = "销售名称 Sales Name", F_LB = "单件重量 Unit Weight (lb)";
// The form questions added for these messages are found by a word in their name, so they may be called a bit differently.
const ASKED = {
  shop: { label: "Which shop?", re: /(?<![a-z])(?:shops?|stores?)(?![a-z])|店铺|商店|网店/i },
  expected: { label: "Expected qty", re: /expected\s*(?:qty|quantity)|应到/i },
  received: { label: "Actual received", re: /actual(?:ly)?\s*received|实际入库|实收/i },
  notes: { label: "Discrepancy notes", re: /discrepanc|差异/i },
};
const shopKeyOf = (v: unknown) => String(v ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
type Person = { name: string; hours: string; id: string | null };
type Item = { record_id: string; sku: string; title: string; names: string[]; shops: string[]; weight: string; expected: string; received: string; notes: string; images: SkuImage[]; created: number; settled: boolean; old: boolean };
type Intake = { items: Item[]; all: { sku: string; names: string[] }[]; found: Record<string, string[]>; choices: string[]; people: Person[] };
const oneLine = (v: unknown) => flat(v).replace(/\s+/g, " ").trim();
// A whole tab, or an error: half a table must not look like "these products are gone".
async function wholeTab(base: string, table: string, what: string): Promise<any[]> {
  const rows: any[] = []; let pt = "";
  for (let i = 0; ; i++) {
    if (i >= 40) throw new Fail(502, `${what} in Lark has more rows than Chuku can read`);
    const res = await lark(`/open-apis/bitable/v1/apps/${base}/tables/${table}/records?page_size=500&automatic_fields=true${pt ? "&page_token=" + encodeURIComponent(pt) : ""}`);
    if (res.code !== 0) throw new Fail(502, `Lark did not return ${what} (${res.code ?? res.http}: ${res.msg ?? ""})`);
    rows.push(...(res.data?.items ?? []));
    if (!res.data?.has_more) return rows;
    pt = res.data.page_token ?? ""; if (!pt) throw new Fail(502, `Lark stopped in the middle of ${what}`);
  }
}
const columns = async (base: string, table: string, what: string): Promise<any[]> => {
  const f = await pages(`/open-apis/bitable/v1/apps/${base}/tables/${table}/fields`, 5);
  if (f.err) throw new Fail(502, `Lark did not return the columns of ${what} (${f.err.code}: ${f.err.msg ?? ""})`);
  return f.items;
};
// The master's own row id, which Lark writes into every row it copies. It stays the same when a product is taken off a
// shop and put back, so nothing goes out twice.
const F_SOURCE = "SourceID";
function masterId(v: unknown): string {
  let id = ""; try { id = atob(oneLine(v)).match(/:(rec[A-Za-z0-9]{6,40}):/)?.[1] ?? ""; } catch { /* not what Lark writes */ }
  if (!id) throw new Fail(502, "Lark's copy of the master does not say which product a row is");
  return id;
}
// Everything one shop's sheet says: the products copied into it from the master, and its assistants.
async function intake(shop: string): Promise<Intake> {
  const sheet = SHEETS[shop]; if (!sheet) throw new Fail(409, "this shop has no sheet of its own for Chuku to read yet");
  const copy = "the products copied from the master", helpers = "the Assistants tab";
  const [fields, rows, cols, staff, before] = await Promise.all([columns(sheet.base, sheet.items, copy), wholeTab(sheet.base, sheet.items, copy),
    columns(sheet.base, sheet.people, helpers), wholeTab(sheet.base, sheet.people, helpers), wholeTab(SKU_BASE, SKU_TABLE, "the older SKU table")]);
  const names: string[] = fields.map((f: any) => String(f.field_name ?? "")), gone = [F_SKU, F_NAME, F_TITLE, F_LB, F_IMG, F_SOURCE].find((f) => !names.includes(f));
  if (gone) throw new Fail(502, `the copy of the master in Lark has no column "${gone}" any more (renamed?)`);
  const found = Object.fromEntries(Object.entries(ASKED).map(([k, a]) => [k, names.filter((n) => a.re.test(n))])) as Record<string, string[]>;
  const shopField = found.shop.length === 1 ? fields.find((f: any) => f.field_name === found.shop[0]) : null;
  const choices: string[] = (shopField?.property?.options ?? []).map((o: any) => String(o?.name ?? "").trim()).filter(Boolean);
  // Products from before the master are not news, also when they get the shop only now.
  const all: Intake["all"] = before.map((r) => ({ sku: oneLine(r.fields?.[F_SKU]), names: [oneLine(r.fields?.[F_TITLE]), oneLine(r.fields?.[F_NAME])].filter(Boolean) }));
  const older = new Set(all.map((r) => skuKey(r.sku)).filter(Boolean)); if (!older.size) throw new Fail(502, `the older SKU table in Lark has no "${F_SKU}" any more (renamed?)`);
  const items: Item[] = rows.map((r) => {
    const f = r.fields ?? {}, text = (k?: string) => k ? oneLine(f[k]) : "", v = shopField ? f[shopField.field_name] : null;
    const shops = [...new Set((Array.isArray(v) ? v.map(flat) : flat(v).split(/[,，;；、]/)).map(shopKeyOf).filter(Boolean))] as string[];
    const sku = text(F_SKU).slice(0, 80), names = [text(F_TITLE), text(F_NAME)].filter(Boolean); all.push({ sku, names });
    const ms = (t: unknown) => { const n = Number(t) || 0; return n && n < 1e12 ? n * 1000 : n; }, created = ms(r.created_time), changed = ms(r.last_modified_time);
    if (!created) throw new Fail(502, "Lark did not say when the products were added");
    return { record_id: masterId(f[F_SOURCE]), sku, title: names[0] ?? "", names, shops, weight: text(F_LB).slice(0, 20), old: older.has(skuKey(sku)),
      expected: text(found.expected[0]).slice(0, 40), received: text(found.received[0]).slice(0, 40), notes: text(found.notes[0]).slice(0, 600), created,
      images: (Array.isArray(f[F_IMG]) ? f[F_IMG] : []).filter((a: any) => a?.file_token).map((a: any) => ({ token: String(a.file_token), name: String(a.name ?? ""), tmp: String(a.tmp_url ?? "") })),
      settled: Date.now() - changed > 120_000 };                       // not while Lark may still be copying it
  });
  const named = (re: RegExp) => cols.map((c: any) => String(c.field_name ?? "")).find((n) => re.test(n)), nameCol = named(/姓名|\bname\b/i), hoursCol = named(/时间|\bhours?\b/i);
  if (!nameCol) throw new Fail(502, "the Assistants tab in Lark has no Name column any more");
  const people = staff.map((r) => ({ name: oneLine(r.fields?.[nameCol]).replace(/^@/, "").slice(0, 60), hours: hoursCol ? oneLine(r.fields?.[hoursCol]).slice(0, 100) : "", id: null })).filter((p) => p.name).slice(0, 20);
  return { items: items.sort((a, b) => a.created - b.created), all, found, choices, people };
}

// The link of a Lark (or Feishu) group bot, and nothing else: the server must not be made to post anywhere else.
const HOOK = /^https:\/\/open\.(?:larksuite\.com|feishu\.cn)\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9-]{16,80}$/;
type Bad = { why: string; sure: boolean; wait: boolean };
// null = Lark took it. sure = Lark itself said no; otherwise the message may have arrived.
async function post(url: string, message: unknown): Promise<Bad | null> {
  if (!HOOK.test(url)) return { why: "the saved Lark link is not usable", sure: true, wait: true };
  try {
    const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json; charset=utf-8" }, body: JSON.stringify(message), redirect: "error", signal: AbortSignal.timeout(15000) });
    const b: any = await r.json().catch(() => null);
    if (r.ok && b?.code === 0) return null;
    return { why: `Lark answered ${b?.code ?? r.status}: ${String(b?.msg ?? "no reason given").slice(0, 200)}`, sure: r.status < 500 || b?.code !== undefined, wait: r.status === 429 || [11232, 19001, 19021, 19022, 19024].includes(b?.code) };
  } catch (e) { return { why: "Lark did not answer: " + String((e as any)?.name ?? "error"), sure: false, wait: true }; }      // never the message: it can hold the link
}
// Photos must be given to Lark by the app before a message can show them. Without that permission they go out as links.
const keyCache = new Map<string, string>();
type Pic = { key: string | null; link: string | null };       // link: our own copy, never Lark's link of one day
async function photoKeys(images: SkuImage[]): Promise<{ pics: Pic[]; error: string | null }> {
  const few = images.slice(0, 4), pics: Pic[] = [], stopAt = Date.now() + 25_000; let error: string | null = null, urls = new Map<string, string>(); if (!few.length) return { pics, error };
  try { ({ urls } = await photoUrls(few)); } catch { return { pics, error: "the photo could not be read from Lark" }; }
  const own = publicUrl("");
  for (const im of few) {
    const url = urls.get(im.token), pic: Pic = { key: keyCache.get(im.token) ?? null, link: url?.startsWith(own) ? url : null }; pics.push(pic);
    if (pic.key) continue;
    try {
      if (!url) throw new Fail(502, "a photo could not be read from Lark");
      if (Date.now() > stopAt) throw new Fail(504, "the photos took too long");
      const got = await fetch(url, { signal: AbortSignal.timeout(10000) }), size = Number(got.headers.get("content-length") ?? 0);
      if (!got.ok || size > MAX_PHOTO) { await got.body?.cancel(); throw new Fail(502, size > MAX_PHOTO ? "the attachment is bigger than 10 MB" : "the photo did not load"); }
      const parts: Uint8Array[] = []; let n = 0;
      for await (const part of got.body!) { n += part.length; if (n > MAX_PHOTO) throw new Fail(502, "the attachment is bigger than 10 MB"); parts.push(part); }
      const form = new FormData(); form.append("image_type", "message"); form.append("image", new Blob(parts as BlobPart[]), "photo");
      const { host, token } = await larkToken(), r = await fetch(host + "/open-apis/im/v1/images", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form, signal: AbortSignal.timeout(20000) }), b: any = await r.json().catch(() => ({}));
      if (b.code !== 0 || !b.data?.image_key) throw new Fail(502, b.code === 99991672 ? "the Lark app may not send photos yet. In the Lark developer console, give it the permission im:resource:upload" : b.code === 234007 ? "the Lark app has no bot. In the Lark developer console, switch on the Bot feature" : `Lark answered ${b.code ?? r.status}: ${String(b.msg ?? "").slice(0, 160)}`);
      keyCache.set(im.token, b.data.image_key); pic.key = b.data.image_key;
    } catch (e) { error ??= e instanceof Fail ? e.message : `the photo could not be loaded (${(e as any)?.name ?? "error"})`; }      // never a raw network error: it can hold Lark's link
  }
  return { pics, error };
}

// Everything people typed goes out as plain text, so it cannot tag anyone or hide a link. Only the tags are markup.
const say = (content: string) => ({ tag: "div", text: { tag: "plain_text", content } });
const safe = (v: string) => v.replace(/[^\p{L}\p{N}\p{Extended_Pictographic} ,.:;|•–-]/gu, (c) => `&#${c.codePointAt(0)};`);
function tagLine(people: Person[], tags: boolean): unknown[] {
  if (!people.length) return [];
  if (!tags || !people.some((p) => p.id)) return [say(people.map((p) => `@${p.name}${p.hours ? ` (${p.hours})` : ""}`).join("  "))];
  return [{ tag: "div", text: { tag: "lark_md", content: people.map((p) => `${p.id ? `<at id=${p.id}></at>` : "@" + safe(p.name)}${p.hours ? ` (${safe(p.hours)})` : ""}`).join("  ") } }];
}
const buttons = (list: { text: string; url: string }[]) => list.length ? [{ tag: "action", actions: list.map((b) => ({ tag: "button", type: "default", text: { tag: "plain_text", content: b.text }, url: b.url })) }] : [];
const card = (title: string, color: string, elements: unknown[]) => ({ msg_type: "interactive", card: { config: { wide_screen_mode: true }, header: { template: color, title: { tag: "plain_text", content: title } }, elements } });
const dayText = (at: number) => new Date(at).toLocaleDateString("en-US", { timeZone: "America/Los_Angeles", month: "short", day: "numeric", year: "numeric" });
function difference(it: Item): string {
  const num = (v: string) => /^\d+(?:\.\d+)?$/.test(v) ? Number(v) : NaN, d = num(it.received) - num(it.expected);
  const own = Number.isNaN(d) ? "" : d < 0 ? `少 ${-d} / ${-d} short` : d > 0 ? `多 ${d} / ${d} extra` : "无 / none";
  return it.notes ? (own && d !== 0 ? `${own}. ${it.notes}` : it.notes) : own || "-";
}
const logLines = (it: Item, photos: boolean) => [`日期 Date: ${dayText(it.created || Date.now())}`, `物品 / Item: ${it.title.slice(0, 300)}`, `SKU: ${it.sku}`, `应到数量 Expected qty: ${it.expected || "-"}`, `实际入库数 Actual received: ${it.received || "-"}`,
  `差异说明 Discrepancy notes: ${difference(it)}`, `重量 Weight: ${it.weight ? it.weight + " lb" : "-"}`, "经手人 Handled by: BOT", `清晰照片 Clear photos: ${photos ? "(见下方 / see below)" : it.images.length ? "在 Lark 里 / in Lark" : "没有 / none yet"}`].join("\n");
// The whole message; when Lark itself refuses it, the same without photos in it, and at last without tags.
async function postLog(url: string, it: Item, people: Person[], { pics, error }: Awaited<ReturnType<typeof photoKeys>>, note = ""): Promise<{ bad: Bad | null; photo: string | null }> {
  const tagged = people.some((p) => p.id);
  const make = (shown: boolean, tags: boolean) => {
    const links = pics.filter((p) => p.link && !(shown && p.key)).map((p) => p.link!);
    return card("【入库登记 / Inbound Log】", note ? "grey" : "blue", [...(note ? [say(note)] : []), say(logLines(it, links.length > 0 || (shown && pics.some((p) => p.key)))),
      ...(shown ? pics.filter((p) => p.key).map((p) => ({ tag: "img", img_key: p.key, alt: { tag: "plain_text", content: "photo" } })) : []),
      ...buttons(links.map((url, i) => ({ text: links.length > 1 ? `照片 Photo ${i + 1}` : "照片 Photo", url }))),
      { tag: "hr" }, say("请用上面的 SKU 上架到 Whatnot\nPlease add this to Whatnot with the SKU above."), ...tagLine(people, tags)]);
  };
  let photo = error, bad = await post(url, make(true, true));
  if (bad?.sure && !bad.wait && pics.some((p) => p.key)) { const why = bad.why; bad = await post(url, make(false, true)); if (!bad) photo ??= why; }
  if (bad?.sure && !bad.wait && tagged) bad = await post(url, make(false, false));
  return { bad, photo };
}

type Chat = { shop: string; name: string; wn_shop: string | null; hook_hint: string | null; auto_on: boolean; on_since: string | null; people: Person[]; next_try_at: string | null; held: string[] | null };
const chatOf = async (shop: unknown): Promise<Chat> => { const c = must(await admin.from("inbound_chats").select("*").eq("shop", shopKeyOf(shop)).maybeSingle(), "could not read the shop"); if (!c) throw new Fail(404, "that shop is not set up. Press Refresh."); return c as Chat; };
async function hookOf(shop: string): Promise<string> { const url = must(await admin.rpc("inbound_hook_get", { p_shop: shop }), "could not read the vault"); if (!url) throw new Fail(409, "no chat is connected for this shop"); return String(url); }
const setChat = async (shop: string, patch: Record<string, unknown>) => { must(await admin.from("inbound_chats").update(patch).eq("shop", shop), "could not save the shop"); };
const note = (kind: string, detail: unknown, email: string | null = null) => admin.from("events").insert({ kind, shop: null, email, detail, agent: null }).then(() => {}, () => {});

// Posts one product in one chat. Written down right before it is sent, so no run and no second press can post it twice.
async function sendOne(chat: Chat, url: string, it: Item, by: string, again: any = null): Promise<"sent" | "unsure" | "already"> {
  const pics = await photoKeys(it.images);                             // slow, and not in the chat yet: before anything is written down
  const row = { sku: it.sku, title: it.title.slice(0, 300), status: "sending", sent_by: by, sent_at: new Date().toISOString(), listing: "waiting", seen_sku: null, url: null, told: [] };
  let id: number;
  if (again) {
    const took = must<any[]>(await admin.from("inbound_posts").update(row).eq("id", again.id).eq("sent_at", again.sent_at).select("id"), "could not note the message"); if (!took?.length) return "already";
    id = again.id;
  } else {
    const { data, error } = await admin.from("inbound_posts").insert({ shop: chat.shop, record_id: it.record_id, ...row }).select("id");
    if (error?.code === "23505") return "already";
    id = must<any[]>({ data, error }, "could not note the message")![0].id;
  }
  const mine = (q: any) => q.eq("id", id).eq("sent_at", row.sent_at);      // only what this call wrote down
  const { bad, photo } = await postLog(url, it, chat.people, pics);
  if (bad?.sure) {                                                     // not in the chat: as if it was never tried
    if (again) { const { id: _, ...was } = again; must(await mine(admin.from("inbound_posts").update(was)), "could not note the message"); } else must(await mine(admin.from("inbound_posts").delete()), "could not note the message");
    throw new Fail(502, `"${it.title.slice(0, 80)}" was not sent. ${bad.why}`, bad.wait);
  }
  must(await mine(admin.from("inbound_posts").update({ status: bad ? "unsure" : "sent" })), "could not note the message");
  await setChat(chat.shop, { last_sent_at: row.sent_at, photo_error: photo });
  return bad ? "unsure" : "sent";
}

// ---- is it on Whatnot, with the right SKU? ----
// Looks only in Chuku's own copy of the listings, which chuku-whatnot renews every hour.
// Compared without the marks a title carries on Whatnot: "Z-" in front, and the shelf mark "*K" with what follows (as nameKey in chuku-whatnot).
const plainName = (v: unknown) => {
  let t = String(v ?? "").normalize("NFKC").replace(/\s+/g, " ").trim().replace(/^[XYZ]\s?(?:\d{1,2}\s?[-–—]|[-–—](?!\s?(?:wing|large|small|long|ray|men|shaped?|axis)\b))\s?/i, "");
  const m = t.match(/^(.{6,}?)\s?\*\s?[KNCZ](?![A-Za-z])/i); if (m) t = m[1];
  return t.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
};
const HOUR = 3600_000, LOOK_DAYS = 45;
async function allRows(make: () => any): Promise<any[]> {
  const out: any[] = [];
  for (let from = 0; from < 50_000; from += 1000) { const part = must<any[]>(await make().range(from, from + 999), "could not read the list") ?? []; out.push(...part); if (part.length < 1000) break; }
  return out;
}
async function keyedShop(chat: Chat): Promise<string | null> {
  const keys = must<any[]>(await admin.from("shop_keys").select("shop").is("removed_at", null), "could not read the shops") ?? [];
  return keys.map((k) => String(k.shop)).find((s) => chat.wn_shop ? s === chat.wn_shop : shopKeyOf(s) === chat.shop) ?? null;
}
async function checkListings(chat: Chat, url: string, { items, all }: Intake, posts: any[], stillOn: () => Promise<boolean>): Promise<number> {
  const wn = await keyedShop(chat), now = Date.now();
  const open = posts.filter((p) => p.listing !== "ok" && now - Date.parse(p.sent_at) < LOOK_DAYS * 24 * HOUR); if (!open.length) return 0;
  const live = wn ? await allRows(() => admin.from("wn_products").select("product_id, title, url, updated_at, seen_at, variants, variants_at").eq("shop", wn).order("product_id")) : [];
  const state = wn ? must<any>(await admin.from("wn_catalog_state").select("whole_at").eq("shop", wn).maybeSingle(), "could not read the listings") : null;
  const tell: { p: any; line: string; url: string | null }[] = [];
  for (const p of open) {
    const it = items.find((i) => i.record_id === p.record_id && i.shops.includes(chat.shop));
    const put = async (patch: Record<string, unknown>) => { if (Object.entries(patch).some(([k, v]) => p[k] !== v)) must(await admin.from("inbound_posts").update(patch).eq("id", p.id), "could not note the check"); Object.assign(p, patch); };
    if (!it) { await put({ listing: "stopped" }); continue; }          // deleted, or the shop was taken off it
    if (!wn || !skuKey(it.sku)) { if (p.listing === "stopped") await put({ listing: "waiting" }); continue; }
    const want = skuKey(it.sku), skus = (l: any): string[] => Array.isArray(l.variants) ? l.variants.map((v: any) => String(v.sku ?? "").trim()) : [], sentAt = Date.parse(p.sent_at), at = (t: unknown) => Date.parse(String(t ?? "")) || 0;
    // An old listing that was sold out before this message is not where the new stock is sold.
    const now_on = live.filter((l) => !(Array.isArray(l.variants) && l.variants.length && l.variants.every((v: any) => v.qty === 0) && at(l.updated_at) < sentAt));
    const right = now_on.find((l) => skus(l).some((s) => skuKey(s) === want));
    if (right) { await put({ listing: "ok", sku: it.sku, title: it.title.slice(0, 300), seen_sku: null, url: right.url }); continue; }
    const names = new Set(it.names.map(plainName).filter((n) => n.length >= 4));
    // Another color can have the same name: a listing that carries that one's SKU is right as it is.
    const others = new Set(all.filter((r) => skuKey(r.sku) && skuKey(r.sku) !== want && r.names.some((n) => names.has(plainName(n)))).map((r) => skuKey(r.sku)));
    for (const o of posts) if (o.record_id !== p.record_id && skuKey(o.sku) && skuKey(o.sku) !== want && names.has(plainName(o.title))) others.add(skuKey(o.sku));      // also one that was taken off the shop since
    const same = now_on.filter((l) => names.has(plainName(l.title)) && !/giveaway/i.test(l.title) && !(skus(l).some(Boolean) && skus(l).filter(Boolean).every((s) => others.has(skuKey(s)))));
    // Only a listing that was read after the message, and that an hourly walk saw unchanged for half an hour: nobody is working on it.
    const sure = same.filter((l) => Array.isArray(l.variants) && at(l.variants_at) > sentAt && at(l.seen_at) - at(l.updated_at) >= HOUR / 2);
    let listing = "waiting", seen: string | null = null, link: string | null = null, several = false;
    if (sure.length && sure.length === same.length) { const l = sure.find((x) => skus(x).some(Boolean)) ?? sure[0]; seen = skus(l).filter(Boolean).join(", ").slice(0, 120) || null; listing = seen ? "wrong" : "no_sku"; link = l.url; several = l.variants.length > 1; }
    else if (!same.length && at(state?.whole_at) > sentAt + 48 * HOUR && !live.some((l) => !l.variants_at && at(l.updated_at) >= sentAt)) listing = "not_found";
    await put({ listing, seen_sku: seen, url: link, sku: it.sku, title: it.title.slice(0, 300) });
    if (listing === "waiting" || (p.told ?? []).includes(listing)) continue;
    const fix = several ? `正确的选项应为 / The right option should have: ${it.sku}` : listing === "wrong" ? `应改为 / Change it to: ${it.sku}` : `请添加 / Please add: ${it.sku}`;
    tell.push({ p, url: link, line: `• ${it.title.slice(0, 120)}\n   ${listing === "wrong" ? `Whatnot 上是 / On Whatnot: ${seen}\n   ${fix}` : listing === "no_sku" ? `没有 SKU / No SKU on Whatnot\n   ${fix}` : `两天了没找到 / Not found on Whatnot after 2 days\n   如果已上架，请添加 SKU / If it is already listed, add this SKU: ${it.sku}`}` });
  }
  const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", hour: "numeric", hourCycle: "h23" }).format(new Date()));
  if (!tell.length || hour < 9 || hour >= 19 || !await stillOn()) return 0;                // the others are said on the next run in the day
  const part = tell.slice(0, 12);
  for (const t of part) must(await admin.from("inbound_posts").update({ told: [...(t.p.told ?? []), t.p.listing] }).eq("id", t.p.id), "could not note the check");
  const make = (tags: boolean) => card("核对 SKU / SKU check", "orange", [say(part.map((t) => t.line).join("\n")), ...buttons(part.filter((t) => t.url).slice(0, 5).map((t, i, a) => ({ text: a.length > 1 ? `Listing ${i + 1}` : "Open the listing", url: t.url! }))), ...tagLine(chat.people, tags)]);
  let bad = await post(url, make(true)); if (bad?.sure && !bad.wait) bad = await post(url, make(false));
  if (bad?.sure) { for (const t of part) await admin.from("inbound_posts").update({ told: t.p.told ?? [] }).eq("id", t.p.id); throw new Fail(502, "The SKU check message was not sent. " + bad.why); }
  return part.length;
}

function oneShopColumn({ found }: Intake) { if (found.shop.length !== 1) throw new Fail(409, found.shop.length ? `the copy of the master has ${found.shop.length} columns that look like the shop question: ${found.shop.join(", ")}` : "the copy of the master has no shop question"); }
// Why a product does not go out by itself; null when it does. A person can still send it. Names that start with
// "ZZ TEST" are for trying things out.
function whyNot(chat: Chat, i: Item): string | null {
  if (!i.shops.includes(chat.shop)) return "not for this shop";
  if (!skuKey(i.sku) || !i.title) return "no SKU or name yet";
  if (i.names.some((n) => /^zz[ _-]?test/i.test(n))) return "a test";
  if (i.old) return "from before the master";
  if (chat.held?.includes(i.record_id)) return "added before the switch went on";      // also when it was taken off and put back since
  if (!(i.created > (Date.parse(chat.on_since ?? "") || Infinity))) return "added before the switch went on";
  return i.settled ? null : "just copied, waits 2 minutes";
}
// What the next run would do, without sending anything.
async function inboundPreview(shop: unknown): Promise<Record<string, unknown>> {
  const chat = await chatOf(shop), form = await intake(chat.shop); oneShopColumn(form);
  const had = new Set((await allRows(() => admin.from("inbound_posts").select("record_id").eq("shop", chat.shop).order("id"))).map((p) => p.record_id));
  return { ok: true, on: chat.auto_on, older: form.all.length - form.items.length, choices: form.choices, people: form.people.map((p) => `${p.name} (${p.hours})`),
    items: form.items.map((i) => ({ record_id: i.record_id, added: new Date(i.created).toISOString(), photos: i.images.length, held: had.has(i.record_id) ? "already sent" : whyNot(chat, i), message: logLines(i, i.images.length > 0) })) };
}

async function inboundRun(): Promise<Record<string, unknown>> {
  if (!must(await admin.rpc("inbound_claim"), "could not start")) return { ok: true, skipped: "another run is going" };
  const t0 = Date.now(), out: Record<string, unknown> = {}; let error: string | null = null;
  try {
    const chats = (must<any[]>(await admin.from("inbound_chats").select("*").eq("auto_on", true).order("shop"), "could not read the shops") ?? []).filter((c) => c.hook_hint && !(c.next_try_at && Date.parse(c.next_try_at) > t0)) as Chat[];
    if (!chats.length) return { ok: true, skipped: "no shop is on" };
    for (const chat of chats) {
      let sent = 0, told = 0, why: string | null = null, pause = false, form: Intake; const refused: string[] = [];
      try { form = await intake(chat.shop); oneShopColumn(form); }
      catch (e) { const said = String((e as any)?.message ?? e).slice(0, 300); error = error ?? `${chat.name}: ${said}`; out[chat.shop] = { sent, told, error: said }; continue; }      // nothing was touched; tried again on the next run
      chat.people = form.people;                                       // the shop's own sheet says who is named
      // Asked again before every message: switching off or disconnecting works at once, also in the middle of a run.
      const stillOn = async () => { const c = must<any>(await admin.from("inbound_chats").select("auto_on, hook_hint").eq("shop", chat.shop).maybeSingle(), "could not read the shop"); return !!c && c.auto_on === true && c.hook_hint === chat.hook_hint; };
      try {
        const url = await hookOf(chat.shop), posts = await allRows(() => admin.from("inbound_posts").select("*").eq("shop", chat.shop).order("id")), had = new Set(posts.map((p) => p.record_id));
        const todo = form.items.filter((i) => !had.has(i.record_id) && !whyNot(chat, i));
        for (const it of todo) {
          if (sent >= 10 || refused.length >= 3 || Date.now() - t0 > 70_000) break;
          if (!await stillOn()) throw new Fail(409, "off", false);
          try {
            const how = await sendOne(chat, url, it, "auto");
            if (how === "unsure") throw new Fail(504, `Lark did not answer. "${it.title.slice(0, 80)}" may or may not be in the chat.`);
            if (how === "sent") sent++;
          } catch (e) { if (!(e instanceof Fail) || e.wait) throw e; refused.push(e.message); }      // only this product: the next one may be fine
          await new Promise((r) => setTimeout(r, 400));
        }
        if (Date.now() - t0 < 100_000) told = await checkListings(chat, url, form, posts, stillOn);
        if (refused.length) { why = refused.join(" "); pause = true; }
      } catch (e) { if (!(e instanceof Fail && e.message === "off")) { why = String((e as any)?.message ?? e); pause = true; } }
      out[chat.shop] = { sent, told, ...(why ? { error: why.slice(0, 300) } : {}) };
      if (await stillOn().catch(() => false)) await setChat(chat.shop, { last_error: why?.slice(0, 600) ?? null, next_try_at: pause ? new Date(Date.now() + HOUR / 2).toISOString() : null }).catch(() => {});
      if (sent || told) await note("inbound_sent", { shop: chat.shop, sent, told });
    }
    return { ok: !error, shops: out, ...(error ? { error } : {}) };
  } catch (e) { error = String((e as any)?.message ?? e).slice(0, 300); return { ok: false, error }; }
  finally { await admin.from("inbound_state").update({ running_until: null, last_run_at: new Date().toISOString(), last_error: error }).eq("id", 1); }
}

// The Lark id needed to tag someone, from an email or phone number. Only the id is kept, never the email or number.
async function larkId(contact: string): Promise<string> {
  if (/^ou_[A-Za-z0-9]{10,80}$/.test(contact)) return contact;
  const mail = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(contact), phone = contact.replace(/[\s().-]/g, "");
  if (!mail && /^\d{7,15}$/.test(phone)) throw new Fail(422, "start the phone number with + and the country code, for example +1 626 555 0100");
  if (!mail && !/^\+\d{7,15}$/.test(phone)) throw new Fail(422, `"${contact.slice(0, 60)}" is not an email or phone number`);
  const { host, token } = await larkToken(), r = await fetch(host + "/open-apis/contact/v3/users/batch_get_id?user_id_type=open_id", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=utf-8" }, body: JSON.stringify(mail ? { emails: [contact] } : { mobiles: [phone] }), signal: AbortSignal.timeout(15000) }), b: any = await r.json().catch(() => ({}));
  if (b.code === 99991672) throw new Fail(409, "Chuku may not look people up in Lark yet. In the Lark developer console, give the app the permission contact:user.id:readonly");
  if (b.code !== 0) throw new Fail(502, `Lark answered ${b.code ?? r.status}: ${String(b.msg ?? "").slice(0, 160)}`);
  const id = (b.data?.user_list ?? []).find((u: any) => u?.user_id)?.user_id;
  if (!id) throw new Fail(404, "Lark knows nobody in your company with that email or phone number");
  return String(id);
}

async function inbound(action: string, body: any, email: string): Promise<Record<string, unknown>> {
  if (action === "inbound_status") {
    const [chats, posts, state, keys] = await Promise.all([
      admin.from("inbound_chats").select("*").order("created_at"), admin.from("inbound_posts").select("shop, record_id, sku, title, status, sent_by, sent_at, listing, seen_sku, url").order("sent_at", { ascending: false }).order("id", { ascending: false }).limit(500),
      admin.from("inbound_state").select("last_run_at, last_error").eq("id", 1).maybeSingle(), admin.from("shop_keys").select("shop").is("removed_at", null).order("shop")]);
    const list = must<any[]>(chats, "could not read the shops") ?? [], sent = must<any[]>(posts, "could not read the messages") ?? []; let form: any = null, waiting: any[] = [];
    const staff = new Map<string, Person[]>(), failed: string[] = [];
    try {
      const old = await allRows(() => admin.from("inbound_posts").select("shop, record_id").order("id")), had = new Set(old.map((p) => p.shop + "/" + p.record_id));
      for (const c of list.filter((c) => SHEETS[c.shop])) try {
        const i = await intake(c.shop); staff.set(c.shop, i.people);
        form ??= { choices: i.choices, questions: Object.entries(ASKED).map(([k, a]) => ({ key: k, label: a.label, columns: i.found[k] })) };
        waiting.push(...i.items.filter((x) => x.shops.includes(c.shop) && !had.has(c.shop + "/" + x.record_id)).map((x) => ({ shop: c.shop, record_id: x.record_id, sku: x.sku, title: x.title })));
      } catch (e) { failed.push(`${c.name}: ${String((e as any)?.message ?? e).slice(0, 300)}`); }      // the other shops are still shown
    } catch (e) { failed.push(String((e as any)?.message ?? e).slice(0, 300)); }
    if (failed.length) form = { ...(form ?? { choices: [] }), error: failed.join(". ") };
    form ??= { choices: [] };
    const keyed = (must<any[]>(keys, "could not read the shop keys") ?? []).map((k) => String(k.shop));
    return { ok: true, form, waiting, keyed, state: state.data, posts: sent, chats: list.map((c) => ({ ...c, held: undefined, checks: keyed.find((s) => c.wn_shop ? s === c.wn_shop : shopKeyOf(s) === c.shop) ?? null, sheet: !!SHEETS[c.shop], unread: !!SHEETS[c.shop] && !staff.has(c.shop), people: (staff.get(c.shop) ?? (SHEETS[c.shop] ? [] : c.people) ?? []).map((p: Person) => ({ name: p.name, hours: p.hours, tag: !!p.id })) })) };
  }
  if (action === "inbound_connect") {
    const name = String(body.name ?? "").replace(/\s+/g, " ").trim().slice(0, 60), shop = shopKeyOf(name), same = body.same === true;
    if (!/^[a-z0-9]{2,60}$/.test(shop)) throw new Fail(422, "give the shop's name, as in the Lark form");
    const url = same ? String(must(await admin.rpc("sku_alert_hook_get"), "could not read the vault") ?? "") : String(body.url ?? "").trim();
    if (!HOOK.test(url)) throw new Fail(422, same ? "no chat is connected for the missing SKU messages" : "that is not a Lark group bot link. It starts with https://open.larksuite.com/open-apis/bot/v2/hook/");
    const bad = await post(url, card("入库登记 / Inbound Log", "blue", [say(`这个群会收到 ${name} 的新品通知（含 SKU）。\nNew ${name} products from the Lark form will be posted in this chat, with their SKU.`)]));
    if (bad) throw new Fail(502, bad.why + ". The chat was not connected.");
    must(await admin.from("inbound_chats").upsert({ shop, name }, { onConflict: "shop", ignoreDuplicates: true }), "could not save the shop");
    must(await admin.rpc("inbound_hook_set", { p_shop: shop, p_url: url, p_email: email }), "could not save the link");
    await note("inbound_connect", { shop, hint: url.slice(-4) }, email);
    return { ok: true, shop };
  }
  const chat = await chatOf(body.shop);
  if (action.startsWith("inbound_person_") && SHEETS[chat.shop]) throw new Fail(409, "the names come from the Assistants tab in the shop's own sheet. Change them there");
  if (action === "inbound_person_add") {
    const name = String(body.name ?? "").replace(/\s+/g, " ").trim().replace(/^@/, "").slice(0, 60), hours = String(body.hours ?? "").replace(/\s+/g, " ").trim().slice(0, 100), contact = String(body.contact ?? "").trim().slice(0, 200);
    if (!name) throw new Fail(422, "give the person's name");
    if (chat.people.length >= 20 && !chat.people.some((p) => p.name === name)) throw new Fail(422, "20 people at most");
    let id: string | null = chat.people.find((p) => p.name === name)?.id ?? null, why = "";
    if (contact) { try { id = await larkId(contact); } catch (e) { why = String((e as any)?.message ?? e); } }
    const person = { name, hours: hours || (chat.people.find((p) => p.name === name)?.hours ?? ""), id }, at = chat.people.findIndex((p) => p.name === name), people = at < 0 ? [...chat.people, person] : chat.people.map((p, i) => i === at ? person : p);
    await setChat(chat.shop, { people }); await note("inbound_person", { shop: chat.shop, name, tag: !!id }, email);
    return { ok: true, tag: !!id, why };
  }
  if (action === "inbound_person_remove") { await setChat(chat.shop, { people: chat.people.filter((p) => p.name !== body.name) }); return { ok: true }; }
  if (action === "inbound_check_shop") {
    const wn = body.wn_shop ? String(body.wn_shop) : null;
    if (wn && !(must<any[]>(await admin.from("shops").select("shop").eq("shop", wn), "could not read the shops") ?? []).length) throw new Fail(422, "no such Whatnot shop");
    await setChat(chat.shop, { wn_shop: wn }); return { ok: true };
  }
  if (action === "inbound_switch") {
    if (body.on !== true) { await setChat(chat.shop, { auto_on: false }); await note("inbound_switch", { shop: chat.shop, on: false }, email); return { ok: true }; }
    if (!chat.hook_hint) throw new Fail(409, "connect a chat first");
    const form = await intake(chat.shop), { items } = form; oneShopColumn(form);
    const had = new Set((await allRows(() => admin.from("inbound_posts").select("record_id").eq("shop", chat.shop).order("id"))).map((p) => p.record_id));
    // What was in Lark before the switch went on is not news: nobody wants fifty messages at once. It waits under "Not sent".
    await setChat(chat.shop, { auto_on: true, ...(chat.auto_on ? {} : { on_since: new Date().toISOString(), held: [...new Set([...(chat.held ?? []), ...items.filter((i) => !had.has(i.record_id)).map((i) => i.record_id)])] }), next_try_at: null, last_error: null }); await note("inbound_switch", { shop: chat.shop, on: true }, email);
    return { ok: true, old: chat.auto_on ? 0 : items.filter((i) => i.shops.includes(chat.shop) && !had.has(i.record_id)).length };
  }
  if (action === "inbound_retry") { await setChat(chat.shop, { next_try_at: null }); return { ok: true }; }
  if (action === "inbound_disconnect") { must(await admin.rpc("inbound_hook_set", { p_shop: chat.shop, p_url: null, p_email: null }), "could not forget the link"); await note("inbound_disconnect", { shop: chat.shop }, email); return { ok: true }; }
  if (action === "inbound_forget") {                                   // a shop added by mistake: only once its chat is disconnected
    if (chat.hook_hint) throw new Fail(409, "disconnect the chat first");
    must(await admin.from("inbound_chats").delete().eq("shop", chat.shop), "could not remove the shop"); await note("inbound_forget", { shop: chat.shop }, email); return { ok: true };
  }
  if (action === "inbound_test") {
    const { items, people } = SHEETS[chat.shop] ? await intake(chat.shop) : { items: [] as Item[], people: chat.people }, pics = items.filter((i) => i.images.length).at(-1)?.images ?? [...(await skuMap()).values()].filter((r) => r.images.length).at(-1)?.images ?? [];
    const it: Item = { record_id: "", sku: "TOY-XX-0000", title: "Example toy", names: [], shops: [], weight: "1.2", expected: "50", received: "48", notes: "", images: pics.slice(0, 1), created: Date.now(), settled: true, old: false };
    const { bad, photo } = await postLog(await hookOf(chat.shop), it, people, await photoKeys(it.images), "只是测试，不用处理 / ONLY A TEST, nothing to do");
    if (bad) throw new Fail(502, bad.why);
    await setChat(chat.shop, { photo_error: photo, last_error: null, next_try_at: null }); return { ok: true, photo };
  }
  if (action === "inbound_send") {
    const { items, people } = await intake(chat.shop), it = items.find((i) => i.record_id === body.record_id && i.shops.includes(chat.shop)); chat.people = people;
    if (!it || !skuKey(it.sku) || !it.title) throw new Fail(409, "this product is not in Lark for this shop any more, or has no SKU or name");
    const had = must<any>(await admin.from("inbound_posts").select("id, sku, title, status, sent_by, sent_at, listing, seen_sku, url, told").eq("shop", chat.shop).eq("record_id", it.record_id).maybeSingle(), "could not read the messages");
    // The page says which message it showed. Another one means it was sent meanwhile, so this press is not a "send again".
    if (had && ((Date.parse(had.sent_at) || 0) !== (Date.parse(String(body.seen ?? "")) || 0) || (had.status === "sending" && Date.now() - Date.parse(had.sent_at) < 180_000))) throw new Fail(409, "this product was already sent, or is being sent right now. Press Refresh to see it");
    const how = await sendOne(chat, await hookOf(chat.shop), it, email, had); await note("inbound_send", { shop: chat.shop, sku: it.sku, how }, email);
    if (how === "already") throw new Fail(409, "this product was just sent by someone else");
    return { ok: true, how };
  }
  throw new Fail(400, "unknown action");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json(405, { error: "POST only" });
  let body: any = {}; try { body = await req.json(); } catch { body = {}; }
  if (body?.action === "locations" || body?.action === "photos") {
    try {
      const asked: string[] = (Array.isArray(body.skus) ? body.skus : []).map((x: unknown) => String(x).slice(0, 60)).filter(Boolean).slice(0, body.action === "photos" ? 20 : 500);
      const { map, at } = await skuList();
      if (body.action === "locations") {
        const list = await bundlesNow();
        const locations: Record<string, string[]> = {}; const known: string[] = []; const with_photo: string[] = [];
        const bundles: Record<string, NonNullable<Found["parts"]>> = {};
        const photo = (sku: string) => { if (map.get(skuKey(sku))?.images.length && !with_photo.includes(sku)) with_photo.push(sku); };
        for (const sku of asked) { const hit = find(sku, map, list); if (!hit) continue; known.push(sku); if (hit.bins.length) locations[sku] = hit.bins; if (hit.parts) bundles[sku] = hit.parts; photo(sku); }
        // Product names on the approved match list. A problem here never costs the caller the shelves above.
        const matches: Record<string, { sku: string; bins: string[] }> = {}, absent: string[] = [];
        const names = (Array.isArray(body.products) ? body.products.slice(0, 500) : []).filter((x: unknown) => typeof x === "string" && x) as string[];
        if (names.length) {
          try {
            const approved = await matchesNow();
            for (const full of names) {
              const name = full.slice(0, NAME_MAX), m = approved.get(nameKey(name)); if (!m) continue;
              if (m.status === "none") { absent.push(name); continue; }
              const hit = m.status === "approved" && m.sku ? find(m.sku, map, list) : null;
              if (hit) { matches[name] = { sku: String(m.sku), bins: hit.bins }; if (hit.parts) bundles[String(m.sku)] = hit.parts; photo(String(m.sku)); }      // a SKU the master does not have is not shown
            }
          } catch { /* no match list: the slip SKUs still work */ }
        }
        return json(200, { ok: true, asked: asked.length, known, locations, with_photo, bundles, matches, absent, as_of: new Date(at).toISOString() });
      }
      const want = asked.map((sku) => { const hit = map.get(skuKey(sku)); return { sku, images: (hit?.images ?? []).slice(0, 4), older: (hit?.older ?? []).slice(0, 4) }; });
      const { urls, err, storage, copied } = await photoUrls([...want.flatMap((w) => w.images), ...want.flatMap((w) => w.older)]);
      // A newer photo that has no copy here (Lark refused it, or a browser may not show it) does not hide an older one that has.
      const copy = (im: SkuImage) => !!urls.get(im.token)?.startsWith(publicUrl(""));
      for (const w of want) if (!w.images.some(copy) && w.older.some(copy)) w.images = w.older;
      const photos: Record<string, { name: string; url: string }[]> = {};
      for (const w of want) photos[w.sku] = w.images.filter((im) => urls.has(im.token)).map((im) => ({ name: im.name, url: urls.get(im.token)! }));
      // incomplete: some photo could not be linked or copied; the page shows what came and asks again next time
      return json(200, { ok: !err || urls.size > 0, asked: asked.length, photos, incomplete: !!err || !!storage, copied, lark: err, storage });
    } catch (err) {
      return json(200, { ok: false, error: String((err as any)?.message ?? err) });
    }
  }
  let email: string | null = null;
  const syncKey = req.headers.get("x-sync-key") ?? "";
  const { data: sk } = await admin.from("chuku_settings").select("value").eq("key", "sync_key").maybeSingle();
  if (!(sk?.value && syncKey === sk.value)) {
    const asUser = createClient(SUPABASE_URL, ANON_KEY, { global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } } });
    const { data: u, error: uerr } = await asUser.auth.getUser();
    if (uerr || !u?.user?.email) return json(401, { error: "sign in first" });
    const { data: allowed } = await asUser.rpc("is_allowed");
    if (!allowed) return json(403, { error: "not on the allowed list" });
    email = u.user.email.toLowerCase();
  }
  try {
    const action = String(body.action ?? "probe");
    if (action === "inbound_run") return email ? json(403, { error: "this runs by itself" }) : json(200, await inboundRun());
    if (action === "inbound_preview") return json(200, await inboundPreview(body.shop));
    if (action.startsWith("inbound_")) return email ? json(200, await inbound(action, body, email)) : json(403, { error: "a person has to do this" });
    if (action === "probe") {
      const t = await larkToken();
      const files = await pages("/open-apis/drive/v1/files?order_by=EditedTime&direction=DESC", 2);
      return json(200, {
        ok: true, host: t.host, app_id_start: APP_ID.slice(0, 8), secret_length: APP_SECRET.length,
        files_visible: files.items.map((f: any) => ({ name: f.name, type: f.type, token: f.token, url: f.url })), files_error: files.err,
      });
    }
    if (action === "tables") {
      const b = await baseToken(body.base); if (b.fail) return json(b.fail.error ? 400 : 200, b.fail);
      const appToken = b.appToken!; const via = b.via;
      const meta = await lark(`/open-apis/bitable/v1/apps/${appToken}`);
      const tables = await pages(`/open-apis/bitable/v1/apps/${appToken}/tables`);
      if (tables.err) return json(200, { ok: false, step: "list tables", base_name: meta.data?.app?.name ?? null, lark: tables.err, meta: { code: meta.code, msg: meta.msg } });
      const out = [];
      for (const t of tables.items.slice(0, 30)) {
        const fields = await pages(`/open-apis/bitable/v1/apps/${appToken}/tables/${t.table_id}/fields`, 3);
        const one = await lark(`/open-apis/bitable/v1/apps/${appToken}/tables/${t.table_id}/records?page_size=1`);
        out.push({ table_id: t.table_id, name: t.name, rows: one.code === 0 ? (one.data?.total ?? null) : null, rows_error: one.code === 0 ? null : { code: one.code, msg: one.msg },
          fields: fields.items.map((f: any) => ({ name: f.field_name, type: f.ui_type ?? f.type })), fields_error: fields.err });
      }
      return json(200, { ok: true, base_name: meta.data?.app?.name ?? null, via, tables: out });
    }
    if (action === "rows") {
      const b = await baseToken(body.base); if (b.fail) return json(b.fail.error ? 400 : 200, b.fail);
      const table = String(body.table ?? ""); if (!/^tbl[A-Za-z0-9]+$/.test(table)) return json(400, { error: "give the table id (tbl...) as table" });
      const limit = Math.min(2000, Math.max(1, Number(body.limit) || 2000));
      const want: string[] | null = Array.isArray(body.fields) && body.fields.length ? body.fields.map(String) : null;
      const find: string[] = Array.isArray(body.find) ? body.find.map((x: any) => String(x).toLowerCase()).filter(Boolean) : [];
      const rows: any[] = []; let pt = ""; let total: number | null = null; let read = 0;
      for (let i = 0; i < 10 && read < limit; i++) {
        const res = await lark(`/open-apis/bitable/v1/apps/${b.appToken}/tables/${table}/records?page_size=${Math.min(500, limit - read)}${pt ? "&page_token=" + encodeURIComponent(pt) : ""}`);
        if (res.code !== 0) return json(200, { ok: false, step: "read rows", lark: { http: res.http, code: res.code, msg: res.msg }, rows_so_far: rows.length });
        total = res.data?.total ?? total;
        for (const r of res.data?.items ?? []) {
          read++;
          const f: Record<string, string> = {};
          for (const [k, v] of Object.entries(r.fields ?? {})) { const t = flat(v); if (t !== "") f[k] = t; }
          if (find.length && !Object.values(f).some((t) => find.some((q) => t.toLowerCase().includes(q)))) continue;
          rows.push(want ? Object.fromEntries(want.filter((k) => k in f).map((k) => [k, f[k]])) : f);
        }
        if (!res.data?.has_more) break; pt = res.data.page_token ?? ""; if (!pt) break;
      }
      return json(200, { ok: true, table, total, read, returned: rows.length, rows });
    }
    return json(400, { error: "unknown action" });
  } catch (err) {
    const e = err as any;
    if (e instanceof Fail) return json(e.status, { error: e.message });
    return json(200, { ok: false, error: String(e.message ?? e), tried: e.tried ?? null, app_id_start: APP_ID.slice(0, 8), secret_length: APP_SECRET.length });
  }
});
