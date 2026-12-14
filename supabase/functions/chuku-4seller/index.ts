// chuku-4seller: connects Chuku to 4Seller once, then pulls inventory (SKU, warehouse, bin location, stock) from it.
// 4Seller's official interface is its MCP server (https://www.4seller.com/api/mcp) behind an OAuth sign-in.
// READ ONLY: the only 4Seller tools this code can ever call are the ones in READ_TOOLS. The same sign-in could
// also change stock (adjust_inventory) and make listing drafts; this file never names those tools.
// The sign-in (client secret, refresh token, access token) is kept in Supabase Vault and is never returned or logged.
// Called from /tool/chuku/keys with the signed-in user's JWT, allowed users only.
// Body: { action: "status" }                    is Chuku connected
//       { action: "start" }                     begin a sign-in; answers the 4Seller address to send the browser to
//       { action: "finish", code, state }       4Seller sent the browser back with a one-time code; trade it for the sign-in
//       { action: "sample", skus?: [codes] }    first rows of the inventory, or the rows of the given SKU codes
//       { action: "disconnect" }                forget the sign-in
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

// One inventory row, only the fields Chuku uses.
const row = (r: any) => ({
  sku: r?.sku ?? null, product: r?.productName ?? null, warehouse: r?.warehouseName ?? null, location: r?.locationName ?? null,
  on_hand: r?.onHandQty ?? null, available: r?.availableQty ?? null, safety_stock: r?.safetyStockQty ?? null,
});
const records = (d: any): any[] => Array.isArray(d?.records) ? d.records : Array.isArray(d?.result?.records) ? d.result.records : Array.isArray(d?.data?.records) ? d.data.records : [];
const totalOf = (d: any): number | null => { const t = d?.total ?? d?.result?.total ?? d?.data?.total; return Number.isFinite(Number(t)) ? Number(t) : null; };

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json(405, { error: "POST only" });

  // Who is calling? Must be a signed-in user on the allowed list.
  const auth = req.headers.get("Authorization") ?? "";
  const asUser = createClient(SUPABASE_URL, ANON_KEY, { global: { headers: { Authorization: auth } } });
  const { data: userData, error: userErr } = await asUser.auth.getUser();
  if (userErr || !userData?.user?.email) return json(401, { error: "sign in first" });
  const email = userData.user.email.toLowerCase();
  const { data: allowed } = await asUser.rpc("is_allowed");
  if (!allowed) return json(403, { error: "not on the allowed list" });

  const log = (kind: string, detail: Record<string, unknown>) =>
    admin.from("events").insert({ kind, shop: null, email, detail, agent: req.headers.get("user-agent")?.slice(0, 200) ?? null }).then(() => {}, () => {});

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return json(400, { error: "bad json" }); }
  const action = String(body.action ?? "");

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
      await log("fourseller_connected", { refresh: !!res.body.refresh_token, expires_in: res.body.expires_in ?? null });
      // Prove it by reading one row.
      let total: number | null = null, readError: string | null = null;
      try { const call = await openMcp(); total = totalOf(await call("list_inventory", { pageCurrent: 1, pageSize: 1 })); await setConn({ last_ok_at: new Date().toISOString() }); }
      catch (e) { readError = String((e as any)?.message ?? e); await setConn({ last_error: readError }).catch(() => {}); }
      return json(200, { ok: true, connected: true, rows: total, read_error: readError });
    }

    if (action === "sample") {
      const skus = (Array.isArray(body.skus) ? body.skus : []).map((x) => String(x).trim().slice(0, 60)).filter(Boolean).slice(0, 30);
      const call = await openMcp();
      let rows: ReturnType<typeof row>[] = [], total: number | null = null; const missing: string[] = [], notChecked: string[] = [];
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

    if (action === "disconnect") {
      await setConn({ status: "not_connected", access_expires_at: null, refreshing_until: null, last_error: null });
      await dropSecret("access_token"); await dropSecret("refresh_token");
      await log("fourseller_disconnected", {});
      return json(200, { ok: true });
    }

    return json(400, { error: "unknown action" });
  } catch (e) {
    if (e instanceof Fail) return json(e.status, { error: e.message, code: e.code });
    return json(500, { error: String((e as any)?.message ?? e) });
  }
});
