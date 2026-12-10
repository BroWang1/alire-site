// chuku-lark: reads from Lark (or Feishu) with the app credentials in LARK_APP_ID / LARK_APP_SECRET.
// Read only on the Lark side. Never returns the credentials or the Lark token.
// Body: { action: "probe" }                    is the hookup alive, and which files can the app see
//       { action: "tables", base: "<Base link or app token>" }   tables, fields and row counts of one Base
//       { action: "rows", base, table: "tbl...", fields?: [names], find?: [texts], limit?: n }   rows of one table as plain text
//       { action: "locations", skus: ["TOY-DL-0048", ...] }   shelf locations of those SKUs, from the SKU table
//       { action: "photos", skus: ["TOY-DL-0048"] }   product photos of those SKUs. Each photo is copied once from Lark
//                                                     into this project's own storage (bucket sku-photos) and served from there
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
      body: JSON.stringify({ app_id: APP_ID, app_secret: APP_SECRET }),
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
async function lark(path: string): Promise<{ http: number; code: number | null; msg: string | null; data: any }> {
  const { host, token } = await larkToken();
  const r = await fetch(host + path, { headers: { Authorization: `Bearer ${token}` } });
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
    for (const k of ["text", "name", "full_address", "link"]) if (typeof v[k] === "string" && v[k]) return v[k];
    if (Array.isArray(v.text_arr)) return v.text_arr.join(", ");
    if (Array.isArray(v.link_record_ids)) return v.link_record_ids.join(", ");
    return JSON.stringify(v);
  }
  return String(v);
}

// ---- shelf locations and photos by SKU (the two actions open without sign-in) ----
const SKU_BASE = "S7m7bso5DaFEyDsX4lZlPuwugpd", SKU_TABLE = "tblsi49Ofp4iR1Ra";
const F_SKU = "SKU编码 SKU Code", F_LOC = "库位 Locations", F_IMG = "商品图片 Product Image";
const skuKey = (v: unknown) => String(v ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");   // TOY-BK0141-A = TOY-BK-0141-A
type SkuImage = { token: string; name: string; tmp: string };   // tmp: Lark's own "give me a temporary link" address for this file
type SkuRow = { shelves: string[]; images: SkuImage[] };
let skuCache: { map: Map<string, SkuRow>; until: number } | null = null;
async function skuMap(): Promise<Map<string, SkuRow>> {
  if (skuCache && Date.now() < skuCache.until) return skuCache.map;
  const map = new Map<string, SkuRow>(); let pt = ""; let n = 0, sawSku = false, sawLoc = false;
  for (let i = 0; i < 20; i++) {
    const res = await lark(`/open-apis/bitable/v1/apps/${SKU_BASE}/tables/${SKU_TABLE}/records?page_size=500${pt ? "&page_token=" + encodeURIComponent(pt) : ""}`);
    if (res.code !== 0) throw new Error(`Lark did not return the SKU table (${res.code ?? res.http}: ${res.msg ?? ""})`);
    for (const r of res.data?.items ?? []) {
      n++; if (F_SKU in (r.fields ?? {})) sawSku = true; if (F_LOC in (r.fields ?? {})) sawLoc = true;
      const k = skuKey(flat(r.fields?.[F_SKU])); if (!k) continue;
      const row = map.get(k) ?? { shelves: [], images: [] };
      for (const x of flat(r.fields?.[F_LOC]).split(/[,，;；、\s]+/).map((x) => x.trim()).filter(Boolean)) if (!row.shelves.includes(x)) row.shelves.push(x);
      const att = r.fields?.[F_IMG];
      for (const a of Array.isArray(att) ? att : []) if (a?.file_token && !row.images.some((im) => im.token === a.file_token)) row.images.push({ token: String(a.file_token), name: String(a.name ?? ""), tmp: String(a.tmp_url ?? "") });
      map.set(k, row);
    }
    if (!res.data?.has_more) break; pt = res.data.page_token ?? ""; if (!pt) break;
  }
  // A column renamed in Lark must not look like "no shelves anywhere": say so, and the sorter keeps its Boxes column.
  if (n && (!sawSku || !sawLoc)) throw new Error(`the SKU table has no "${!sawSku ? F_SKU : F_LOC}" column (renamed in Lark?)`);
  skuCache = { map, until: Date.now() + 5 * 60 * 1000 };   // Lark is asked for the table at most once every 5 minutes
  return map;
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

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json(405, { error: "POST only" });
  let body: any = {}; try { body = await req.json(); } catch { body = {}; }
  if (body?.action === "locations" || body?.action === "photos") {
    try {
      const asked: string[] = (Array.isArray(body.skus) ? body.skus : []).map((x: unknown) => String(x).slice(0, 60)).filter(Boolean).slice(0, body.action === "photos" ? 20 : 500);
      const map = await skuMap();
      if (body.action === "locations") {
        const locations: Record<string, string[]> = {}; const known: string[] = []; const with_photo: string[] = [];
        for (const sku of asked) { const hit = map.get(skuKey(sku)); if (!hit) continue; known.push(sku); if (hit.shelves.length) locations[sku] = hit.shelves; if (hit.images.length) with_photo.push(sku); }
        return json(200, { ok: true, asked: asked.length, known, locations, with_photo });
      }
      const want = asked.map((sku) => ({ sku, images: (map.get(skuKey(sku))?.images ?? []).slice(0, 4) }));
      const { urls, err, storage, copied } = await photoUrls(want.flatMap((w) => w.images));
      const photos: Record<string, { name: string; url: string }[]> = {};
      for (const w of want) photos[w.sku] = w.images.filter((im) => urls.has(im.token)).map((im) => ({ name: im.name, url: urls.get(im.token)! }));
      // incomplete: some photo could not be linked or copied; the page shows what came and asks again next time
      return json(200, { ok: !err || urls.size > 0, asked: asked.length, photos, incomplete: !!err || !!storage, copied, lark: err, storage });
    } catch (err) {
      return json(200, { ok: false, error: String((err as any)?.message ?? err) });
    }
  }
  const admin = createClient(SUPABASE_URL, SERVICE_KEY);
  const syncKey = req.headers.get("x-sync-key") ?? "";
  const { data: sk } = await admin.from("chuku_settings").select("value").eq("key", "sync_key").maybeSingle();
  if (!(sk?.value && syncKey === sk.value)) {
    const asUser = createClient(SUPABASE_URL, ANON_KEY, { global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } } });
    const { data: u, error: uerr } = await asUser.auth.getUser();
    if (uerr || !u?.user?.email) return json(401, { error: "sign in first" });
    const { data: allowed } = await asUser.rpc("is_allowed");
    if (!allowed) return json(403, { error: "not on the allowed list" });
  }
  try {
    const action = String(body.action ?? "probe");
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
    return json(200, { ok: false, error: String(e.message ?? e), tried: e.tried ?? null, app_id_start: APP_ID.slice(0, 8), secret_length: APP_SECRET.length });
  }
});
