// TECH HOME ERP — Fonction serveur : reçoit les commandes Shopify (création ET modification)
// Shopify (webhooks "Order creation" + "Order update") → cette fonction → table shopify_inbox → l'ERP
// Les modifications (tags/badges, note, annulation) remontent dans le CRM via l'onglet Confirmation.
//
// Secret à définir dans Supabase (Edge Functions → Secrets) :
//   SHOPIFY_WEBHOOK_SECRET  = le secret de signature affiché sur la page Webhooks de Shopify
// (SUPABASE_URL et SUPABASE_SERVICE_ROLE_KEY sont fournis automatiquement par Supabase.)

import { createClient } from "jsr:@supabase/supabase-js@2";

const SECRET = Deno.env.get("SHOPIFY_WEBHOOK_SECRET") || "";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

// Vérifie la signature Shopify (HMAC-SHA256, base64) sur le corps BRUT de la requête
async function validHmac(raw: string, header: string): Promise<boolean> {
  if (!SECRET || !header) return false;
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(SECRET),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw));
  const b64 = btoa(String.fromCharCode(...new Uint8Array(sig)));
  // comparaison à temps constant
  if (b64.length !== header.length) return false;
  let diff = 0;
  for (let i = 0; i < b64.length; i++) diff |= b64.charCodeAt(i) ^ header.charCodeAt(i);
  return diff === 0;
}

const digits = (s: string) => (s || "").replace(/[^\d+]/g, "");

// Transforme la commande Shopify en fiche pour l'ERP (onglet Confirmation)
function normalize(o: any) {
  const ship = o.shipping_address || o.billing_address || o.customer?.default_address || {};
  const lignes = (o.line_items || []).map((li: any) => ({
    ref: String(li.sku || "").toUpperCase(),
    des: li.title || li.name || "",
    qte: li.quantity || 1,
  }));
  const nom = ship.name
    || [ship.first_name, ship.last_name].filter(Boolean).join(" ")
    || [o.customer?.first_name, o.customer?.last_name].filter(Boolean).join(" ")
    || "";
  const tel = ship.phone || o.phone || o.customer?.phone || "";
  const adresse = [ship.address1, ship.address2].filter(Boolean).join(" ");
  return {
    source: "shopify",
    extNum: o.name || ("#" + (o.order_number || o.id)),
    date: String(o.created_at || "").slice(0, 10),
    client: { nom, tel: digits(tel), ville: ship.city || "", adresse, note: o.note || "" },
    lignes,
    tags: o.tags || "",                                   // badges Shopify (→ statut CRM)
    cancelled: !!o.cancelled_at,                          // commande annulée dans Shopify
    fulfillment_status: o.fulfillment_status || "",       // null / "fulfilled"
    total: (o.total_price != null ? o.total_price : (o.current_total_price != null ? o.current_total_price : "")),
  };
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("ok", { status: 200 });
  const raw = await req.text();
  const hmac = req.headers.get("X-Shopify-Hmac-Sha256") || "";
  if (!(await validHmac(raw, hmac))) return new Response("unauthorized", { status: 401 });

  let o: any;
  try { o = JSON.parse(raw); } catch { return new Response("bad json", { status: 400 }); }

  const payload = normalize(o);
  const supa = createClient(SUPABASE_URL, SERVICE_KEY);
  const { error } = await supa.from("shopify_inbox").upsert({
    order_id: String(o.id),
    order_number: payload.extNum,
    payload,
    received_at: new Date().toISOString(),
    imported: false,
  }, { onConflict: "order_id" });

  if (error) return new Response("db error", { status: 500 });
  return new Response("ok", { status: 200 });
});
