// TECH HOME ERP — Fonction serveur : écrit dans Shopify (PC → Shopify)
// Marque Traité (fulfilled) / Annulé (cancelled) / commentaire (note) sur une commande.
// Obtient un token tout seul via « client credentials » (Client ID + Client secret).
// Appelée par l'ERP via supa.functions.invoke('shopify-push', { body: {...} }).

const STORE = Deno.env.get("SHOPIFY_STORE") || "tech-home-9887";
const CLIENT_ID = Deno.env.get("SHOPIFY_CLIENT_ID") || "f7967af6006ca32dabdfc54bbda27c47";
const CLIENT_SECRET = Deno.env.get("SHOPIFY_CLIENT_SECRET") || "";
const API_VERSION = "2026-10";
const SHOP = `${STORE}.myshopify.com`;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });

// ---- token « client credentials », mis en cache en mémoire ----
let _tok = "", _tokExp = 0;
async function getToken(): Promise<string> {
  if (_tok && Date.now() < _tokExp) return _tok;
  const body = new URLSearchParams({ grant_type: "client_credentials", client_id: CLIENT_ID, client_secret: CLIENT_SECRET });
  const r = await fetch(`https://${SHOP}/admin/oauth/access_token`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: body.toString(),
  });
  const txt = await r.text();
  let d: any; try { d = JSON.parse(txt); } catch { d = { raw: txt }; }
  if (!r.ok || !d.access_token) throw new Error("token_fail(" + r.status + "): " + txt.slice(0, 300));
  _tok = d.access_token;
  _tokExp = Date.now() + Math.max(0, ((d.expires_in || 3600) - 120)) * 1000; // marge 2 min
  return _tok;
}

async function gql(query: string, variables: any = {}): Promise<any> {
  const token = await getToken();
  const r = await fetch(`https://${SHOP}/admin/api/${API_VERSION}/graphql.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
    body: JSON.stringify({ query, variables }),
  });
  const d = await r.json();
  if (d.errors) throw new Error("gql: " + JSON.stringify(d.errors).slice(0, 400));
  return d.data;
}

async function orderByName(name: string): Promise<any> {
  const q = `query($q:String!){ orders(first:1, query:$q){ nodes { id name note cancelledAt displayFulfillmentStatus
    fulfillmentOrders(first:20){ nodes { id status } } } } }`;
  const d = await gql(q, { q: `name:${name}` });
  return d?.orders?.nodes?.[0] || null;
}

async function setNote(orderId: string, note: string) {
  const d = await gql(`mutation($id:ID!,$note:String){ orderUpdate(input:{id:$id, note:$note}){ order{ id note } userErrors{ field message } } }`,
    { id: orderId, note });
  const e = d?.orderUpdate?.userErrors || []; if (e.length) throw new Error("note: " + JSON.stringify(e));
}

async function doFulfill(order: any) {
  const fos = (order.fulfillmentOrders?.nodes || []).filter((f: any) => ["OPEN", "IN_PROGRESS", "SCHEDULED"].includes(f.status));
  if (!fos.length) return { skipped: "aucun fulfillment order ouvert (déjà traité ?)" };
  const d = await gql(`mutation($f:FulfillmentInput!){ fulfillmentCreate(fulfillment:$f){ fulfillment{ id status } userErrors{ field message } } }`,
    { f: { lineItemsByFulfillmentOrder: fos.map((f: any) => ({ fulfillmentOrderId: f.id })), notifyCustomer: false } });
  const e = d?.fulfillmentCreate?.userErrors || []; if (e.length) throw new Error("fulfill: " + JSON.stringify(e));
  return { fulfillment: d?.fulfillmentCreate?.fulfillment };
}

async function doReportProgress(order: any) {
  const nodes = order.fulfillmentOrders?.nodes || [];
  const open = nodes.filter((f: any) => f.status === "OPEN");
  if (!open.length) return { skipped: nodes.some((f: any) => f.status === "IN_PROGRESS") ? "déjà en cours" : "aucun fulfillment order ouvert" };
  const out: any[] = [];
  for (const f of open) {
    const d = await gql(`mutation($id:ID!){ fulfillmentOrderReportProgress(id:$id){ fulfillmentOrder{ id status } userErrors{ field message } } }`, { id: f.id });
    const e = d?.fulfillmentOrderReportProgress?.userErrors || []; if (e.length) throw new Error("encours: " + JSON.stringify(e));
    out.push(d?.fulfillmentOrderReportProgress?.fulfillmentOrder?.status);
  }
  return { status: out };
}

async function doCancel(orderId: string) {
  const d = await gql(`mutation($id:ID!){ orderCancel(orderId:$id, reason:OTHER, refund:false, restock:false, notifyCustomer:false){ job{ id } orderCancelUserErrors{ field message } } }`,
    { id: orderId });
  const e = d?.orderCancel?.orderCancelUserErrors || []; if (e.length) throw new Error("cancel: " + JSON.stringify(e));
  return { job: d?.orderCancel?.job };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  if (!CLIENT_SECRET) return json({ error: "secret_manquant", message: "Secret SHOPIFY_CLIENT_SECRET manquant." }, 500);

  let o: any; try { o = await req.json(); } catch { return json({ error: "bad_json" }, 400); }

  try {
    // test de connexion / token
    if (o.action === "ping") {
      const token = await getToken();
      const d = await gql(`{ shop { name } }`);
      return json({ ok: true, shop: d?.shop?.name, token_prefix: token.slice(0, 6) });
    }

    // lecture GROUPÉE des statuts récents (Shopify → CRM) en UNE requête.
    // Sert surtout à remonter « In progress » que le webhook ne sait pas transmettre.
    if (o.action === "pull") {
      const days = Math.min(90, Math.max(1, Number(o.days) || 14));
      const since = new Date(Date.now() - days * 24 * 3600 * 1000).toISOString().slice(0, 10);
      const q = `query($q:String!){ orders(first:150, query:$q, sortKey:UPDATED_AT, reverse:true){
        nodes{ name displayFulfillmentStatus cancelledAt } } }`;
      const d = await gql(q, { q: `updated_at:>=${since}` });
      const nodes = d?.orders?.nodes || [];
      return json({ ok: true, orders: nodes.map((n: any) => ({ name: n.name, fulfillment: n.displayFulfillmentStatus, cancelled: !!n.cancelledAt })) });
    }

    // lecture des statuts (Shopify → CRM) : [{name, status, note, cancelled}]
    if (o.action === "status") {
      const names: string[] = o.orders || [];
      const out: any[] = [];
      for (const n of names) {
        const ord = await orderByName(n);
        if (ord) out.push({ name: ord.name, fulfillment: ord.displayFulfillmentStatus, cancelled: !!ord.cancelledAt, note: ord.note || "" });
      }
      return json({ ok: true, orders: out });
    }

    // écriture d'un statut/commentaire sur une commande (CRM → Shopify)
    if (o.action === "set") {
      const name = String(o.order || "").trim();
      if (!name) return json({ error: "order_manquant" }, 400);
      const ord = await orderByName(name);
      if (!ord) return json({ error: "commande_introuvable", message: "Commande " + name + " introuvable dans Shopify." }, 404);
      const res: any = { order: ord.name };
      if (o.note != null) { await setNote(ord.id, String(o.note)); res.note = "ok"; }
      if (o.status === "traite") { res.fulfill = await doFulfill(ord); }
      else if (o.status === "annule") { if (!ord.cancelledAt) res.cancel = await doCancel(ord.id); else res.cancel = "déjà annulée"; }
      else if (o.status === "encours") { res.encours = await doReportProgress(ord); } // Mark as in progress
      return json({ ok: true, ...res });
    }

    return json({ error: "action_inconnue", message: "action attendue: ping | pull | status | set" }, 400);
  } catch (e) {
    return json({ error: "shopify_err", message: String((e && (e as any).message) || e) }, 502);
  }
});
