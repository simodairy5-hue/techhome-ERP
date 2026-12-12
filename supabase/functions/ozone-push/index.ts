// TECH HOME ERP — Fonction serveur : crée un colis dans Ozon Express (add-parcel)
// ERP (clic « Confirmé ») → cette fonction → API Ozone → le colis apparaît chez Ozone.
//
// Secrets à définir dans Supabase (Edge Functions → Secrets) :
//   OZONE_API_KEY      = la clé API Ozone (page Documentation API → « Afficher la clé »)
//   OZONE_CUSTOMER_ID  = 91759   (optionnel, déjà par défaut)

const CUSTOMER_ID = Deno.env.get("OZONE_CUSTOMER_ID") || "91759";
const API_KEY = Deno.env.get("OZONE_API_KEY") || "";
const BASE = "https://api.ozonexpress.ma";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, content-type, apikey, x-client-info",
  "access-control-allow-methods": "POST, OPTIONS",
};
const json = (o: unknown, s = 200) =>
  new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json", ...CORS } });

// normalise un nom de ville pour la comparaison (minuscules, sans accents, sans ponctuation)
const norm = (s: string) =>
  String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, " ").trim();

// liste des villes Ozone (id + nom), mise en cache ~6h
let CITY_CACHE: { id: string; name: string }[] | null = null;
let CITY_AT = 0;
async function cities() {
  if (CITY_CACHE && Date.now() - CITY_AT < 6 * 3600 * 1000) return CITY_CACHE;
  const r = await fetch(`${BASE}/cities`);
  const j: any = await r.json();
  let list: any[] = [];
  if (Array.isArray(j)) list = j;
  else if (j && Array.isArray(j.cities)) list = j.cities;
  else if (j && Array.isArray(j.CITIES)) list = j.CITIES;
  else if (j && j.CITIES && typeof j.CITIES === "object") list = Object.values(j.CITIES);
  else if (j && typeof j === "object") list = (Object.values(j).find((v) => Array.isArray(v)) as any[]) || [];
  CITY_CACHE = list.map((c: any) => ({
    id: String(c.ID ?? c.id ?? c.city_id ?? c.CITY_ID ?? (Array.isArray(c) ? c[0] : "")),
    name: String(c.NAME ?? c.name ?? c.city ?? c.CITY ?? (Array.isArray(c) ? c[1] : "")),
  })).filter((c) => c.id && c.name);
  CITY_AT = Date.now();
  return CITY_CACHE;
}
async function cityId(v: string) {
  const raw = String(v || "").trim();
  if (/^\d+$/.test(raw)) return raw; // déjà un ID
  const want = norm(raw);
  if (!want) return null;
  const list = await cities();
  let hit = list.find((c) => norm(c.name) === want);
  if (!hit) hit = list.find((c) => norm(c.name).startsWith(want) || want.startsWith(norm(c.name)));
  if (!hit) hit = list.find((c) => norm(c.name).includes(want) || want.includes(norm(c.name)));
  return hit ? hit.id : null;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  let o: any;
  try { o = await req.json(); } catch { return json({ error: "bad_json" }, 400); }

  // Liste des villes Ozone (pour la liste déroulante de l'ERP) — ne nécessite pas la clé API
  if (o && o.action === "cities") {
    try { return json({ ok: true, cities: await cities() }); }
    catch (e) { return json({ error: "cities_fail", message: String(e) }, 502); }
  }

  if (!API_KEY) return json({ error: "cle_manquante", message: "Clé API Ozone manquante (secret OZONE_API_KEY)." }, 500);

  const cid = await cityId(o.ville);
  if (!cid) return json({ error: "ville_introuvable", ville: o.ville, message: "Ville introuvable chez Ozone — corrige la ville puis renvoie." }, 422);

  const fd = new FormData();
  const set = (k: string, v: unknown) => { if (v !== undefined && v !== null && v !== "") fd.append(k, String(v)); };
  if (o.trackingNumber) set("tracking-number", o.trackingNumber);
  set("parcel-receiver", o.nom);
  set("parcel-phone", o.tel);
  set("parcel-city", cid);
  set("parcel-address", o.adresse);
  set("parcel-note", o.note);
  const prix = (o.prix === "" || o.prix == null) ? 0 : Number(o.prix) || 0;
  set("parcel-price", prix);
  if (o.declaredValue) set("parcel-declared-value", o.declaredValue);
  else if (!prix || prix === 0 || prix > 5000) set("parcel-declared-value", 50);
  set("parcel-nature", o.nature);
  set("parcel-stock", "1");                 // 1 = déstocké depuis le stock
  set("parcel-open", "1");                  // 1 = ouvrir le colis
  set("parcel-fragile", "0");
  set("parcel-replace", o.echange ? "1" : "0");
  if (Array.isArray(o.products) && o.products.length) {
    set("products", JSON.stringify(o.products.map((p: any) => ({ ref: p.ref, qnty: p.qte || p.qnty || 1 }))));
  }

  let r: Response, txt: string;
  try {
    r = await fetch(`${BASE}/customers/${CUSTOMER_ID}/${API_KEY}/add-parcel`, { method: "POST", body: fd });
    txt = await r.text();
  } catch (e) {
    return json({ error: "reseau_ozone", message: String(e) }, 502);
  }
  console.log("OZONE add-parcel status", r.status, "body:", txt.slice(0, 1500));
  let data: any; try { data = JSON.parse(txt); } catch { data = { raw: txt }; }

  // cherche un numéro de suivi dans les formes de réponse possibles (direct ou imbriqué)
  const dig = (d: any): string => {
    if (!d || typeof d !== "object") return "";
    const direct = d["TRACKING-NUMBER"] || d["tracking-number"] || d["TRACKINGNUMBER"] || d.tracking || "";
    if (direct) return String(direct);
    for (const k of ["RESULT", "result", "DATA", "data", "PARCEL", "parcel", "RESPONSE", "response"]) {
      if (d[k] && typeof d[k] === "object") { const t = dig(d[k]); if (t) return t; }
    }
    return "";
  };
  const tracking = dig(data);
  const msg = (data && (data.MESSAGE || data.message || data.ERROR || data.error ||
    (data.RESULT && (data.RESULT.MESSAGE || data.RESULT.message || data.RESULT.ERROR)))) || "";

  // succès UNIQUEMENT si Ozone renvoie un vrai numéro de suivi ; sinon on remonte la réponse brute
  if (!r.ok || !tracking) {
    return json({ error: "ozone_refus", status: r.status,
      message: msg || "Ozone n'a pas renvoyé de numéro de suivi — colis probablement non créé.",
      data }, 502);
  }
  return json({ ok: true, tracking, cityId: cid, data });
});
