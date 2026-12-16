// chuku-whatnot: looks at a shop's own listings on Whatnot, with that shop's key from the Vault. Works for every shop on
// the Keys page. This version only reads (GET), and only products, the items of an order, and shows: no buyers.
// Body: { action: "look", shop, paths: ["/products?limit=50", ...] }   up to 40 reads, answered in the same order.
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

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json(405, { error: "POST only" });
  const admin = createClient(SUPABASE_URL, SERVICE_KEY);
  const { data: sk } = await admin.from("chuku_settings").select("value").eq("key", "sync_key").maybeSingle();
  if (!(sk?.value && req.headers.get("x-sync-key") === sk.value)) {
    const asUser = createClient(SUPABASE_URL, ANON_KEY, { global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } } });
    const { data: u, error: uerr } = await asUser.auth.getUser();
    if (uerr || !u?.user?.email) return json(401, { error: "sign in first" });
    if (!(await asUser.rpc("is_allowed")).data) return json(403, { error: "not on the allowed list" });
  }
  let body: any; try { body = await req.json(); } catch { return json(400, { error: "bad json" }); }
  if (body?.action !== "look") return json(400, { error: "unknown action" });
  const paths = (Array.isArray(body.paths) ? body.paths : []).slice(0, 40).map(String);
  if (!paths.length || paths.some((p: string) => !READS.test(p))) return json(422, { error: "that is not something this can look at" });
  const shop = String(body.shop ?? "").toLowerCase();
  const { data: key } = await admin.from("shop_keys").select("id").eq("shop", shop).is("removed_at", null).maybeSingle();
  if (!key) return json(404, { error: `no key stored for @${shop}` });
  const { data: token } = await admin.rpc("read_shop_token", { p_key_id: key.id });
  if (!token) return json(500, { error: "token missing from vault" });
  const answers: unknown[] = [];
  try {
    for (let i = 0; i < paths.length; i += 5) { answers.push(...await Promise.all(paths.slice(i, i + 5).map((p: string) => wn(token, p)))); if (i + 5 < paths.length) await sleep(600); }
  } catch (e) { return json(502, { error: "Whatnot did not answer: " + String((e as any)?.name ?? "error"), answers }); }
  return json(200, { ok: true, answers });
});
