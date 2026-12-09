// chuku-lark: reads from Lark (or Feishu) with the app credentials in LARK_APP_ID / LARK_APP_SECRET.
// Read only. Never returns the credentials or the Lark token.
// Body: { action: "probe" }                    is the hookup alive, and which files can the app see
//       { action: "tables", base: "<Base link or app token>" }   tables, fields and row counts of one Base
//       { action: "rows", base, table: "tbl...", fields?: [names], find?: [texts], limit?: n }   rows of one table as plain text
//       { action: "locations", skus: ["TOY-DL-0048", ...] }   shelf locations of those SKUs, from the SKU table
// Called with x-sync-key (value in chuku_settings) or by a signed-in allowed user.
// "locations" alone needs no sign-in: the public label sorter prints shelves on its count page. It answers only
// for the SKU codes it is given, and only with shelf codes (no names, stock or costs).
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

// ---- shelf locations by SKU (the one action open without sign-in) ----
const SKU_BASE = "S7m7bso5DaFEyDsX4lZlPuwugpd", SKU_TABLE = "tblsi49Ofp4iR1Ra";
const F_SKU = "SKU编码 SKU Code", F_LOC = "库位 Locations";
const skuKey = (v: unknown) => String(v ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");   // TOY-BK0141-A = TOY-BK-0141-A
let shelfCache: { map: Map<string, string[]>; until: number } | null = null;
async function shelfMap(): Promise<Map<string, string[]>> {
  if (shelfCache && Date.now() < shelfCache.until) return shelfCache.map;
  const map = new Map<string, string[]>(); let pt = "";
  for (let i = 0; i < 20; i++) {
    const res = await lark(`/open-apis/bitable/v1/apps/${SKU_BASE}/tables/${SKU_TABLE}/records?page_size=500${pt ? "&page_token=" + encodeURIComponent(pt) : ""}`);
    if (res.code !== 0) throw new Error(`Lark did not return the SKU table (${res.code ?? res.http}: ${res.msg ?? ""})`);
    for (const r of res.data?.items ?? []) {
      const k = skuKey(flat(r.fields?.[F_SKU])); if (!k) continue;
      const list = flat(r.fields?.[F_LOC]).split(/[,，;、\s]+/).map((x) => x.trim()).filter(Boolean);
      map.set(k, [...new Set([...(map.get(k) ?? []), ...list])]);
    }
    if (!res.data?.has_more) break; pt = res.data.page_token ?? ""; if (!pt) break;
  }
  shelfCache = { map, until: Date.now() + 5 * 60 * 1000 };   // Lark is asked at most once every 5 minutes
  return map;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json(405, { error: "POST only" });
  let body: any = {}; try { body = await req.json(); } catch { body = {}; }
  if (body?.action === "locations") {
    try {
      const asked: string[] = (Array.isArray(body.skus) ? body.skus : []).map((x: unknown) => String(x).slice(0, 60)).filter(Boolean).slice(0, 500);
      const map = await shelfMap();
      const locations: Record<string, string[]> = {}; const known: string[] = [];
      for (const sku of asked) { const hit = map.get(skuKey(sku)); if (hit) { known.push(sku); if (hit.length) locations[sku] = hit; } }
      return json(200, { ok: true, asked: asked.length, known, locations });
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
        const res = await lark(`/open-apis/bitable/v1/apps/${b.appToken}/tables/${table}/records?page_size=500${pt ? "&page_token=" + encodeURIComponent(pt) : ""}`);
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
