// chuku-whatnot: a shop's own listings on Whatnot, with that shop's key from the Vault. Works for every shop on the Keys
// page. It reads listings, and changes one thing only: the SKU of a listing, when an owner presses the button.
// Body: { action: "catalog", shop? }       bring our copy of the listings (wn_products) up to date, for one shop or all
//       { action: "areas", shop }          what this shop's key can see right now (saved in shop_keys.probe.view)
//       { action: "sku_plan" }             listings whose SKU should change, by the approved product matches
//       { action: "sku_put", shop, product_id, sku, expected, sure? }   put the approved SKU on one listing
//       { action: "sku_back", id }         undo one change from wn_sku_changes
// catalog and areas: x-sync-key (value in chuku_settings) or a signed-in allowed user. The sku_ actions: only a signed-in
// allowed user. Never returns the token, never touches price, stock, photos or orders.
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
const admin = createClient(SUPABASE_URL, SERVICE_KEY);
class Fail extends Error { constructor(public status: number, message: string, public code = "error") { super(message); } }

type Answer = { status: number; body: any };
// One question to Whatnot. "Too many questions" (429) is waited out: as long as Whatnot says, and longer every time.
// Never throws. Status 0: no answer, or one that could not be read, so nobody knows what Whatnot did.
async function wn(token: string, path: string, patch?: unknown): Promise<Answer> {
  for (let attempt = 0, wait = 1; ; attempt++) {
    try {
      const r = await fetch(WN + path, {
        method: patch ? "PATCH" : "GET", signal: AbortSignal.timeout(20000),
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json", ...(patch ? { "Content-Type": "application/json" } : {}) },
        ...(patch ? { body: JSON.stringify(patch) } : {}),
      });
      if (r.status === 429 && attempt < 4) { await r.body?.cancel(); wait = Math.min(Math.max(wait * 2, Number(r.headers.get("Retry-After")) || 1), 16); await sleep(wait * 1000 + Math.random() * 500); continue; }
      let body: any = null; try { body = await r.json(); } catch { body = null; }
      return { status: r.ok && (body === null || typeof body !== "object") ? 0 : r.status, body };
    } catch { return { status: 0, body: null }; }
  }
}
// A list that really came as a list. Anything else must not be taken for "there is nothing".
const listOf = (r: Answer): any[] | null => r.status === 200 && Array.isArray(r.body?.data) ? r.body.data : null;
async function keyOf(shop: string): Promise<{ id: number; token: string; probe: any } | null> {
  const { data: key } = await admin.from("shop_keys").select("id, probe").eq("shop", shop).is("removed_at", null).maybeSingle();
  if (!key) return null;
  const { data: token } = await admin.rpc("read_shop_token", { p_key_id: key.id });
  return token ? { id: key.id, token, probe: key.probe } : null;
}
// What to tell a person about an answer that is not the one hoped for.
function why({ status, body }: Answer, writing = false): string {
  const detail = body?.detail ? String(body.detail).slice(0, 200) : "", scopes = Array.isArray(body?.required_scopes) ? body.required_scopes.map(String).join(", ").slice(0, 100) : "";
  if (status === 0 || status === 200) return "Whatnot did not give an answer that could be read. Try again in a minute.";
  if (status === 401) return "Whatnot does not accept this shop's key any more. Replace it on the Keys page.";
  if (status === 403) return scopes || !detail ? `The key is not allowed to do this. It needs the permission ${scopes || (writing ? "write:inventory" : "read:inventory")}.` : "Whatnot does not allow this: " + detail;
  if (status === 404) return "this listing is not on Whatnot any more";
  if (status === 429) return "Whatnot is busy. Try again in a minute.";
  return `Whatnot answered ${status}${detail ? ": " + detail : ""}`;
}

// ---------- our copy of the listings ----------
type Variant = { id: string; sku: string | null; qty: number | null; options: string };
const slim = (list: any[]): Variant[] => list.map((v) => ({ id: String(v.id), sku: v.sku ?? null, qty: v.inventory?.available_quantity ?? null, options: (v.selected_options ?? []).map((o: any) => String(o?.value ?? o?.name ?? "")).filter(Boolean).join(" / ") }));

// One walk of a shop's listings: titles first (50 a page), then the SKUs of listings that are new, were changed, or were
// last read a day ago. A listing that cannot be read goes to the back of the queue, so it never blocks the others. Slow on purpose: the order sync uses the same key, and Whatnot allows 10 questions a second.
// A shop with more listings than fit in one run: the next run reads the first page, then goes on where this one stopped.
const WALK_MS = 55_000, TOTAL_MS = 95_000, DAY_MS = 86400_000;
async function catalog(shop: string): Promise<Record<string, unknown>> {
  const key = await keyOf(shop); if (!key) return { shop, skipped: "no key" };
  const t0 = Date.now(), now = new Date(t0).toISOString(), token = key.token;
  await admin.from("wn_catalog_state").upsert({ shop }, { onConflict: "shop", ignoreDuplicates: true });
  const { data: mine, error: claimError } = await admin.from("wn_catalog_state").update({ running_until: new Date(t0 + 5 * 60_000).toISOString(), started_at: now }).eq("shop", shop).or(`running_until.is.null,running_until.lt.${now}`).select("shop, next_cursor, walk_from");
  if (claimError) return { shop, error: "the listings table is not set up (run chuku/whatnot.sql): " + claimError.message };
  if (!mine?.length) return { shop, skipped: "a walk is still going" };
  const out: Record<string, unknown> = { shop, pages: 0, listings: 0, whole: false, skus_read: 0, skus_left: null, error: null };
  try {
    let cursor = "", pages = 0, listings = 0, resume: string = mine[0].next_cursor ?? "";
    let walkFrom: string = resume && mine[0].walk_from ? mine[0].walk_from : now;
    while (Date.now() - t0 < WALK_MS) {
      const r = await wn(token, `/products?limit=50${cursor ? "&cursor=" + encodeURIComponent(cursor) : ""}`);
      const data = listOf(r);
      if (!data) {                               // not a page: nothing is known about what comes after it
        out.error = `${why(r)} (page ${pages + 1})`;
        if (r.status >= 400 && r.status < 500 && r.status !== 429) cursor = "";      // the saved place is no good any more: start over next time
        break;
      }
      pages++; listings += data.length;
      const { data: old, error: oldError } = await admin.from("wn_products").select("product_id, updated_at").eq("shop", shop).in("product_id", data.map((p) => String(p.id)));
      if (oldError) throw new Error("db: " + oldError.message);
      const had = new Map((old ?? []).map((o: any) => [o.product_id, o.updated_at ? Date.parse(o.updated_at) : 0]));
      const row = (p: any) => ({ shop, product_id: String(p.id), title: String(p.title ?? "").slice(0, 850), url: /^https:\/\/www\.whatnot\.com\//.test(p.url ?? "") ? p.url : null, created_at: p.created_at ?? null, updated_at: p.updated_at ?? null, seen_at: now });
      const changed = (p: any) => had.get(String(p.id)) !== (p.updated_at ? Date.parse(p.updated_at) : 0);
      for (const batch of [data.filter(changed).map((p) => ({ ...row(p), variants_at: null, tried_at: null })), data.filter((p) => !changed(p)).map(row)]) {
        if (!batch.length) continue;
        const { error } = await admin.from("wn_products").upsert(batch, { onConflict: "shop,product_id" }); if (error) throw new Error("db: " + error.message);
      }
      cursor = r.body?.next_cursor ?? ""; out.pages = pages; out.listings = listings;
      if (!cursor) { out.whole = true; if (resume) { resume = ""; walkFrom = now; } break; }      // everything fits on the first page: the old place means nothing
      if (resume) { cursor = resume; resume = ""; }
      await sleep(700);
    }
    // Gone from Whatnot: only a walk that reached the end can tell.
    if (out.whole) await admin.from("wn_products").delete().eq("shop", shop).lt("seen_at", walkFrom);
    const place = resume || cursor;
    await admin.from("wn_catalog_state").update({ next_cursor: place || null, walk_from: place ? walkFrom : null, ...(out.whole ? { whole_at: walkFrom } : {}) }).eq("shop", shop);
    const stale = new Date(t0 - DAY_MS).toISOString();
    const { data: todo, count, error: todoError } = await admin.from("wn_products").select("product_id", { count: "exact" }).eq("shop", shop).or(`variants_at.is.null,variants_at.lt.${stale}`).order("tried_at", { ascending: true, nullsFirst: true }).order("created_at", { ascending: false }).limit(400);
    if (todoError) throw new Error("db: " + todoError.message);
    let read = 0, failed = 0, stop = "";
    for (let i = 0; i < todo!.length && Date.now() - t0 < TOTAL_MS && !stop; i += 3) {
      const t1 = Date.now();
      await Promise.all(todo!.slice(i, i + 3).map(async ({ product_id }: any) => {
        const r = await wn(token, `/products/${product_id}/variants?limit=50`), list = listOf(r), at = new Date().toISOString();
        const mine = (q: any) => q.eq("shop", shop).eq("product_id", product_id);
        if (list) { const { error } = await mine(admin.from("wn_products").update({ variants: slim(list), variants_at: at, tried_at: at })); if (!error) read++; return; }
        if (r.status === 404) { await mine(admin.from("wn_products").delete()); return; }
        await mine(admin.from("wn_products").update({ tried_at: at }));
        if (r.status === 401 || r.status === 403 || ++failed >= 8) stop = why(r);
      }));
      await sleep(Math.max(0, 1000 - (Date.now() - t1)));
    }
    if (stop) out.error ??= stop + " (reading the SKUs)";
    out.skus_read = read; out.skus_left = (count ?? 0) - read;
  } catch (e) { out.error = String((e as any)?.message ?? e).slice(0, 300); }
  await admin.from("wn_catalog_state").update({ running_until: null, finished_at: new Date().toISOString(), result: { ...out, seconds: Math.round((Date.now() - t0) / 1000) } }).eq("shop", shop);
  return out;
}

// ---------- which SKU a listing should have ----------
const skuKey = (v: unknown) => String(v ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
// The same SKU, also when Whatnot stores it in small letters. A SKU without any A-Z or 0-9 is still a SKU.
const sameSku = (a: unknown, b: unknown) => String(a ?? "").trim() === String(b ?? "").trim() || (!!skuKey(a) && skuKey(a) === skuKey(b));
// The same as nameKey in chuku-4seller: the approved matches are stored under it.
const NAME_MAX = 200;
function nameKey(v: unknown): string {
  let s = String(v ?? "").slice(0, NAME_MAX).normalize("NFKC").replace(/\s+/g, " ").trim();
  s = s.replace(/^[XYZ]\s?(?:\d{1,2}\s?[-–—]|[-–—](?!\s?(?:wing|large|small|long|ray|men|shaped?|axis)\b))\s?/i, "");
  const m = s.match(/^(.{6,}?)\s?\*\s?[KNCZ](?![A-Za-z])/i); if (m) s = m[1];
  return s.toLowerCase().replace(/(?<!\d)[.:\/-]|[.:\/-](?!\d)|[^\p{L}\p{N}.:\/+-]/gu, "");
}
// What nameKey leaves out: the text after the shelf mark (*K) and after 200 characters. Mostly a description, but it can
// also say that this is the 3 pack, or another color.
function tailOf(v: unknown): string {
  const all = String(v ?? "").normalize("NFKC").replace(/\s+/g, " ").trim(), m = all.match(/^.{6,}?\s?\*\s?[KNCZ](?![A-Za-z])/i);
  return (m ? all.slice(m[0].length) : all.slice(NAME_MAX)).trim();
}
const OTHER = /\b(?:\d{1,2}\s?-?\s?(?:packs?|pk|pcs?|pieces?|sets?)|packs?|bundles?|sets? of|x\s?\d{1,2}|\d{1,2}\s?x|small|medium|large|mini|jumbo|xs|xl|xxl|black|white|red|blue|green|yellow|pink|purple|orange|brown|gr[ae]y|gold|silver)\b/i;
const plainText = (v: string) => v.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
async function rowsOf(table: string, columns: string, shape: (q: any) => any): Promise<any[]> {
  const out: any[] = [];
  for (let from = 0; from < 50_000; from += 1000) {
    const { data, error } = await shape(admin.from(table).select(columns)).range(from, from + 999);
    if (error) throw new Fail(500, `could not read ${table}: ${error.message}`);
    out.push(...(data ?? [])); if ((data ?? []).length < 1000) break;
  }
  return out;
}
type Approved = { sku: string; product: string };
// The SKUs a person approved, and what 4Seller has (its list as last read by chuku-4seller, plus the bundles).
async function truth() {
  const [matches, bundles, { data: copy, error }] = await Promise.all([
    rowsOf("sku_matches", "name_key, product, sku, status", (q) => q.eq("status", "approved").order("name_key")), rowsOf("sku_bundles", "sku_key", (q) => q.order("sku_key")),
    admin.from("fourseller_bins").select("rows, pulled_at").eq("id", 1).maybeSingle()]);
  const list: any[] = Array.isArray(copy?.rows) ? copy!.rows : [];
  if (error || !list.length) throw new Fail(503, "the 4Seller list could not be read, so no SKU can be checked now");
  if (!(Date.now() - Date.parse(copy!.pulled_at) < DAY_MS)) throw new Fail(503, "the 4Seller list is more than a day old. Press Refresh on this page first.");
  const known = new Set([...list.map((r) => skuKey(r?.sku)), ...bundles.map((b) => String(b.sku_key))].filter(Boolean));
  const has = (sku: unknown) => known.has(skuKey(sku));
  return { has, approved: new Map<string, Approved>(matches.filter((m) => m.sku && has(m.sku)).map((m) => [String(m.name_key), { sku: String(m.sku), product: String(m.product ?? "") }])) };
}
// add: no SKU there. replace: one 4Seller does not show, which can also be a bundle nobody told Chuku about. differs:
// another one 4Seller does have, maybe right. options: several colors or sizes, each needs its own SKU, so not by this button.
type Kind = "same" | "add" | "replace" | "differs" | "options";
const kindOf = (variants: Variant[], sku: string, has: (s: unknown) => boolean): Kind =>
  variants.length !== 1 ? (variants.length && variants.every((v) => skuKey(v.sku)) ? "same" : "options")
    : skuKey(variants[0].sku) === skuKey(sku) ? "same" : !String(variants[0].sku ?? "").trim() ? "add" : has(variants[0].sku) ? "differs" : "replace";
// What the title says beyond the approved name (or leaves out), and whether a person must look twice before the change.
function careOf(title: string, kind: Kind, a: Approved): { extra: string; other: boolean; care: boolean } {
  const tail = tailOf(title), picked = tailOf(a.product), other = plainText(tail) !== plainText(picked);
  return { extra: other ? tail.slice(0, 200) : "", other, care: kind === "replace" || kind === "differs" || (other && (OTHER.test(tail) || OTHER.test(picked))) };
}

async function plan() {
  const { has, approved } = await truth();
  const shops = (await rowsOf("shop_keys", "shop", (q) => q.is("removed_at", null).order("shop"))).map((k) => k.shop as string);
  const rows = shops.length ? await rowsOf("wn_products", "shop, product_id, title, url, updated_at, variants, variants_at", (q) => q.in("shop", shops).order("shop").order("product_id")) : [];
  const list: unknown[] = [], seen = new Set<string>(), unread: Record<string, number> = {}, live = new Map<string, any>(), listed = new Set<string>(); let soldOut = 0;
  for (const p of rows) {
    listed.add(p.shop + "/" + p.product_id);
    if (!Array.isArray(p.variants)) { unread[p.shop] = (unread[p.shop] ?? 0) + 1; continue; }
    live.set(p.shop + "/" + p.product_id, p);
    const name = nameKey(p.title), a = approved.get(name); if (!a) continue;
    seen.add(name);
    const variants: Variant[] = p.variants, kind = kindOf(variants, a.sku, has); if (kind === "same") continue;
    if (variants.length && variants.every((v) => v.qty === 0)) { soldOut++; continue; }       // cannot be sold again as it is
    list.push({ shop: p.shop, product_id: p.product_id, title: p.title, url: p.url, kind, sku: a.sku, product: a.product, ...careOf(p.title, kind, a), current: variants.length === 1 ? variants[0].sku ?? "" : "", qty: variants.reduce((n, v) => n + (v.qty ?? 0), 0) });
  }
  const states = shops.length ? await rowsOf("wn_catalog_state", "shop, finished_at, whole_at, result", (q) => q.in("shop", shops).order("shop")) : [];
  // The newest change of each listing. From the last 7 days, or older when its SKU is not the approved one any more.
  const changes = await rowsOf("wn_sku_changes", "id, shop, product_id, variant_id, title, old_sku, new_sku, status, changed_at, back_at", (q) => q.in("status", ["done", "sent", "unsure"]).gte("changed_at", new Date(Date.now() - 90 * DAY_MS).toISOString()).order("changed_at", { ascending: false }).order("id", { ascending: false }));
  const done: any[] = [], had = new Set<string>();
  for (const c of changes) {
    const k = c.shop + "/" + c.product_id + "/" + c.variant_id; if (had.has(k)) continue; had.add(k);
    const whole = states.find((s) => s.shop === c.shop)?.whole_at;
    // A shop without a key, or a listing that is not on Whatnot any more: nothing to say or to put back.
    if (!shops.includes(c.shop) || (!listed.has(c.shop + "/" + c.product_id) && whole && Date.parse(whole) > Date.parse(c.changed_at))) continue;
    const p = live.get(c.shop + "/" + c.product_id), v = p?.variants.find((x: Variant) => x.id === c.variant_id), there = !!v && sameSku(v.sku, c.new_sku);
    // Whatnot was read after this change and shows something else: changed by hand since, or it never arrived.
    if (v && !there && p.variants_at && Date.parse(p.variants_at) > Date.parse(c.changed_at) + SETTLE_MS) continue;
    const stale = skuKey(approved.get(nameKey(c.title))?.sku) !== skuKey(c.new_sku);
    if (Date.parse(c.changed_at) < Date.now() - 7 * DAY_MS && !stale) continue;
    done.push({ id: c.id, shop: c.shop, title: c.title, old_sku: c.old_sku, new_sku: c.new_sku, changed_at: c.changed_at, stale,
      sure: there || (c.status === "done" && !stale),
      backing: !!c.back_at && !(p?.variants_at && Date.parse(p.variants_at) > Date.parse(c.back_at) + SETTLE_MS) });      // "put it back" was pressed, and nobody knows if it arrived
  }
  // The ones a person has to look at are never left out.
  const need = done.filter((d) => d.stale || !d.sure || d.backing), rest = done.filter((d) => !need.includes(d));
  return { list, seen: [...seen], sold_out: soldOut, done: [...need, ...rest.slice(0, 60)], done_left: Math.max(0, rest.length - 60), shops: shops.map((shop) => { const s = states.find((x) => x.shop === shop); return { shop, read_at: s?.finished_at ?? null, whole: !!s?.whole_at, error: s?.result?.error ?? null, unread: unread[shop] ?? 0 }; }) };
}

// ---------- changing a SKU ----------
const ID = /^[1-9]\d{0,18}$/;
const SETTLE_MS = 2 * 60_000;                    // after this, a change that still does not show on Whatnot did not arrive
async function listing(token: string, productId: string): Promise<{ title: string; variants: Variant[] }> {
  const [p, v] = await Promise.all([wn(token, `/products/${productId}`), wn(token, `/products/${productId}/variants?limit=50`)]), list = listOf(v);
  if (p.status !== 200 || typeof p.body?.title !== "string") throw new Fail(p.status === 404 ? 404 : 502, why(p));
  if (!list) throw new Fail(v.status === 404 ? 404 : 502, why(v));
  return { title: p.body.title, variants: slim(list) };
}
const remember = (shop: string, productId: string, variants: Variant[], title?: string) => { const at = new Date().toISOString(); return admin.from("wn_products").update({ variants, variants_at: at, tried_at: at, ...(title === undefined ? {} : { title: title.slice(0, 850) }) }).eq("shop", shop).eq("product_id", productId).then(() => {}, () => {}); };
// The record of a change is what makes it possible to put the old SKU back, so a failed save is tried once more.
async function record(id: number, patch: Record<string, unknown>): Promise<boolean> {
  for (let i = 0; i < 2; i++) { const { error } = await admin.from("wn_sku_changes").update(patch).eq("id", id); if (!error) return true; await sleep(500); }
  return false;
}
type Outcome = { end: "done" | "refused" | "unsure"; http: number; note: string | null; now: string | null };
// Sends the change, then looks at the listing again: only what Whatnot shows afterwards counts as done. "refused" is only
// for a clear no from Whatnot; anything else that does not show up is "unsure", because it may still arrive.
async function change(token: string, shop: string, productId: string, variantId: string, sku: string | null): Promise<Outcome> {
  const r = await wn(token, `/products/${productId}/variants`, { variants: [{ id: variantId, sku }] }), taken = r.status === 200 || r.status === 207;
  const bad = taken && Array.isArray(r.body?.errors) ? r.body.errors[0] : null, no = !!bad || (r.status >= 400 && r.status < 500 && r.status !== 408);
  let note = bad ? (bad.code === "variant_not_editable" ? "Whatnot does not allow changes to this listing now" : "Whatnot refused: " + String(bad.message ?? bad.code).slice(0, 200)) : taken ? null : why(r, true);
  for (let look = 0; look < (no ? 1 : 4); look++) {
    if (look) await sleep(1000);
    const list = listOf(await wn(token, `/products/${productId}/variants?limit=50`)), v = list && slim(list).find((x) => x.id === variantId);
    if (!v) continue;
    if (sameSku(v.sku, sku)) { await remember(shop, productId, slim(list!)); return { end: "done", http: r.status, note: null, now: v.sku }; }
    if (no || look === 3) await remember(shop, productId, slim(list!));
  }
  if (no) return { end: "refused", http: r.status, note, now: null };
  note = "It is not sure if this arrived on Whatnot. Press Refresh in a few minutes and look before you change it again." + (note ? ` (${note})` : "");
  return { end: "unsure", http: r.status, note, now: null };
}
const openRows = (q: any, shop: string, productId: string, variantId: string) => q.eq("shop", shop).eq("product_id", productId).eq("variant_id", variantId).in("status", ["sent", "unsure"]);
async function put(body: any, email: string) {
  const shop = String(body.shop ?? "").toLowerCase(), productId = String(body.product_id ?? ""), sku = String(body.sku ?? "").trim(), expected = String(body.expected ?? "");
  if (!ID.test(productId) || !skuKey(sku)) throw new Fail(422, "a listing or SKU is missing");
  const key = await keyOf(shop); if (!key) throw new Fail(404, `no key stored for @${shop}`);
  const { has, approved } = await truth(), now = await listing(key.token, productId), a = approved.get(nameKey(now.title));
  // The server decides what the SKU is, never the page: only the one a person approved for this name.
  if (!a || skuKey(a.sku) !== skuKey(sku)) throw new Fail(409, "this is not the approved SKU for this listing any more. Press Refresh.");
  const kind = kindOf(now.variants, a.sku, has), v = now.variants[0], { care } = careOf(now.title, kind, a);
  await remember(shop, productId, now.variants, now.title);
  if (!v) throw new Fail(409, "Whatnot shows nothing on this listing that can have a SKU. Change it in Whatnot.");
  if (kind === "options") throw new Fail(409, "this listing has several options, and each needs its own SKU. Change it in Whatnot.");
  if (kind === "same") {
    // An earlier press that nobody was sure about did arrive: now it is, and it can be put back.
    const { data: open } = now.variants.length === 1 ? await openRows(admin.from("wn_sku_changes").select("id, old_sku, new_sku"), shop, productId, v.id).order("id", { ascending: false }).limit(1) : { data: null };
    const c = open?.[0];
    if (c && sameSku(c.new_sku, v.sku) && await record(c.id, { status: "done", new_sku: v.sku })) return { ok: true, id: c.id, sku: v.sku, old: c.old_sku ?? "" };
    return { ok: true, already: true, sku: v.sku ?? a.sku };
  }
  if ((v.sku ?? "") !== expected) throw new Fail(409, `Whatnot now has ${v.sku || "no SKU"} on this listing. Look again before you change it.`, "look");
  // The yes was for what the page showed, so the title must still say the same.
  if (plainText(now.title) !== plainText(String(body.title ?? ""))) throw new Fail(409, "the title of this listing changed on Whatnot. Look again before you change it.", "look");
  if (care && body.sure !== true) throw new Fail(409, `Whatnot has ${v.sku} on this listing. Look again before you change it.`, "look");
  // Earlier tries nobody was sure about: the one Whatnot shows did arrive, the others did not. Then the old SKU is written down, before anything is sent.
  const { data: open, error: openError } = await openRows(admin.from("wn_sku_changes").select("id, new_sku, changed_at"), shop, productId, v.id).order("id", { ascending: false });
  if (openError) throw new Fail(500, "could not read the earlier changes, so nothing was changed: " + openError.message);
  let found = false;
  for (const c of open ?? []) {
    if (!found && sameSku(c.new_sku, v.sku)) { found = true; await record(c.id, { status: "done" }); }
    else if (Date.parse(c.changed_at) < Date.now() - SETTLE_MS) await record(c.id, { status: "refused", note: "did not arrive" });
  }
  const { data: rec, error } = await admin.from("wn_sku_changes").insert({ shop, product_id: productId, variant_id: v.id, title: now.title.slice(0, 850), old_sku: v.sku, new_sku: a.sku, changed_by: email, status: "sent" }).select("id").single();
  if (error) throw new Fail(500, "could not write down the old SKU, so nothing was changed: " + error.message);
  const r = await change(key.token, shop, productId, v.id, a.sku);
  await record(rec.id, { status: r.end, http: r.http || null, note: r.note, ...(r.now ? { new_sku: r.now } : {}) });      // not saved: it stays "sent", which can be put back too
  if (r.end !== "done") throw new Fail(502, r.note ?? "Whatnot did not take the change", r.end);
  return { ok: true, id: rec.id, sku: r.now ?? a.sku, old: v.sku ?? "" };
}
async function back(body: any, email: string) {
  const { data: c, error } = await admin.from("wn_sku_changes").select("*").eq("id", Number(body.id) || 0).maybeSingle();
  if (error) throw new Fail(500, "could not read the change: " + error.message);
  if (!c || !["done", "sent", "unsure"].includes(c.status)) throw new Fail(409, "this change was already put back, or never made");
  const key = await keyOf(c.shop); if (!key) throw new Fail(404, `no key stored for @${c.shop}`);
  const now = await listing(key.token, c.product_id), v = now.variants.find((x) => x.id === c.variant_id), undone = { status: "put_back", undone_by: email, undone_at: new Date().toISOString() };
  await remember(c.shop, c.product_id, now.variants, now.title);
  if (v && !sameSku(v.sku, c.new_sku) && sameSku(v.sku, c.old_sku)) {
    if (c.status === "done") { await record(c.id, undone); return { ok: true, sku: c.old_sku ?? "" }; }       // an earlier "put it back" did arrive
    if (Date.parse(c.changed_at) > Date.now() - SETTLE_MS) throw new Fail(409, `Whatnot still shows ${v.sku || "no SKU"}. Wait 2 minutes, then look again.`);
    await record(c.id, { status: "refused", note: "did not arrive" }); return { ok: true, sku: c.old_sku ?? "" };
  }
  if (!v || !sameSku(v.sku, c.new_sku)) throw new Fail(409, `someone changed this listing since: Whatnot now has ${v?.sku || "no SKU"}. Nothing was put back.`);
  const r = await change(key.token, c.shop, c.product_id, c.variant_id, c.old_sku);
  if (r.end === "unsure") await record(c.id, { back_at: new Date().toISOString() });
  if (r.end !== "done") throw new Fail(502, r.note ?? "Whatnot did not take the change", r.end);
  await record(c.id, undone);                    // not saved: the next press sees the old SKU and closes it
  return { ok: true, sku: c.old_sku ?? "" };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json(405, { error: "POST only" });
  let body: any; try { body = await req.json(); } catch { return json(400, { error: "bad json" }); }
  const action = String(body?.action ?? ""), shop = String(body?.shop ?? "").toLowerCase();
  const { data: sk } = await admin.from("chuku_settings").select("value").eq("key", "sync_key").maybeSingle();
  const cron = !!sk?.value && req.headers.get("x-sync-key") === sk.value;
  let email = "";
  if (!cron) {
    const asUser = createClient(SUPABASE_URL, ANON_KEY, { global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } } });
    const { data: u, error: uerr } = await asUser.auth.getUser();
    if (uerr || !u?.user?.email) return json(401, { error: "sign in first" });
    if (!(await asUser.rpc("is_allowed")).data) return json(403, { error: "not on the allowed list" });
    email = u.user.email.toLowerCase();
  }
  const log = (kind: string, detail: Record<string, unknown>) => admin.from("events").insert({ kind, shop: shop || null, email: email || null, detail, agent: req.headers.get("user-agent")?.slice(0, 200) ?? null }).then(() => {}, () => {});
  try {
    if (action === "catalog") {
      const shops = shop ? [shop] : (await rowsOf("shop_keys", "shop", (q) => q.is("removed_at", null).eq("status", "ok").order("shop"))).map((k) => k.shop as string);
      return json(200, { ok: true, results: await Promise.all(shops.map(catalog)) });      // every shop has its own limit at Whatnot
    }
    if (action === "areas") {
      const key = await keyOf(shop); if (!key) return json(404, { error: `no key stored for @${shop}` });
      const view: Record<string, unknown> = {};
      for (const a of ["products", "orders", "shipments", "shows", "reports"]) view[a] = (await wn(key.token, `/${a}?limit=1`)).status;
      view.checked_at = new Date().toISOString();
      await admin.from("shop_keys").update({ probe: { ...(key.probe ?? {}), view } }).eq("id", key.id);
      return json(200, { ok: true, view });
    }
    if (cron) return json(403, { error: "a person has to do this" });
    if (action === "sku_plan") return json(200, { ok: true, ...(await plan()) });
    if (action === "sku_put") { const r = await put(body, email); await log("wn_sku_put", { product_id: body.product_id, ...r }); return json(200, r); }
    if (action === "sku_back") { const r = await back(body, email); await log("wn_sku_back", { id: body.id, ...r }); return json(200, r); }
    return json(400, { error: "unknown action" });
  } catch (e) {
    if (action.startsWith("sku_") && action !== "sku_plan") await log(action === "sku_put" ? "wn_sku_put_failed" : "wn_sku_back_failed", { product_id: body.product_id ?? null, id: body.id ?? null, why: String((e as any)?.message ?? e).slice(0, 300) });
    return json(e instanceof Fail ? e.status : 500, { error: String((e as any)?.message ?? e).slice(0, 400), code: e instanceof Fail ? e.code : "error" });
  }
});
