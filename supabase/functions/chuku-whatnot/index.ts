// chuku-whatnot: looks at a shop's own listings on Whatnot, with that shop's key from the Vault. Works for every shop on
// the Keys page. This version only reads (GET), and only products, the items of an order, and shows: no buyers.
// Body: { action: "look", shop, paths: ["/products?limit=50", ...] }   up to 40 reads, answered in the same order.
//       { action: "catalog", shop? }   bring our copy of the listings (wn_products) up to date, for one shop or all.
// Called with x-sync-key (value in chuku_settings) or by a signed-in allowed user. Never returns the token.
import { createClient } from "npm:@supabase/supabase-js@2";

const WN = "https://api.whatnot.com/seller-api/rest/v2";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-sync-key",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function wn(token: string, path: string): Promise<{ status: number; body: any }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch(WN + path, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, signal: AbortSignal.timeout(20000) });
    if (r.status === 429) { await sleep(Math.min(Number(r.headers.get("Retry-After") || 1), 10) * 1000); continue; }
    let body: any = null; try { body = await r.json(); } catch { body = null; }
    return { status: r.status, body };
  }
  return { status: 429, body: null };
}
// Nothing else can be asked for. The query part is only letters, digits and the signs a cursor has.
const READS = /^\/(?:products(?:\/\d{1,19}(?:\/variants)?)?|merchandising\/products\/\d{1,19}(?:\/shows)?|orders\/[A-Za-z0-9_-]{1,40}\/items|shows|reports)(?:\?[A-Za-z0-9=&_.%~-]{0,2100})?$/;

const admin = createClient(SUPABASE_URL, SERVICE_KEY);
async function tokenOf(shop: string): Promise<string | null> {
  const { data: key } = await admin.from("shop_keys").select("id").eq("shop", shop).is("removed_at", null).maybeSingle();
  if (!key) return null;
  return (await admin.rpc("read_shop_token", { p_key_id: key.id })).data ?? null;
}
const slimVariants = (list: any[]) => list.map((v) => ({ id: String(v.id), sku: v.sku ?? null, qty: v.inventory?.available_quantity ?? null, options: (v.selected_options ?? []).map((o: any) => String(o?.value ?? o?.name ?? "")).filter(Boolean).join(" / ") }));

// One walk of a shop's listings: titles first (50 a page), then the SKUs of listings that are new or were changed.
// Stays under half of Whatnot's 10 questions a second, because the order sync uses the same key.
const WALK_MS = 55_000, TOTAL_MS = 110_000;
async function catalog(shop: string): Promise<Record<string, unknown>> {
  const token = await tokenOf(shop); if (!token) return { shop, skipped: "no key" };
  const t0 = Date.now(), now = new Date(t0).toISOString();
  await admin.from("wn_catalog_state").upsert({ shop }, { onConflict: "shop", ignoreDuplicates: true });
  const { data: mine, error: claimError } = await admin.from("wn_catalog_state").update({ running_until: new Date(t0 + 5 * 60_000).toISOString(), started_at: now }).eq("shop", shop).or(`running_until.is.null,running_until.lt.${now}`).select("shop");
  if (claimError) return { shop, error: "the listings table is not set up (run chuku/whatnot.sql): " + claimError.message };
  if (!mine?.length) return { shop, skipped: "a walk is still going" };
  const out: Record<string, unknown> = { shop, pages: 0, listings: 0, whole: false, skus_read: 0, skus_left: null, error: null };
  try {
    let cursor = "", pages = 0, listings = 0;
    while (Date.now() - t0 < WALK_MS) {
      const r = await wn(token, `/products?limit=50${cursor ? "&cursor=" + encodeURIComponent(cursor) : ""}`);
      if (r.status !== 200) throw new Error(`Whatnot answered ${r.status} on page ${pages + 1}`);
      const data: any[] = r.body?.data ?? []; pages++; listings += data.length;
      const { data: old } = await admin.from("wn_products").select("product_id, updated_at").eq("shop", shop).in("product_id", data.map((p) => String(p.id)));
      const had = new Map((old ?? []).map((o: any) => [o.product_id, o.updated_at ? Date.parse(o.updated_at) : 0]));
      const row = (p: any) => ({ shop, product_id: String(p.id), title: String(p.title ?? "").slice(0, 850), url: p.url ?? null, created_at: p.created_at ?? null, updated_at: p.updated_at ?? null, seen_at: now });
      const changed = (p: any) => had.get(String(p.id)) !== (p.updated_at ? Date.parse(p.updated_at) : 0);
      // Changed since the last walk: its SKUs are read again.
      for (const batch of [data.filter(changed).map((p) => ({ ...row(p), variants: null, variants_at: null })), data.filter((p) => !changed(p)).map(row)]) {
        if (!batch.length) continue;
        const { error } = await admin.from("wn_products").upsert(batch, { onConflict: "shop,product_id" }); if (error) throw new Error("db: " + error.message);
      }
      cursor = r.body?.next_cursor ?? ""; out.pages = pages; out.listings = listings;
      if (!cursor || !data.length) { out.whole = true; break; }
      await sleep(150);
    }
    // Gone from Whatnot: only a walk that reached the end can tell.
    if (out.whole) await admin.from("wn_products").delete().eq("shop", shop).lt("seen_at", now);
    const { data: todo, count } = await admin.from("wn_products").select("product_id", { count: "exact" }).eq("shop", shop).is("variants", null).order("created_at", { ascending: false }).limit(400);
    let read = 0;
    for (let i = 0; i < (todo ?? []).length && Date.now() - t0 < TOTAL_MS; i += 4) {
      const t1 = Date.now();
      await Promise.all(todo!.slice(i, i + 4).map(async ({ product_id }: any) => {
        const r = await wn(token, `/products/${product_id}/variants?limit=50`);
        if (r.status !== 200 && r.status !== 404) return;
        const { error } = await admin.from("wn_products").update({ variants: slimVariants(r.body?.data ?? []), variants_at: new Date().toISOString() }).eq("shop", shop).eq("product_id", product_id);
        if (!error) read++;
      }));
      await sleep(Math.max(0, 900 - (Date.now() - t1)));
    }
    out.skus_read = read; out.skus_left = (count ?? 0) - read;
  } catch (e) { out.error = String((e as any)?.message ?? e).slice(0, 300); }
  await admin.from("wn_catalog_state").update({ running_until: null, finished_at: new Date().toISOString(), result: { ...out, seconds: Math.round((Date.now() - t0) / 1000) } }).eq("shop", shop);
  return out;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json(405, { error: "POST only" });
  const { data: sk } = await admin.from("chuku_settings").select("value").eq("key", "sync_key").maybeSingle();
  if (!(sk?.value && req.headers.get("x-sync-key") === sk.value)) {
    const asUser = createClient(SUPABASE_URL, ANON_KEY, { global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } } });
    const { data: u, error: uerr } = await asUser.auth.getUser();
    if (uerr || !u?.user?.email) return json(401, { error: "sign in first" });
    if (!(await asUser.rpc("is_allowed")).data) return json(403, { error: "not on the allowed list" });
  }
  let body: any; try { body = await req.json(); } catch { return json(400, { error: "bad json" }); }
  if (body?.action === "catalog") {
    let shops = body.shop ? [String(body.shop).toLowerCase()] : [];
    if (!shops.length) shops = ((await admin.from("shop_keys").select("shop").is("removed_at", null).eq("status", "ok")).data ?? []).map((r: any) => r.shop);
    return json(200, { ok: true, results: await Promise.all(shops.map(catalog)) });      // every shop has its own limit at Whatnot
  }
  if (body?.action !== "look") return json(400, { error: "unknown action" });
  const paths = (Array.isArray(body.paths) ? body.paths : []).slice(0, 40).map(String);
  if (!paths.length || paths.some((p: string) => !READS.test(p))) return json(422, { error: "that is not something this can look at" });
  const shop = String(body.shop ?? "").toLowerCase();
  const token = await tokenOf(shop);
  if (!token) return json(404, { error: `no key stored for @${shop}` });
  const answers: unknown[] = [];
  try {
    for (let i = 0; i < paths.length; i += 5) { answers.push(...await Promise.all(paths.slice(i, i + 5).map((p: string) => wn(token, p)))); if (i + 5 < paths.length) await sleep(600); }
  } catch (e) { return json(502, { error: "Whatnot did not answer: " + String((e as any)?.name ?? "error"), answers }); }
  return json(200, { ok: true, answers });
});
