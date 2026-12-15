// chuku-4seller: connects Chuku to 4Seller once, then pulls inventory (SKU, warehouse, bin location, stock) from it.
// 4Seller's official interface is its MCP server (https://www.4seller.com/api/mcp) behind an OAuth sign-in.
// READ ONLY: the only 4Seller tools this code can ever call are the ones in READ_TOOLS. The same sign-in could
// also change stock (adjust_inventory) and make listing drafts; this file never names those tools.
// The sign-in (client secret, refresh token, access token) is kept in Supabase Vault and is never returned or logged.
// Called from /tool/chuku/keys with the signed-in user's JWT, allowed users only. One action is public:
//       { action: "locations", skus: ["TOY-NV-0137", ...] }   bin locations of those SKU codes, for the public label sorter.
//         It answers from a copy of the bin list kept in this project (table fourseller_bins) and re-reads 4Seller
//         at most once every 2 minutes, whoever asks. It gives bin codes and product photo links only (no names, stock or cost), and what the
//         caller sends is only compared with that copy: it never reaches 4Seller.
//         With products: ["JIE STAR ...", ...] (names as the slips print them) it also answers, for the names on the
//         approved match list (table sku_matches), the 4Seller SKU and its bins.
//         4Seller's connection leaves bundles out. A SKU on the bundle list (table sku_bundles) is answered with the
//         bins of its items: bundles: { sku: [{ sku, qty, bins }] }. Every item has to be picked, not any one of them.
// Body: { action: "status" }                    is Chuku connected
//       { action: "start" }                     begin a sign-in; answers the 4Seller address to send the browser to
//       { action: "finish", code, state }       4Seller sent the browser back with a one-time code; trade it for the sign-in
//       { action: "sample", skus?: [codes], all?: true }   first rows of the inventory, the rows of the given SKU codes,
//                                               or with all: every row (names and stock included; signed-in users only)
//       { action: "matches" }                   the match list, the products on recent slips still without a 4Seller SKU,
//                                               and 4Seller's SKUs with their names, to choose from
//       { action: "match_save", items: [{ product, sku }] }   approve matches; sku null = "not in 4Seller"
//       { action: "match_undo", keys: [name_key] }            put decided products back to waiting (not used until approved again)
//       { action: "bundles" }                   the bundle list, and 4Seller's SKUs with their names, to choose from
//       { action: "bundle_save", sku, product, parts: [{ sku, qty }], was }   add or change a bundle; was = saved_at of
//                                               the version being changed, null for a new one
//       { action: "bundle_remove", sku }        take a bundle off the list
//       { action: "alert_status" }              the missing-SKU messages: connected group, last run, what is next, who may help
//       { action: "alert_connect", url }        post a hello to a Lark group bot's link; when Lark takes it, keep the link (Vault)
//       { action: "alert_test" }                post the hello again
//       { action: "alert_disconnect" }          forget the link: no more messages
//       { action: "helper_add" | "helper_remove", email }     who may use the Missing SKUs page and nothing else
//       { action: "disconnect" }                forget the sign-in
// Also for the people on the sku_helpers list (page /tool/chuku/skus):
//       { action: "sku_list" }                  products whose slips print no SKU, and 4Seller's SKUs, names, bins and photos
//       { action: "sku_save", product, sku }    the SKU of one of those products; null = it never has one
//       { action: "sku_undo", product }         take back a decision this person made themselves
// Called by the schedule, with the x-sync-key header:
//       { action: "sku_alert_run" }             tell the Lark group about products not announced yet
import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

// Fixed addresses (as published by 4Seller on 2026-12-14). Not looked up at run time, so a changed
// metadata page cannot point the sign-in somewhere else.
const FS = "https://www.4seller.com";
const MCP = FS + "/api/mcp";
const AUTHORIZE = FS + "/api/oauth2/mcp/authorize";
const TOKEN = FS + "/api/oauth2/access-token";
const REGISTER = FS + "/api/oauth2/register";
const REDIRECT = "https://alire.org/tool/chuku/keys/";      // where 4Seller sends the browser back
const READ_TOOLS = new Set(["list_inventory", "list_stores"]);
const FLOW_MINUTES = 15;

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const admin = createClient(SUPABASE_URL, SERVICE_KEY);
class Fail extends Error { constructor(public status: number, message: string, public code = "error") { super(message); } }

const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const random = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)));
const challengeOf = async (verifier: string) => b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));

type Conn = { client_id: string | null; status: string; access_expires_at: string | null; connected_by: string | null; connected_at: string | null; last_ok_at: string | null; last_error: string | null };
async function conn(): Promise<Conn> {
  const { data, error } = await admin.from("fourseller_conn").select("client_id, status, access_expires_at, connected_by, connected_at, last_ok_at, last_error").eq("id", 1).maybeSingle();
  if (error) throw new Fail(500, "the 4Seller table is not set up: " + error.message);
  if (!data) throw new Fail(500, "the 4Seller table has no row (run chuku/fourseller.sql)");
  return data as Conn;
}
async function setConn(patch: Record<string, unknown>) {
  const { error } = await admin.from("fourseller_conn").update(patch).eq("id", 1);
  if (error) throw new Fail(500, "could not save the 4Seller state: " + error.message);
}
// A line in the events table (never anything secret). Used to see how long 4Seller's sign-in really lasts.
const note = (kind: string, detail: Record<string, unknown>, email: string | null = null) =>
  admin.from("events").insert({ kind, shop: null, email, detail, agent: null }).then(() => {}, () => {});
async function needsSignin(why: string) {
  await setConn({ status: "needs_signin", refreshing_until: null, last_error: why });
  await note("fourseller_needs_signin", { why });
}
async function secret(name: string): Promise<string | null> {
  const { data, error } = await admin.rpc("fourseller_secret_get", { p_name: name });
  if (error) throw new Fail(500, "could not read the vault: " + error.message);
  return data ? String(data) : null;
}
async function setSecret(name: string, value: string) {
  const { error } = await admin.rpc("fourseller_secret_set", { p_name: name, p_value: value });
  if (error) throw new Fail(500, "could not write the vault: " + error.message);
}
async function dropSecret(name: string) {
  const { error } = await admin.rpc("fourseller_secret_drop", { p_name: name });
  if (error) throw new Fail(500, "could not clear the vault: " + error.message);
}
// Forget this site's app at 4Seller, so the next Connect registers a new one.
async function resetClient() {
  const { error } = await admin.rpc("fourseller_client_reset");
  if (error) throw new Fail(500, "could not reset the 4Seller app: " + error.message);
}

// What 4Seller said went wrong, without anything secret in it.
const oauthError = (http: number, b: any) => `4Seller answered ${http}` + (b && (b.error || b.message || b.msg) ? `: ${String(b.error_description || b.error || b.message || b.msg).slice(0, 200)}` : "");

// This site's app at 4Seller. Registered once, by this function, the first time someone connects.
async function ensureClient(): Promise<{ id: string; secret: string | null }> {
  const c = await conn();
  if (c.client_id) return { id: c.client_id, secret: await secret("client_secret") };
  const r = await fetch(REGISTER, {
    method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, signal: AbortSignal.timeout(15000),
    body: JSON.stringify({ client_name: "Chuku", redirect_uris: [REDIRECT], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "client_secret_post" }),
  });
  const b: any = await r.json().catch(() => null);
  if (!r.ok || !b?.client_id) throw new Fail(502, "could not register with 4Seller. " + oauthError(r.status, b));
  // Saved in one step. If someone else registered at the same moment, theirs is kept and used.
  const mine = String(b.client_id), mySecret = b.client_secret ? String(b.client_secret) : null;
  const { data: kept, error } = await admin.rpc("fourseller_client_set", { p_id: mine, p_secret: mySecret });
  if (error) throw new Fail(500, "could not save the 4Seller app: " + error.message);
  if (String(kept) !== mine) return { id: String(kept), secret: await secret("client_secret") };
  return { id: mine, secret: mySecret };
}

async function tokenRequest(params: Record<string, string>): Promise<{ http: number; body: any }> {
  const client = await ensureClient();
  const form = new URLSearchParams({ ...params, client_id: client.id });
  if (client.secret) form.set("client_secret", client.secret);
  const r = await fetch(TOKEN, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" }, body: form, signal: AbortSignal.timeout(15000) });
  return { http: r.status, body: await r.json().catch(() => null) };
}
// renew = true when an existing sign-in is being renewed: it must not bring back a connection that was
// disconnected in the meantime.
async function saveTokens(b: any, renew: boolean, extra: Record<string, unknown> = {}) {
  if (b.refresh_token) await setSecret("refresh_token", String(b.refresh_token));     // first: 4Seller may hand out a new one each time
  else if (!renew) await dropSecret("refresh_token");                                  // a new sign-in never keeps an older one's refresh token
  await setSecret("access_token", String(b.access_token));
  const seconds = Number(b.expires_in) > 0 ? Number(b.expires_in) : 600;
  let q = admin.from("fourseller_conn").update({ status: "connected", access_expires_at: new Date(Date.now() + seconds * 1000).toISOString(), refreshing_until: null, last_error: null, ...extra }).eq("id", 1);
  if (renew) q = q.eq("status", "connected");
  const { data, error } = await q.select("id");
  if (error) throw new Fail(500, "could not save the 4Seller state: " + error.message);
  if (!data?.length) {                             // disconnected while the renewal was on its way
    await dropSecret("access_token"); await dropSecret("refresh_token");
    throw new Fail(409, "4Seller is not connected", "not_connected");
  }
  // Names of the fields 4Seller sent and the lifetimes it stated. No values of tokens.
  await note("fourseller_token", { renew, fields: Object.keys(b).sort(), expires_in: b.expires_in ?? null, refresh_expires_in: b.refresh_expires_in ?? b.refresh_token_expires_in ?? null, token_type: b.token_type ?? null, got_refresh: !!b.refresh_token });
}

const fresh = (c: Conn) => !!c.access_expires_at && new Date(c.access_expires_at).getTime() > Date.now() + 60_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// A working access token. Renews it with the refresh token when it has run out; one renewal at a time.
// force = 4Seller just refused the stored token.
async function accessToken(force = false): Promise<string> {
  let c = await conn();
  const notConnected = () => new Fail(409, c.status === "needs_signin" ? "4Seller needs a new sign-in" : "4Seller is not connected", "not_connected");
  if (c.status !== "connected") throw notConnected();
  if (!force && fresh(c)) { const t = await secret("access_token"); if (t) return t; }
  const refresh = await secret("refresh_token");
  if (!refresh) {
    // Nothing to renew with. Keep using the token until 4Seller itself refuses it.
    if (!force) { const t = await secret("access_token"); if (t) return t; }
    await needsSignin(force ? "4Seller refused the sign-in and gave nothing to renew it with" : "no sign-in is stored");
    throw new Fail(409, "4Seller needs a new sign-in", "not_connected");
  }
  const before = c.access_expires_at;
  const { data: mine, error: claimError } = await admin.rpc("fourseller_claim_refresh");
  if (claimError) throw new Fail(500, "could not start renewing the 4Seller sign-in: " + claimError.message);
  if (!mine) {                                    // someone else is renewing right now: wait for their result
    for (let i = 0; i < 8; i++) {
      await sleep(1000); c = await conn();
      if (c.status !== "connected") throw notConnected();
      if (fresh(c) && c.access_expires_at !== before) { const t = await secret("access_token"); if (t) return t; }
    }
    throw new Fail(503, "4Seller sign-in is being renewed, try again in a moment", "busy");
  }
  if (!force) {                                   // renewed by someone else between the look and the claim
    c = await conn();
    if (c.status === "connected" && fresh(c)) { const t = await secret("access_token"); if (t) { await setConn({ refreshing_until: null }); return t; } }
  }
  let res: { http: number; body: any };
  try { res = await tokenRequest({ grant_type: "refresh_token", refresh_token: refresh }); }
  catch (e) { await setConn({ refreshing_until: null, last_error: "renewal did not reach 4Seller" }); throw new Fail(502, "could not reach 4Seller to renew the sign-in: " + String((e as any)?.message ?? e)); }
  if (res.http >= 200 && res.http < 300 && res.body?.access_token) { await saveTokens(res.body, true); return String(res.body.access_token); }
  const why = oauthError(res.http, res.body);
  if ((res.http === 400 || res.http === 401) && res.body) {     // 4Seller itself says this sign-in is no longer accepted
    await needsSignin(why);
    if (String(res.body.error ?? "") === "invalid_client") await resetClient();
    throw new Fail(409, "4Seller needs a new sign-in. " + why, "not_connected");
  }
  await setConn({ refreshing_until: null, last_error: why });
  throw new Fail(502, "could not renew the 4Seller sign-in. " + why);
}

// ---------- 4Seller's MCP server (JSON-RPC over HTTP; answers come as JSON or as an event stream) ----------
async function readRpc(r: Response, id: number): Promise<any> {
  if (!(r.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const text = await r.text();
    try { return JSON.parse(text); } catch { return null; }
  }
  if (!r.body) return null;
  // Event stream: events end with a blank line, an event's data: lines belong together. Stop at the answer
  // with our id, without waiting for 4Seller to close the stream.
  const reader = r.body.getReader(), dec = new TextDecoder(); let buf = "";
  const take = (last: boolean): any => {
    const events = buf.split(/\r?\n\r?\n/);
    buf = last ? "" : events.pop() ?? "";
    for (const ev of events) {
      const data = ev.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
      if (!data) continue;
      try { const m = JSON.parse(data); if (m && m.id === id) return m; } catch { /* not a message */ }
    }
    return null;
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (value) buf += dec.decode(value, { stream: true });
      const m = take(done); if (m) return m;
      if (done) return null;
    }
  } finally { reader.cancel().catch(() => {}); }
}
type Call = (tool: string, args?: Record<string, unknown>) => Promise<any>;
async function openMcp(): Promise<Call> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await accessToken(attempt > 0);
    const headers: Record<string, string> = { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
    const post = (body: unknown) => fetch(MCP, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) });
    const r = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "chuku", version: "1" } } });
    if (r.status === 401 && attempt === 0) { await r.body?.cancel(); continue; }     // the token ran out early: renew once
    if (r.status === 401) { await r.body?.cancel(); await needsSignin("4Seller refused the renewed sign-in"); throw new Fail(409, "4Seller needs a new sign-in", "not_connected"); }
    const init = await readRpc(r, 1);
    if (!r.ok || !init?.result) throw new Fail(502, `4Seller did not open the connection (${r.status})` + (init?.error?.message ? ": " + String(init.error.message).slice(0, 200) : ""));
    const session = r.headers.get("mcp-session-id"); if (session) headers["Mcp-Session-Id"] = session;
    headers["MCP-Protocol-Version"] = String(init.result.protocolVersion || "2025-06-18");
    await post({ jsonrpc: "2.0", method: "notifications/initialized" }).then((x) => x.body?.cancel(), () => {});
    let id = 1;
    return async (tool, args = {}) => {
      if (!READ_TOOLS.has(tool)) throw new Fail(400, "not a read tool: " + tool);      // the read-only rule
      const my = ++id;
      const res = await post({ jsonrpc: "2.0", id: my, method: "tools/call", params: { name: tool, arguments: args } });
      const msg = await readRpc(res, my);
      if (!res.ok || !msg) throw new Fail(502, `4Seller did not answer ${tool} (${res.status})`);
      if (msg.error) throw new Fail(502, `4Seller: ${String(msg.error.message ?? "error").slice(0, 300)}`);
      const out = msg.result ?? {};
      const textPart = Array.isArray(out.content) ? out.content.find((p: any) => p?.type === "text" && typeof p.text === "string")?.text : null;
      if (out.isError) throw new Fail(502, `4Seller: ${String(textPart ?? "the tool failed").slice(0, 300)}`);
      if (out.structuredContent !== undefined && out.structuredContent !== null) return out.structuredContent;
      if (textPart == null) throw new Fail(502, `4Seller gave ${tool} no data`);
      try { return JSON.parse(textPart); } catch { throw new Fail(502, `4Seller's answer to ${tool} was not data: ${textPart.slice(0, 120)}`); }
    };
  }
  throw new Fail(502, "4Seller did not open the connection");
}

// The product photo's address as 4Seller gives it: an https address, or null. Anything else is not shown.
function imageUrl(v: unknown): string | null {
  try {
    const x: any = Array.isArray(v) ? v[0] : v, t = String((x && typeof x === "object" ? x.url ?? x.src : x) ?? "").trim();
    const u = new URL(t.startsWith("//") ? "https:" + t : t); return u.protocol === "https:" && !u.username && u.href.length <= 1000 ? u.href : null;
  } catch { return null; }
}
// What 4Seller has in the photo field when it is something imageUrl cannot use, so it is not mistaken for "no photo".
function imageOdd(v: unknown): string | null {
  if (imageUrl(v) || v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length)) return null;
  return (typeof v === "string" ? v.trim() : JSON.stringify(v) ?? "").slice(0, 200) || null;
}
// One inventory row, only the fields Chuku uses.
const row = (r: any) => ({
  sku: r?.sku ?? null, product: r?.productName ?? null, warehouse: r?.warehouseName ?? null, location: r?.locationName ?? null,
  image: imageUrl(r?.image), image_odd: imageOdd(r?.image), on_hand: r?.onHandQty ?? null, available: r?.availableQty ?? null, safety_stock: r?.safetyStockQty ?? null,
});
const records = (d: any): any[] => Array.isArray(d?.records) ? d.records : Array.isArray(d?.result?.records) ? d.result.records : Array.isArray(d?.data?.records) ? d.data.records : [];
const totalOf = (d: any): number | null => { const t = d?.total ?? d?.result?.total ?? d?.data?.total; return Number.isFinite(Number(t)) ? Number(t) : null; };

// ---------- the bin list (public lookup) ----------
const FRESH_MS = 2 * 60_000;            // 4Seller is read at most this often for the public lookup
const STALE_MS = 6 * 3600_000;          // when 4Seller cannot be read, a copy older than this is not shown
const skuKey = (v: unknown) => String(v ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");   // TOY-BK0141-A and TOY-BK-0141-A are the same SKU
const noBin = (name: string) => !name || /^default\b/i.test(name);   // 4Seller's built-in "Default" location is not a bin
type BinRow = { sku: string; bins: string[]; image?: string; image_odd?: true };
type Bins = { at: number; map: Map<string, string[]>; photo: Map<string, string> };   // both by skuKey
let mem: { read: number; bins: Bins } | null = null;                  // this instance's own short memory of the copy

// One entry per SKU: the bins that hold stock; when none holds stock, every bin the SKU has. And its photo's address
// when 4Seller has one.
function shape(recs: any[]): BinRow[] {
  const by = new Map<string, { sku: string; all: string[]; stocked: string[]; image: string | null; odd: boolean }>();
  for (const r of recs) {
    const sku = String(r?.sku ?? "").trim(), k = skuKey(sku); if (!k) continue;
    const e = by.get(k) ?? { sku, all: [], stocked: [], image: null, odd: false }; by.set(k, e);
    e.image ??= imageUrl(r?.image); e.odd ||= imageOdd(r?.image) !== null;   // only yes or no is kept: odd text could make the bin list impossible to save
    const bin = String(r?.locationName ?? "").trim(); if (noBin(bin)) continue;
    if (!e.all.includes(bin)) e.all.push(bin);
    if (Number(r?.onHandQty) > 0 && !e.stocked.includes(bin)) e.stocked.push(bin);
  }
  return [...by.values()].map((e) => ({ sku: e.sku, bins: e.stocked.length ? e.stocked : e.all, ...(e.image ? { image: e.image } : e.odd ? { image_odd: true as const } : {}) }));
}
// The whole inventory, page by page. Throws rather than hand back a part of it: a short answer saved as the
// full list would show products as "not in 4Seller".
async function pullRecords(): Promise<any[]> {
  const stopAt = Date.now() + 60_000, call = await openMcp(), seen = new Set<string>(), recs: any[] = [];
  let total: number | null = null, lastFull = true;
  for (let page = 1; ; page++) {
    if (page > 200 || Date.now() > stopAt) throw new Fail(502, "the 4Seller inventory took too long to read");
    const d = await call("list_inventory", { pageCurrent: page, pageSize: 100 });
    const got = records(d); total = totalOf(d) ?? total; lastFull = got.length >= 100; let added = 0;
    for (const r of got) { const id = `${r?.skuId}|${r?.warehouseId}|${r?.locationId}`; if (seen.has(id)) continue; seen.add(id); recs.push(r); added++; }
    if (!got.length || !added || (total !== null ? page * 100 >= total : !lastFull)) break;
  }
  // Complete only when 4Seller's own count is reached (or, with no count given, when the last page was a short one).
  if (total !== null ? recs.length < total : (lastFull || !recs.length)) throw new Fail(502, `4Seller gave ${recs.length} of ${total ?? "an unknown number of"} inventory rows`);
  return recs;
}
async function pullAll(): Promise<{ rows: BinRow[]; total: number }> {
  const recs = await pullRecords();
  return { rows: shape(recs), total: recs.length };
}
async function readCopy(): Promise<{ rows: BinRow[]; pulled_at: string | null; last_error?: string | null }> {
  const { data, error } = await admin.from("fourseller_bins").select("rows, pulled_at, last_error").eq("id", 1).maybeSingle();
  if (error || !data) throw new Fail(500, "the bin list table is not set up" + (error ? ": " + error.message : ""));
  return { rows: Array.isArray(data.rows) ? data.rows as BinRow[] : [], pulled_at: data.pulled_at, last_error: data.last_error };
}
const EMPTY_COPY = { rows: [], total: null, pulled_at: null, pulling_until: null, last_error: null };
let failed: { at: number; e: unknown } | null = null;                 // this instance's short memory of "cannot be read"
const setCopy = (patch: Record<string, unknown>) => admin.from("fourseller_bins").update(patch).eq("id", 1).then(() => {}, () => {});
async function bins(): Promise<Bins> {
  if (mem && Date.now() - mem.read < 20_000) return mem.bins;
  if (failed && Date.now() - failed.at < 20_000) throw failed.e;
  try { return await binsNow(); } catch (e) { failed = { at: Date.now(), e }; throw e; }
}
async function binsNow(): Promise<Bins> {
  let copy = await readCopy();
  const age = () => copy.pulled_at ? Date.now() - new Date(copy.pulled_at).getTime() : Infinity;
  if (age() > FRESH_MS) {
    const { data: mine, error } = await admin.rpc("fourseller_claim_pull");
    if (error) throw new Fail(500, "could not start reading 4Seller: " + error.message);
    if (mine) {
      copy = await readCopy();                    // someone may have finished a read between the look and the claim
      if (age() <= FRESH_MS) await setCopy({ pulling_until: null });
      else {
        try {
          const p = await pullAll(), now = new Date().toISOString();
          const { error: saveError } = await admin.from("fourseller_bins").update({ rows: p.rows, total: p.total, pulled_at: now, pulling_until: null, last_error: null }).eq("id", 1);
          if (saveError) throw new Fail(500, "could not save the bin list: " + saveError.message);
          if ((await conn()).status === "not_connected") {      // disconnected while this read was under way: keep nothing
            await setCopy(EMPTY_COPY); copy = { rows: [], pulled_at: null }; mem = null;
            throw new Fail(409, "4Seller is not connected", "not_connected");
          }
          copy = { rows: p.rows, pulled_at: now };
          await setConn({ last_ok_at: now }).catch(() => {});
        } catch (e) {
          // The claim is kept for 2 more minutes, so a 4Seller that fails is not asked again on every request.
          await setCopy({ pulling_until: new Date(Date.now() + FRESH_MS).toISOString(), last_error: String((e as any)?.message ?? e).slice(0, 300) });
          if (age() > STALE_MS) throw e;          // nothing recent enough to show instead
        }
      }
    } else if (age() > STALE_MS) {                // nothing to show and someone else is reading 4Seller (or it just failed)
      if (copy.last_error) throw new Fail(502, "4Seller could not be read");   // it just failed: do not make the page wait
      for (let i = 0; i < 8 && age() > STALE_MS && !copy.last_error; i++) { await sleep(1500); copy = await readCopy(); }
      if (age() > STALE_MS) throw new Fail(503, "4Seller is being read, try again in a moment", "busy");
    }
  }
  const map = new Map<string, string[]>(), photo = new Map<string, string>();
  for (const r of copy.rows) {
    const k = skuKey(r?.sku); if (!k) continue;
    map.set(k, Array.isArray(r.bins) ? r.bins.map(String) : []);
    const u = imageUrl(r.image); if (u) photo.set(k, u);
  }
  const out = { at: new Date(copy.pulled_at!).getTime(), map, photo };
  mem = { read: Date.now(), bins: out };
  return out;
}

// ---------- the match list (product name on a slip -> SKU in 4Seller) ----------
const NAME_MAX = 200;
// The same product is listed under slightly different names: "Z-JIE STAR Sunflower (X88051)*K", "JIE STAR Sunflower
// (X88051)*K • 465 Pieces: ...". Left out of the comparison: an X, Y or Z listing code at the front (X-, Y17-, Z3-,
// but not the X of X-Wing or X-Large), the *K, *N, *C or *Z mark and everything after it, capitals, spaces and
// punctuation, except what tells sizes apart (1:24, 1.5, S26+). Nothing is guessed beyond that: names that differ in
// any other way are different products, because a wrong bin is worse than no bin.
function nameKey(v: unknown): string {
  let s = String(v ?? "").slice(0, NAME_MAX).normalize("NFKC").replace(/\s+/g, " ").trim();
  s = s.replace(/^[XYZ]\s?(?:\d{1,2}\s?[-\u2013\u2014]|[-\u2013\u2014](?!\s?(?:wing|large|small|long|ray|men|shaped?|axis)\b))\s?/i, "");
  const m = s.match(/^(.{6,}?)\s?\*\s?[KNCZ](?![A-Za-z])/i); if (m) s = m[1];
  return s.toLowerCase().replace(/(?<!\d)[.:\/-]|[.:\/-](?!\d)|[^\p{L}\p{N}.:\/+-]/gu, "");
}
type Match = { name_key: string; product: string; slip_sku: string | null; sku: string | null; status: string; note: string | null; decided_by: string | null; decided_at: string | null };
let matchMem: { read: number; map: Map<string, Match> } | null = null;
async function readMatches(): Promise<Map<string, Match>> {
  const map = new Map<string, Match>();
  for (let from = 0; from < 20_000; from += 1000) {
    const { data, error } = await admin.from("sku_matches").select("name_key, product, slip_sku, sku, status, note, decided_by, decided_at").order("name_key").range(from, from + 999);
    if (error) throw new Fail(500, "the match list is not set up (run chuku/sku-matches.sql): " + error.message);
    for (const r of data ?? []) map.set(r.name_key, r as Match);
    if ((data ?? []).length < 1000) break;
  }
  return map;
}
// For the public lookup: remembered for 20 seconds, like the bins.
async function matchesNow() {
  if (!matchMem || Date.now() - matchMem.read > 20_000) matchMem = { read: Date.now(), map: await readMatches() };
  return matchMem.map;
}

// ---------- the bundle list (bundle SKU -> the 4Seller products in it) ----------
type Part = { sku: string; qty: number };
type Bundle = { sku_key: string; sku: string; product: string; parts: Part[]; saved_by: string | null; saved_at: string };
let bundleMem: { read: number; map: Map<string, Bundle> } | null = null;
async function readBundles(): Promise<Map<string, Bundle>> {
  const { data, error } = await admin.from("sku_bundles").select("sku_key, sku, product, parts, saved_by, saved_at").order("sku").limit(1000);
  if (error) throw new Fail(500, "the bundle list is not set up (run chuku/sku-bundles.sql): " + error.message);
  return new Map((data ?? []).map((r) => [String(r.sku_key), r as Bundle]));
}
// For the public lookup: remembered for 20 seconds, like the bins. When it cannot be read the last list is used, or none.
async function bundlesNow(): Promise<Map<string, Bundle>> {
  if (bundleMem && Date.now() - bundleMem.read < 20_000) return bundleMem.map;
  try { bundleMem = { read: Date.now(), map: await readBundles() }; } catch { return bundleMem?.map ?? new Map(); }
  return bundleMem.map;
}
type Found = { bins: string[]; parts: { sku: string; qty: number; bins: string[] }[] | null };
// A SKU's bins. A bin 4Seller itself gives for the SKU wins; a bundle gets the bins of its items. bins is every bin of
// every item, and empty when an item has none: part of a bundle must never look like all of it. null = unknown SKU.
function find(sku: string, map: Map<string, string[]>, bundles: Map<string, Bundle>): Found | null {
  const own = map.get(skuKey(sku)), bundle = own?.length ? undefined : bundles.get(skuKey(sku));
  if (!bundle) return own ? { bins: own, parts: null } : null;
  const parts = bundle.parts.map((p) => ({ sku: String(p.sku), qty: Number(p.qty) || 1, bins: map.get(skuKey(p.sku)) ?? [] }));
  return { bins: parts.every((p) => p.bins.length) ? [...new Set(parts.flatMap((p) => p.bins))] : [], parts };
}
// 4Seller's products with their names, then the bundles, so a person can see what they are choosing. Read fresh.
type Item = { sku: string; product: string; bins: string[]; parts?: Found["parts"] };      // parts: only for a bundle
async function inventoryNow(bundles: Map<string, Bundle>): Promise<{ inventory: Item[]; inventory_error: string | null }> {
  try {
    const recs = await pullRecords(), names = new Map<string, string>(), rows = shape(recs);
    for (const r of recs) { const k = skuKey(r?.sku); if (k && !names.get(k)) names.set(k, String(r?.productName ?? "").slice(0, 300)); }
    const map = new Map(rows.map((r) => [skuKey(r.sku), r.bins]));
    const item = (sku: string, product: string): Item => { const f = find(sku, map, bundles); return { sku, product, bins: f?.bins ?? [], ...(f?.parts ? { parts: f.parts } : {}) }; };
    const items = rows.map((r) => item(r.sku, names.get(skuKey(r.sku)) ?? ""));
    for (const b of bundles.values()) if (!map.has(b.sku_key)) items.push(item(b.sku, b.product));
    return { inventory: items, inventory_error: null };
  } catch (e) { return { inventory: [], inventory_error: String((e as any)?.message ?? e).slice(0, 300) }; }
}
// Which of these SKUs 4Seller does not have. The copy can be a few minutes old: a SKU it lacks may have just been
// added, so 4Seller itself is asked about those.
async function notInFourSeller(skus: string[], map: Map<string, string[]>): Promise<string[]> {
  const unknown = skus.filter((x) => !map.has(skuKey(x))); if (!unknown.length) return [];
  const bad: string[] = [], ask = unknown.filter((x) => skuKey(x)).slice(0, 20), call = ask.length ? await openMcp() : null;
  for (const sku of unknown) if (!call || !ask.includes(sku) || !records(await call("list_inventory", { sku, pageCurrent: 1, pageSize: 5 })).some((r) => skuKey(r?.sku) === skuKey(sku))) bad.push(sku || "(empty)");
  return bad;
}

// Approve matches, or mark products as not in 4Seller (sku null). Used by the Keys page and the Missing SKUs page.
async function saveMatches(given: { product?: unknown; sku?: unknown }[], email: string): Promise<{ product: string; sku: string | null }[]> {
  const b = await bins(), bundles = await readBundles(), now = new Date().toISOString(), rows = new Map<string, { name_key: string; product: string; sku: string | null; status: string; note: null; decided_by: string; decided_at: string }>(), unknown: string[] = [];
  for (const x of given) {
    const product = String(x?.product ?? "").trim().slice(0, NAME_MAX), key = nameKey(product), sku = x?.sku == null ? null : String(x.sku).trim().slice(0, 60);
    if (!key) throw new Fail(422, "a product name is missing");
    if (sku !== null && !bundles.has(skuKey(sku)) && !b.map.has(skuKey(sku)) && !unknown.includes(sku)) unknown.push(sku);
    rows.set(key, { name_key: key, product, sku, status: sku === null ? "none" : "approved", note: null, decided_by: email, decided_at: now });
  }
  const bad = await notInFourSeller(unknown, b.map);
  if (bad.length) throw new Fail(422, "not a SKU in 4Seller: " + bad.join(", ") + ". Nothing was saved.");
  if (!rows.size) throw new Fail(422, "nothing to save");
  // A page opened before someone else decided must not undo that decision without a word.
  const current = await readMatches(), has = (sku: string) => b.map.has(skuKey(sku)) || bundles.has(skuKey(sku));
  // Open again when the approved SKU is no longer in 4Seller.
  const open = (m?: Match) => !m || m.status === "suggested" || (Date.now() - b.at < FRESH_MS + 60_000 && gone(m, has));
  const taken = [...rows.values()].filter((r) => { const m = current.get(r.name_key); return !!m && !open(m) && (m.status !== r.status || skuKey(m.sku) !== skuKey(r.sku)); });
  if (taken.length) throw new Fail(409, "already decided: " + taken.map((r) => r.product).join("; ") + ". Press Refresh; to change one, undo it first. Nothing was saved.");
  // Already decided the same way: left as it is, so it stays the decision of whoever made it.
  const fresh = [...rows.values()].filter((r) => open(current.get(r.name_key)));
  const { error } = fresh.length ? await admin.from("sku_matches").upsert(fresh, { onConflict: "name_key" }) : { error: null };
  if (error) throw new Fail(500, "could not save the matches: " + error.message);
  matchMem = null;
  return [...rows.values()].map((r) => ({ product: r.product, sku: r.sku }));
}

// ---------- products whose slips print no SKU, or one 4Seller does not have: the Missing SKUs page and the Lark messages ----------
const SKUS_PAGE = "https://alire.org/tool/chuku/skus/";
const REMIND_MS = 2 * 86400_000;        // still missing after this long: said once more, then never again
const RETRY_MS = 30 * 60_000;           // after Lark refused a message
// product: the name on the slips (what the label sorter looks up); title: Whatnot's own name for it. slip_sku: what the
// newest slip prints, "" for nothing; sku: what a person approved.
type Missing = { name_key: string; product: string; title: string; units: number; last_date: string | null; slip_sku: string; sku: string | null; guess: string | null; note: string | null };
// A suggestion that was undone is no guess any more: someone said it was wrong.
const guessOf = (m?: Match) => m?.sku && m.note !== "check: undone" ? { guess: m.sku, note: m.note } : { guess: null, note: null };
// Does 4Seller (or the bundle list) have this SKU? null = that cannot be told now, and then no SKU is called wrong.
// The saved copy is enough to find what may be wrong; now = true needs a list just read from 4Seller (bins() also hands
// out an older copy when 4Seller cannot be read: that is not good enough to call a SKU wrong).
type Has = ((sku: string) => boolean) | null;
async function skuCheck(now: boolean): Promise<Has> {
  try {
    const b = now ? await bins() : null; if (b && Date.now() - b.at > FRESH_MS + 60_000) return null;
    const keys = b ? new Set(b.map.keys()) : new Set((await readCopy()).rows.map((r) => skuKey(r?.sku))), bundles = await readBundles();
    return keys.size ? (sku) => keys.has(skuKey(sku)) || bundles.has(skuKey(sku)) : null;
  } catch { return null; }
}
// Products on recent slips of real Whatnot orders that print no SKU, or one 4Seller does not have. A name whose own
// newest slips print a good SKU is left out: its listing has been put right. decided: also the ones a person already gave
// a SKU (the packer sees their bin, but Whatnot still has to be put right). An approved SKU 4Seller no longer has counts
// as no answer.
const gone = (m: Match | undefined, has: Has) => m?.status === "approved" && !!has && !has(String(m.sku));
async function missingSkus(list: Map<string, Match>, has: Has, decided = false): Promise<Missing[]> {
  const { data, error } = await admin.rpc("sku_slip_products", { p_days: 45 });
  if (error) throw new Fail(500, "the missing-SKU list is not set up (run chuku/sku-alerts.sql): " + error.message);
  const good = new Map<string, string>(), by = new Map<string, Missing>(), wrong = (sku: unknown) => !sku || (!!has && !has(String(sku)));
  for (const r of data ?? []) if (!wrong(r.sku) && String(r.last_date) > (good.get(r.product) ?? "")) good.set(r.product, String(r.last_date));
  for (const r of data ?? []) {
    const product = String(r.product ?? "").slice(0, NAME_MAX), key = nameKey(product), date = String(r.last_date ?? ""), m = list.get(key), status = gone(m, has) ? "suggested" : m?.status ?? "suggested";
    if (!wrong(r.sku) || !key || (good.get(r.product) ?? "") >= date || !(status === "suggested" || (decided && status === "approved"))) continue;
    const e = by.get(key) ?? { name_key: key, product, title: String(r.title ?? "").slice(0, NAME_MAX), units: 0, last_date: null, slip_sku: "", sku: status === "approved" ? m!.sku : null, ...(m?.sku && has && !has(m.sku) ? guessOf() : guessOf(m)) }; by.set(key, e);
    e.units += Number(r.units) || 0;
    if (date > (e.last_date ?? "") || (date === e.last_date && r.sku)) { e.last_date = date; e.slip_sku = String(r.sku ?? "").slice(0, 60); }
  }
  return [...by.values()].sort((a, b) => b.units - a.units);
}
// Belongs on the Missing SKUs page: its slip printed no SKU, or one 4Seller does not have.
const forPage = (m: Match, has: Has) => !m.slip_sku || (!!has && !has(m.slip_sku));
// For the page: the same, and the suggestions from older slips that still wait for a yes.
async function missingForPage(list: Map<string, Match>, has: Has): Promise<Missing[]> {
  const out = await missingSkus(list, has), have = new Set(out.map((e) => e.name_key));
  for (const m of list.values()) if (m.status === "suggested" && !have.has(m.name_key) && forPage(m, has)) out.push({ name_key: m.name_key, product: m.product, title: m.product, units: 0, last_date: null, slip_sku: m.slip_sku ?? "", sku: null, ...guessOf(m) });
  return out;
}

// The link of a Lark (or Feishu) group bot, and nothing else: the server must not be made to post anywhere else.
const HOOK = /^https:\/\/open\.(?:larksuite\.com|feishu\.cn)\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9-]{16,80}$/;
// Names and SKUs go out as plain text, so a * or < in a name stays what it is. The title always has the word SKU in it
// (the bot may be set to only take messages with that word).
const textBlock = (content: string) => ({ tag: "div", text: { tag: "plain_text", content } });
const card = (title: string, blocks: unknown[], button: string) => ({ msg_type: "interactive", card: {
  config: { wide_screen_mode: true }, header: { template: "orange", title: { tag: "plain_text", content: title } },
  elements: [...blocks, { tag: "action", actions: [{ tag: "button", type: "primary", text: { tag: "plain_text", content: button }, url: SKUS_PAGE }] }] } });
const hello = () => card("Missing SKU alerts are on", [textBlock("When packing slips have products with no SKU, or with a SKU that is not in 4Seller, a table of them shows up in this chat.")], "Open the list");
// The table: p = product, s = its SKU in 4Seller, w = what to change in Whatnot. Lark shows 10 rows and arrows for the rest.
type Line = { p: string; s: string; w: string };
const table = (rows: Line[]) => ({ tag: "table", page_size: 10, row_height: "middle", header_style: { background_style: "grey", bold: true, lines: 1 }, rows, columns: [
  { name: "p", display_name: "Product", data_type: "text", width: "40%" }, { name: "s", display_name: "SKU in 4Seller", data_type: "text", width: "25%" }, { name: "w", display_name: "Update in Whatnot", data_type: "text", width: "35%" }] });
// The same without a table, for when Lark does not take one.
const plain = (rows: Line[]) => textBlock(rows.map((r) => `\u2022 ${r.p}\n   4Seller: ${r.s}. Whatnot: ${r.w}`).join("\n"));
// What a slip prints as SKU is shown only when it looks like a code, so a made-up slip cannot put words or links in the group.
// 3 to 20 characters, at most 6 digits, no word of 5 letters.
const codeOf = (sku: string) => /^(?=.{3,20}$)(?=.*\d)(?!(?:.*\d){7})(?!.*[A-Z]{5})[A-Z0-9]+(?:[-_][A-Z0-9]+){0,3}$/i.test(sku) ? sku : "";
function lineOf(e: { title: string; slip_sku: string; sku: string | null; guess: string | null }): Line {
  const code = codeOf(e.slip_sku), old = e.slip_sku && (code || "the SKU it has now"), p = e.title.length > 90 ? e.title.slice(0, 89) + "\u2026" : e.title;
  if (e.sku) return { p, s: e.sku, w: old ? `Change ${old} to this SKU` : "Add this SKU" };
  if (e.guess) return { p, s: e.guess + " (a guess)", w: old ? `Check the guess, then change ${old} to it` : "Check the guess, then add it" };
  return { p, s: "Not found yet", w: old ? `Has ${code || "a SKU"}, which 4Seller does not have. Find the right one` : "Has no SKU. Find it, then add it" };
}
const EXAMPLE = [{ title: "Example toy 1", slip_sku: "", sku: "TOY-XX-0001", guess: null }, { title: "Example toy 2", slip_sku: "", sku: null, guess: "TOY-XX-0002" }, { title: "Example toy 3", slip_sku: "TOY-OLD-03", sku: "TOY-XX-0003", guess: null }, { title: "Example toy 4", slip_sku: "", sku: null, guess: null }];
// null = Lark took it. sure = Lark itself said no; otherwise it is not known whether the message arrived.
async function post(url: string, message: unknown): Promise<null | { why: string; sure: boolean }> {
  if (!HOOK.test(url)) return { why: "the saved Lark link is not usable", sure: true };
  try {
    const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json; charset=utf-8" }, body: JSON.stringify(message), redirect: "error", signal: AbortSignal.timeout(15000) });
    const b: any = await r.json().catch(() => null);
    if (r.ok && b?.code === 0) return null;
    return { why: `Lark answered ${b?.code ?? r.status}: ${String(b?.msg ?? "no reason given").slice(0, 200)}`, sure: r.status < 500 || b?.code !== undefined };
  } catch (e) { return { why: "Lark did not answer: " + String((e as any)?.name ?? "error"), sure: false }; }      // never the message: it can hold the link
}
async function hookUrl(): Promise<string> {
  const { data, error } = await admin.rpc("sku_alert_hook_get");
  if (error) throw new Fail(500, "could not read the vault: " + error.message);
  if (!data) throw new Fail(409, "no Lark group is connected");
  return String(data);
}
const setAlert = async (patch: Record<string, unknown>) => { const { error } = await admin.from("sku_alert_state").update(patch).eq("id", 1); if (error) throw new Fail(500, "could not save the alert state: " + error.message); };

// The table, or the plain list when Lark itself says no to the table.
async function postLines(url: string, title: string, rows: Line[], notes: string[], button: string) {
  const send = (list: unknown) => post(url, card(title, [list, ...notes.map(textBlock)], button)), bad = await send(table(rows));
  return bad?.sure ? await send(plain(rows)) : bad;
}

type Said = { name_key: string; product: string; times: number; first_sent_at: string; last_sent_at: string };
// What the next message says: products never announced, and the ones due for their single reminder (9 AM-7 PM Pacific):
// nobody gave a SKU, or an order from after the message still prints the wrong thing.
async function nextAlert(now = false): Promise<{ fresh: Missing[]; again: Missing[]; said: Map<string, Said> }> {
  const all = await missingSkus(await readMatches(), await skuCheck(now), true), by = new Map<string, Missing>(), said = new Map<string, Said>();
  // One line per Whatnot title: from here on name_key is the title's key, as in sku_alerts. A SKU is never shown under
  // another product's name: not when the title is not the slip's own, nor when two products share a title.
  for (const e of all) {
    const key = nameKey(e.title); if (!key) continue;
    if (!key.startsWith(e.name_key) && !e.name_key.startsWith(key)) e.sku = e.guess = null;
    const o = by.get(key); if (!o) { by.set(key, { ...e, name_key: key }); continue; }
    o.units += e.units; if (skuKey(o.sku ?? o.guess) !== skuKey(e.sku ?? e.guess)) o.sku = o.guess = null; else o.sku ??= e.sku; if ((e.last_date ?? "") > (o.last_date ?? "")) { o.last_date = e.last_date; o.slip_sku = e.slip_sku; }
  }
  const open = [...by.values()];
  for (let from = 0; from < 20_000; from += 1000) {
    const { data, error } = await admin.from("sku_alerts").select("name_key, product, times, first_sent_at, last_sent_at").order("name_key").range(from, from + 999);
    if (error) throw new Fail(500, "the missing-SKU list is not set up (run chuku/sku-alerts.sql): " + error.message);
    for (const r of data ?? []) said.set(r.name_key, r as Said);
    if ((data ?? []).length < 1000) break;
  }
  const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", hour: "numeric", hourCycle: "h23" }).format(new Date()));
  const day = (at: string) => new Date(at).toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
  const due = (e: Missing) => { const s = said.get(e.name_key); return !!s && s.times === 1 && (!e.sku || (e.last_date ?? "") > day(s.last_sent_at)) && Date.now() - Date.parse(s.last_sent_at) > REMIND_MS && hour >= 9 && hour < 19; };
  return { fresh: open.filter((e) => !said.has(e.name_key)), again: open.filter(due), said };
}
const ROOM = 14_000;                     // bytes of table rows in one message (Lark takes 20 KB in all)
// As many products as fit in one message; the others stay unannounced and go with the next run, 5 minutes later.
function fitting(list: Missing[], room: number): { take: Missing[]; used: number } {
  const take: Missing[] = []; let used = 0;
  for (const e of list) { const n = new TextEncoder().encode(JSON.stringify(lineOf(e))).length + 1; if (used + n > room) break; used += n; take.push(e); }
  return { take, used };
}
function sendAlert(url: string, fresh: Missing[], again: Missing[]) {
  const n = fresh.length || again.length, one = n === 1, rows = [...fresh, ...again], old = rows.some((e) => e.slip_sku);
  return postLines(url, fresh.length ? `${n} product${one ? " needs its" : "s need their"} SKU fixed in Whatnot` : `Reminder: ${n} product${one ? " still needs its" : "s still need their"} SKU fixed in Whatnot`, rows.map(lineOf), [
    ...(fresh.length && again.length ? [`The last ${again.length === 1 ? "one was" : again.length + " were"} in an earlier message too.`] : []),
    ...(rows.some((e) => !e.sku) ? ["Press the button to find a SKU or say yes to a guess. The packer sees the bin after that."] : []),
    ...(old ? ["If a SKU that 4Seller does not have is a bundle (a set), do not change it. Tell the person who runs Chuku, who can add it on the Keys page."] : []),
  ], "Open the list");
}
async function runAlert(): Promise<Record<string, unknown>> {
  const { data: mine, error } = await admin.rpc("sku_alert_claim");
  if (error) throw new Fail(500, "the missing-SKU list is not set up (run chuku/sku-alerts.sql): " + error.message);
  if (!mine) return { skipped: "no group connected, another run is going, or waiting after a problem" };
  const now = new Date().toISOString(), done = (patch: Record<string, unknown>) => setAlert({ running_until: null, last_run_at: now, ...patch });
  try {
    let next = await nextAlert();
    // Before a SKU is called unknown in the group, 4Seller itself is asked, not the saved copy.
    if ([...next.fresh, ...next.again].some((e) => e.slip_sku)) next = await nextAlert(true);
    const said = next.said, one = fitting(next.fresh, ROOM), fresh = one.take, again = fresh.length < next.fresh.length ? [] : fitting(next.again, ROOM - one.used).take;
    if (!fresh.length && !again.length) { await done({ next_try_at: null, last_error: null }); return { sent: 0 }; }
    const url = await hookUrl();
    // Written down before it is sent: if this run dies half way, nobody gets the same message every 5 minutes.
    const rows = [...fresh, ...again].map((e) => { const s = said.get(e.name_key); return { name_key: e.name_key, product: e.title, times: (s?.times ?? 0) + 1, first_sent_at: s?.first_sent_at ?? now, last_sent_at: now }; });
    const { error: saveError } = await admin.from("sku_alerts").upsert(rows, { onConflict: "name_key" });
    if (saveError) throw new Fail(500, "could not note the announced products: " + saveError.message);
    const bad = await sendAlert(url, fresh, again);
    if (bad) {
      // Not in the chat: as if it was never tried, so it goes again in half an hour. When Lark just did not answer it may
      // be in the chat after all, so that is tried only once more.
      const { data: st } = await admin.from("sku_alert_state").select("unsure").eq("id", 1).maybeSingle(), unsure = bad.sure ? 0 : (Number(st?.unsure) || 0) + 1;
      if (unsure < 2) {
        const back = [fresh.length ? await admin.from("sku_alerts").delete().eq("first_sent_at", now) : null, again.length ? await admin.from("sku_alerts").upsert(again.map((e) => said.get(e.name_key)!), { onConflict: "name_key" }) : null];
        for (const b of back) if (b?.error) throw new Fail(500, bad.why + "; and it could not be put back: " + b.error.message);
      }
      await setAlert({ unsure: unsure < 2 ? unsure : 0 });
      throw new Fail(502, bad.why);
    }
    await done({ unsure: 0, next_try_at: null, last_error: null, last_sent_at: now, last_count: rows.length });
    await note("sku_alert_sent", { fresh: fresh.length, again: again.length, products: rows.slice(0, 50).map((r) => r.product) });
    return { sent: rows.length };
  } catch (e) {
    const why = String((e as any)?.message ?? e).slice(0, 300);
    await done({ next_try_at: new Date(Date.now() + RETRY_MS).toISOString(), last_error: why }).catch(() => {});
    return { error: why };
  }
}

// The request text, or null when it is longer than any real question (the rest is read and thrown away:
// answering before the whole request has arrived leaves the caller hanging).
async function readBody(req: Request, max = 100_000): Promise<string | null> {
  const reader = req.body?.getReader(); if (!reader) return "";
  const dec = new TextDecoder(); let text = "", n = 0;
  for (;;) {
    const { done, value } = await reader.read(); if (done) break;
    n += value.length; if (n <= max) text += dec.decode(value, { stream: true });
  }
  return n > max ? null : text + dec.decode();
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json(405, { error: "POST only" });
  const text = await readBody(req);
  if (text === null) return json(413, { error: "too large" });
  let body: Record<string, unknown>;
  try { body = JSON.parse(text); } catch { return json(400, { error: "bad json" }); }
  if (!body || typeof body !== "object") return json(400, { error: "bad json" });
  const action = String(body.action ?? "");

  // Public: bin codes and photo links for the SKU codes given. Says nothing else, and never why a read failed.
  if (action === "locations") {
    try {
      const asked = (Array.isArray(body.skus) ? body.skus.slice(0, 500) : []).filter((x) => typeof x === "string" || typeof x === "number").map((x) => String(x).slice(0, 60)).filter(Boolean);
      const b = await bins(), list = await bundlesNow();
      const locations: Record<string, string[]> = {}, known: string[] = [], photos: Record<string, string> = {};
      const bundles: Record<string, NonNullable<Found["parts"]>> = {};
      const addPhoto = (sku: string) => { const u = b.photo.get(skuKey(sku)); if (u) photos[sku] = u; };
      for (const sku of asked) { const hit = find(sku, b.map, list); if (!hit) continue; known.push(sku); if (hit.bins.length) locations[sku] = hit.bins; if (hit.parts) bundles[sku] = hit.parts; addPhoto(sku); }
      // Product names on the approved match list. A problem here never costs the caller the bins above.
      const matches: Record<string, { sku: string; bins: string[] }> = {}, absent: string[] = [];
      const names = (Array.isArray(body.products) ? body.products.slice(0, 500) : []).filter((x) => typeof x === "string" && x) as string[];
      if (names.length) {
        try {
          const approved = await matchesNow();
          for (const full of names) {
            const name = full.slice(0, NAME_MAX), m = approved.get(nameKey(name)); if (!m) continue;
            if (m.status === "none") { absent.push(name); continue; }
            const hit = m.status === "approved" && m.sku ? find(m.sku, b.map, list) : null;
            if (hit) { matches[name] = { sku: String(m.sku), bins: hit.bins }; if (hit.parts) bundles[String(m.sku)] = hit.parts; addPhoto(String(m.sku)); }      // a SKU 4Seller no longer has is not shown
          }
        } catch { /* no match list: the slip SKUs still work */ }
      }
      return json(200, { ok: true, asked: asked.length, known, locations, bundles, matches, absent, photos, as_of: new Date(b.at).toISOString() });
    } catch (e) {
      return json(200, { ok: false, error: e instanceof Fail && e.code === "not_connected" ? "4Seller is not connected" : e instanceof Fail && e.code === "busy" ? "4Seller is being read, try again in a moment" : "4Seller could not be read" });
    }
  }

  // The schedule: the key only the database and this server know.
  if (action === "sku_alert_run") {
    const { data } = await admin.from("chuku_settings").select("value").eq("key", "sync_key").maybeSingle();
    if (!data?.value || req.headers.get("x-sync-key") !== data.value) return json(401, { error: "not for you" });
    try { return json(200, { ok: true, ...(await runAlert()) }); } catch (e) { return json(500, { error: String((e as any)?.message ?? e).slice(0, 300) }); }
  }

  // Everything else: who is calling? Must be a signed-in user on the allowed list, or for the Missing SKUs page a helper.
  const auth = req.headers.get("Authorization") ?? "";
  const asUser = createClient(SUPABASE_URL, ANON_KEY, { global: { headers: { Authorization: auth } } });
  const { data: userData, error: userErr } = await asUser.auth.getUser();
  if (userErr || !userData?.user?.email) return json(401, { error: "sign in first" });
  const email = userData.user.email.toLowerCase();
  const { data: allowed } = await asUser.rpc("is_allowed");
  const helper = !allowed && ["sku_list", "sku_save", "sku_undo"].includes(action) && !!(await asUser.rpc("is_sku_helper")).data;
  if (!allowed && !helper) return json(403, { error: "not on the allowed list" });

  const log = (kind: string, detail: Record<string, unknown>) =>
    admin.from("events").insert({ kind, shop: null, email, detail, agent: req.headers.get("user-agent")?.slice(0, 200) ?? null }).then(() => {}, () => {});

  try {
    if (action === "status") {
      const c = await conn();
      return json(200, { ok: true, status: c.status, connected_by: c.connected_by, connected_at: c.connected_at, last_ok_at: c.last_ok_at, last_error: c.last_error });
    }

    if (action === "start") {
      const client = await ensureClient();
      const state = "fs" + random(24), verifier = random(48);
      await admin.from("fourseller_flows").delete().lt("created_at", new Date(Date.now() - FLOW_MINUTES * 60_000).toISOString());
      const { error } = await admin.from("fourseller_flows").insert({ state, verifier, email });
      if (error) throw new Fail(500, "could not start the sign-in: " + error.message);
      const q = new URLSearchParams({ response_type: "code", client_id: client.id, redirect_uri: REDIRECT, state, code_challenge: await challengeOf(verifier), code_challenge_method: "S256", resource: MCP });
      await log("fourseller_start", {});
      return json(200, { ok: true, url: `${AUTHORIZE}?${q}` });
    }

    if (action === "finish") {
      const code = String(body.code ?? ""), state = String(body.state ?? "");
      if (!code || code.length > 2000 || !/^fs[A-Za-z0-9_-]{20,80}$/.test(state)) return json(422, { error: "this sign-in link is not complete, press Connect again" });
      // Used once: the row is taken out as it is read.
      const { data: flow, error: flowError } = await admin.from("fourseller_flows").delete().eq("state", state).select("verifier, email, created_at").maybeSingle();
      if (flowError) throw new Fail(500, "could not read the sign-in: " + flowError.message);
      if (!flow) return json(422, { error: "this sign-in was already used or is unknown, press Connect again" });
      if (String(flow.email).toLowerCase() !== email) return json(403, { error: "this sign-in was started by another Chuku user, press Connect again" });
      if (Date.now() - new Date(flow.created_at).getTime() > FLOW_MINUTES * 60_000) return json(422, { error: "this sign-in took too long, press Connect again" });
      const res = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, code_verifier: String(flow.verifier), resource: MCP });
      if (!(res.http >= 200 && res.http < 300) || !res.body?.access_token) {
        const why = oauthError(res.http, res.body);
        await log("fourseller_failed", { step: "code", why });
        if ((await conn()).status !== "connected") await resetClient();     // start clean next time, in case the app registration is the problem
        return json(502, { error: "4Seller did not accept the sign-in. " + why });
      }
      await saveTokens(res.body, false, { connected_by: email, connected_at: new Date().toISOString() });
      await setCopy(EMPTY_COPY); mem = null; failed = null;   // a new sign-in starts with a fresh bin list
      await log("fourseller_connected", { refresh: !!res.body.refresh_token, expires_in: res.body.expires_in ?? null });
      // Prove it by reading one row.
      let total: number | null = null, readError: string | null = null;
      try { const call = await openMcp(); total = totalOf(await call("list_inventory", { pageCurrent: 1, pageSize: 1 })); await setConn({ last_ok_at: new Date().toISOString() }); }
      catch (e) { readError = String((e as any)?.message ?? e); await setConn({ last_error: readError }).catch(() => {}); }
      return json(200, { ok: true, connected: true, rows: total, read_error: readError });
    }

    if (action === "sample") {
      const skus = (Array.isArray(body.skus) ? body.skus : []).map((x) => String(x).trim().slice(0, 60)).filter(Boolean).slice(0, 30);
      let rows: ReturnType<typeof row>[] = [], total: number | null = null; const missing: string[] = [], notChecked: string[] = [];
      if (!skus.length && body.all === true) {
        rows = (await pullRecords()).map(row); total = rows.length;
        await setConn({ last_ok_at: new Date().toISOString(), last_error: null });
        return json(200, { ok: true, total, rows, missing, not_checked: notChecked, all: true });
      }
      const call = await openMcp();
      if (skus.length) {
        const stopAt = Date.now() + 100_000;        // answer before the platform gives up on the request
        for (const sku of skus) {
          if (Date.now() > stopAt) { notChecked.push(sku); continue; }
          const got = records(await call("list_inventory", { sku, pageCurrent: 1, pageSize: 100 })).map(row);
          if (got.length) rows.push(...got); else missing.push(sku);
        }
      } else {
        const d = await call("list_inventory", { pageCurrent: 1, pageSize: 100 });
        total = totalOf(d); rows = records(d).map(row);
      }
      await setConn({ last_ok_at: new Date().toISOString(), last_error: null });
      return json(200, { ok: true, total, rows, missing, not_checked: notChecked });
    }

    if (action === "matches") {
      const list = await readMatches();
      const { inventory, inventory_error } = await inventoryNow(await readBundles());
      // Products on recent slips whose SKU 4Seller does not have. Without 4Seller's list that cannot be told.
      const open = new Map<string, { name_key: string; product: string; slip_skus: string[]; units: number; last_date: string | null }>();
      if (!inventory_error) {
        const { data, error } = await admin.rpc("sku_match_candidates", { p_days: 45 });
        if (error) throw new Fail(500, "the match list is not set up (run chuku/sku-matches.sql): " + error.message);
        const known = new Set(inventory.map((r) => skuKey(r.sku)));
        for (const r of data ?? []) {
          const product = String(r.product ?? ""), key = nameKey(product), slip = String(r.sku ?? "");
          if (!key || /giveaway/i.test(product) || (slip && known.has(skuKey(slip))) || list.has(key)) continue;
          const e = open.get(key) ?? { name_key: key, product, slip_skus: [], units: 0, last_date: null }; open.set(key, e);
          if (slip && !e.slip_skus.includes(slip)) e.slip_skus.push(slip);
          e.units += Number(r.units) || 0; if (r.last_date && (!e.last_date || r.last_date > e.last_date)) e.last_date = r.last_date;
        }
      }
      return json(200, { ok: true, matches: [...list.values()], open: [...open.values()].sort((a, b) => b.units - a.units), inventory, inventory_error });
    }

    if (action === "bundles") {
      const list = await readBundles();
      return json(200, { ok: true, bundles: [...list.values()], ...(await inventoryNow(list)) });
    }

    if (action === "bundle_save") {
      const sku = String(body.sku ?? "").trim().slice(0, 60), key = skuKey(sku), product = String(body.product ?? "").trim().slice(0, 300);
      if (!key) return json(422, { error: "the bundle SKU is missing" });
      const given = Array.isArray(body.parts) ? body.parts as any[] : [], parts: Part[] = [];
      if (!given.length || given.length > 20) return json(422, { error: "a bundle needs 1 to 20 items" });
      for (const x of given) {
        const p = { sku: String(x?.sku ?? "").trim().slice(0, 60), qty: Number(x?.qty) };
        if (!skuKey(p.sku)) return json(422, { error: "an item has no SKU" });
        if (!Number.isInteger(p.qty) || p.qty < 1 || p.qty > 99) return json(422, { error: `how many of ${p.sku} are in the bundle? Use a whole number from 1 to 99` });
        if (skuKey(p.sku) === key) return json(422, { error: "a bundle cannot be an item of itself" });
        if (parts.some((o) => skuKey(o.sku) === skuKey(p.sku))) return json(422, { error: p.sku + " is in the list twice; use the number beside it instead" });
        parts.push(p);
      }
      const b = await bins(), current = (await readBundles()).get(key), was = body.was == null ? null : String(body.was);
      if (current && !was) return json(409, { error: current.sku + " is already on the list. Use Edit to change it. Nothing was saved." });
      const changed = () => json(409, { error: "someone changed or removed this bundle meanwhile. Nothing was saved. Press Refresh, then Edit again." });
      if (was && (!current || current.saved_at !== was)) return changed();
      if (!current && !(await notInFourSeller([sku], b.map)).length) return json(422, { error: sku + " is a normal product in 4Seller, not a bundle. Nothing was saved." });
      const bad = await notInFourSeller(parts.map((p) => p.sku), b.map);
      if (bad.length) return json(422, { error: "not a SKU in 4Seller: " + bad.join(", ") + ". Nothing was saved." });
      // The write itself checks again: asking 4Seller above takes a moment, and someone else may have saved meanwhile.
      const values = { sku_key: key, sku, product, parts, saved_by: email, saved_at: new Date().toISOString() }, table = admin.from("sku_bundles");
      const { data: wrote, error } = was ? await table.update(values).eq("sku_key", key).eq("saved_at", was).select("sku_key") : await table.insert(values).select("sku_key");
      if (error?.code === "23505" || (!error && !wrote?.length)) return changed();
      if (error) throw new Fail(500, "could not save the bundle: " + error.message);
      bundleMem = null;
      await log("sku_bundle_save", { sku, product, parts, before: current?.parts ?? null });
      return json(200, { ok: true, sku });
    }

    if (action === "bundle_remove") {
      const { data, error } = await admin.from("sku_bundles").delete().eq("sku_key", skuKey(body.sku)).select("sku, product, parts");
      if (error) throw new Fail(500, "could not remove the bundle: " + error.message);
      bundleMem = null;
      await log("sku_bundle_remove", { items: data ?? [] });      // the whole row, so it can be put back
      return json(200, { ok: true, removed: (data ?? []).length });
    }

    if (action === "match_save") {
      const saved = await saveMatches(Array.isArray(body.items) ? body.items.slice(0, 300) : [], email);
      await log("sku_match_save", { count: saved.length, items: saved.slice(0, 50) });
      return json(200, { ok: true, saved: saved.length });
    }

    if (action === "match_undo") {
      const keys = (Array.isArray(body.keys) ? body.keys : []).map((x) => String(x)).filter(Boolean).slice(0, 50);
      if (!keys.length) return json(422, { error: "nothing to undo" });
      const { data, error } = await admin.from("sku_matches").update({ status: "suggested", note: "check: undone", decided_by: null, decided_at: null }).in("name_key", keys).neq("status", "suggested").select("product, sku");
      if (error) throw new Fail(500, "could not undo the match: " + error.message);
      matchMem = null;
      await log("sku_match_undo", { items: data ?? [] });
      return json(200, { ok: true, undone: (data ?? []).length });
    }

    if (action === "sku_list") {
      const list = await readMatches(), has = await skuCheck(true), mine = (m?: Match) => !!m && m.decided_by === email && (m.decided_at ?? "") > since;
      const since = new Date(Date.now() - 7 * 86400_000).toISOString(), items = await missingForPage(list, has), { inventory, inventory_error } = await inventoryNow(await readBundles());
      const photo = await bins().then((b) => b.photo, () => new Map<string, string>());
      const shown = (sku: string | null) => sku ? codeOf(sku) || "?" : "";        // "?" = something that does not look like a SKU
      // Answered already, but the newest slips still print it wrong: Whatnot has to be put right.
      const todo = (await missingSkus(list, has, true)).filter((e) => e.sku && !mine(list.get(e.name_key))).map((e) => ({ title: e.title, sku: e.sku, slip_sku: shown(e.slip_sku), units: e.units, last_date: e.last_date }));
      return json(200, { ok: true, owner: !!allowed, items: items.map((e) => ({ ...e, slip_sku: shown(e.slip_sku) })), todo, checked: !!has, inventory_error,
        inventory: inventory.map((x) => ({ ...x, image: photo.get(skuKey(x.sku)) ?? null })),
        done: [...list.values()].filter((m) => m.status !== "suggested" && !gone(m, has) && forPage(m, has) && mine(m)).map((m) => ({ product: m.product, sku: m.sku, decided_at: m.decided_at })).sort((a, b) => String(b.decided_at).localeCompare(String(a.decided_at))) });
    }

    if (action === "sku_save") {
      const product = String(body.product ?? "").trim().slice(0, NAME_MAX), key = nameKey(product), list = await readMatches(), has = await skuCheck(false);
      if (body.sku !== null && !skuKey(body.sku)) return json(422, { error: "choose a SKU first" });
      if ((list.get(key)?.status ?? "suggested") !== "suggested" && !gone(list.get(key), has)) { if (skuKey(list.get(key)!.sku) !== skuKey(body.sku)) return json(409, { error: "someone already answered this one. Press Refresh." }); return json(200, { ok: true, saved: { product, sku: list.get(key)!.sku } }); }
      if (!(await missingForPage(list, has)).some((e) => e.name_key === key)) return json(409, { error: "this product is not on the list any more. Press Refresh." });
      const [saved] = await saveMatches([{ product, sku: body.sku }], email);
      await log("sku_fill", saved);
      return json(200, { ok: true, saved });
    }

    if (action === "sku_undo") {
      const { data, error } = await admin.from("sku_matches").update({ status: "suggested", note: "check: undone", decided_by: null, decided_at: null }).eq("name_key", nameKey(body.product)).eq("decided_by", email).neq("status", "suggested").select("product, sku");
      if (error) throw new Fail(500, "could not undo: " + error.message);
      if (!data?.length) return json(409, { error: "nothing to undo: it was already undone, or someone else answered it" });
      matchMem = null;
      await log("sku_fill_undo", { items: data });
      return json(200, { ok: true });
    }

    if (action === "alert_status") {
      const [{ data: st, error }, { data: helpers, error: helpersError }] = await Promise.all([
        admin.from("sku_alert_state").select("hook_hint, connected_by, connected_at, next_try_at, last_run_at, last_sent_at, last_count, last_error").eq("id", 1).maybeSingle(),
        admin.from("sku_helpers").select("email, added_by, added_at").order("email")]);
      if (error || helpersError || !st) throw new Fail(500, "the missing-SKU list is not set up (run chuku/sku-alerts.sql)");
      const { fresh, again } = await nextAlert();
      return json(200, { ok: true, ...st, helpers, next: [...fresh, ...again].map((e) => e.title) });
    }

    if (action === "alert_connect") {
      const url = String(body.url ?? "").trim();
      if (!HOOK.test(url)) return json(422, { error: "that is not a Lark group bot link. It starts with https://open.larksuite.com/open-apis/bot/v2/hook/" });
      const bad = await post(url, hello());
      if (bad) return json(502, { error: bad.why + ". The link was not saved." });
      const { error } = await admin.rpc("sku_alert_hook_set", { p_url: url, p_email: email });
      if (error) throw new Fail(500, "could not save the link: " + error.message);
      await log("sku_alert_connect", { hint: url.slice(-4) });
      return json(200, { ok: true });
    }

    if (action === "alert_test") {
      const bad = await postLines(await hookUrl(), "Example: this is how a missing SKU message looks", EXAMPLE.map(lineOf), ["Only a test with made-up products. Nothing to do."], "Open the list");
      return bad ? json(502, { error: bad.why }) : json(200, { ok: true });
    }

    if (action === "alert_disconnect") {
      const { error } = await admin.rpc("sku_alert_hook_set", { p_url: null, p_email: null });
      if (error) throw new Fail(500, "could not forget the link: " + error.message);
      await log("sku_alert_disconnect", {});
      return json(200, { ok: true });
    }

    if (action === "helper_add" || action === "helper_remove") {
      const who = String(body.email ?? "").trim().toLowerCase();
      if (who.length > 200 || !/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(who)) return json(422, { error: "that is not an email address" });
      const { error } = action === "helper_add" ? await admin.from("sku_helpers").upsert({ email: who, added_by: email }, { onConflict: "email", ignoreDuplicates: true }) : await admin.from("sku_helpers").delete().eq("email", who);
      if (error) throw new Fail(500, "could not save the list of people: " + error.message);
      await log("sku_" + action, { who });
      return json(200, { ok: true });
    }

    if (action === "disconnect") {
      await setConn({ status: "not_connected", access_expires_at: null, refreshing_until: null, last_error: null });
      await dropSecret("access_token"); await dropSecret("refresh_token");
      await setCopy(EMPTY_COPY); mem = null; failed = null;   // the label sorter stops showing bins
      await log("fourseller_disconnected", {});
      return json(200, { ok: true });
    }

    return json(400, { error: "unknown action" });
  } catch (e) {
    if (e instanceof Fail) return json(e.status, { error: e.message, code: e.code });
    return json(500, { error: String((e as any)?.message ?? e) });
  }
});
