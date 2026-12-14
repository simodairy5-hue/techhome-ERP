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

// extrait une liste [{id,name}] depuis n'importe quelle forme de réponse Ozone
function extractCities(j: any): { id: string; name: string }[] {
  let list: any[] = [];
  if (Array.isArray(j)) list = j;
  else if (j && Array.isArray(j.cities)) list = j.cities;
  else if (j && Array.isArray(j.CITIES)) list = j.CITIES;
  else if (j && j.CITIES && typeof j.CITIES === "object") list = Object.values(j.CITIES);
  else if (j && j.cities && typeof j.cities === "object") list = Object.values(j.cities);
  else if (j && typeof j === "object") list = (Object.values(j).find((v) => Array.isArray(v)) as any[]) || [];
  return list.map((c: any) => ({
    id: String(c.ID ?? c.id ?? c.city_id ?? c.CITY_ID ?? (Array.isArray(c) ? c[0] : "")),
    name: String(c.NAME ?? c.name ?? c.city ?? c.CITY ?? c.ville ?? (Array.isArray(c) ? c[1] : "")),
  })).filter((c) => c.id && c.name);
}

// liste des villes Ozone (id + nom), mise en cache ~6h.
// On essaie plusieurs URLs car l'endpoint exact varie (avec ou sans clé/ID client).
let CITY_CACHE: { id: string; name: string }[] | null = null;
let CITY_AT = 0;
let CITY_DEBUG: { tried: string[]; lastStatus: number; lastBody: string } = { tried: [], lastStatus: 0, lastBody: "" };
function citiesUrls(): string[] {
  const c = CUSTOMER_ID, k = API_KEY;
  const u: string[] = [];
  if (k) {
    u.push(`${BASE}/customers/${c}/${k}/cities`);
    u.push(`${BASE}/customers/${c}/${k}/get-cities`);
    u.push(`${BASE}/customers/${c}/${k}/cities-list`);
  }
  u.push(`${BASE}/cities`);
  u.push(`${BASE}/get-cities`);
  return u;
}
async function cities() {
  if (CITY_CACHE && CITY_CACHE.length && Date.now() - CITY_AT < 6 * 3600 * 1000) return CITY_CACHE;
  const tried: string[] = [];
  let lastStatus = 0, lastBody = "";
  for (const url of citiesUrls()) {
    const safe = url.replace(API_KEY || "\u0000", "***"); // ne jamais exposer la clé
    try {
      const r = await fetch(url);
      lastStatus = r.status;
      const txt = await r.text();
      lastBody = txt.slice(0, 200);
      let j: any; try { j = JSON.parse(txt); } catch { tried.push(`${safe} → ${r.status} (pas du JSON)`); continue; }
      const mapped = extractCities(j);
      if (mapped.length) { CITY_CACHE = mapped; CITY_AT = Date.now(); CITY_DEBUG = { tried, lastStatus, lastBody }; return CITY_CACHE; }
      tried.push(`${safe} → ${r.status} (0 ville)`);
    } catch (e) { tried.push(`${safe} → ${String(e).slice(0, 60)}`); }
  }
  CITY_DEBUG = { tried, lastStatus, lastBody };
  return [];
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

  // Liste des villes Ozone (pour la liste déroulante de l'ERP)
  if (o && o.action === "cities") {
    try {
      const list = await cities();
      if (list.length) return json({ ok: true, cities: list });
      return json({ ok: false, error: "cities_vide",
        message: "Ozone n'a renvoyé aucune ville — endpoint peut-être changé. Détails : " +
          (CITY_DEBUG.tried.join(" | ") || "aucune URL testée"),
        debug: CITY_DEBUG }, 200);
    } catch (e) { return json({ ok: false, error: "cities_fail", message: String(e) }, 200); }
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
  // 0 = ramassage (Ozone vient récupérer) — PAS la gestion de stock Ozone, qui n'est pas activée
  // pour ce compte ; le stock est géré dans l'ERP. Le contenu part via parcel-nature.
  set("parcel-stock", o.stock != null ? String(o.stock) : "0");
  set("parcel-open", o.open != null ? String(o.open) : "1");       // 1 = ouvrir, 2 = ne pas ouvrir
  set("parcel-fragile", o.fragile != null ? String(o.fragile) : "0"); // 1 = fragile, 0 = non
  set("parcel-replace", o.echange ? "1" : "0");                    // 1 = échange (remplace l'ancien)
  // products[] n'est utilisé qu'avec la gestion de stock Ozone (désactivée ici) → on ne l'envoie pas.

  let r: Response, txt: string;
  try {
    r = await fetch(`${BASE}/customers/${CUSTOMER_ID}/${API_KEY}/add-parcel`, { method: "POST", body: fd });
    txt = await r.text();
  } catch (e) {
    return json({ error: "reseau_ozone", message: String(e) }, 502);
  }
  console.log("OZONE add-parcel status", r.status, "body:", txt.slice(0, 1500));
  let data: any; try { data = JSON.parse(txt); } catch { data = { raw: txt }; }

  // cherche un numéro de suivi n'importe où dans la réponse (ex. imbriqué sous ADD-PARCEL)
  const dig = (d: any): string => {
    if (!d || typeof d !== "object") return "";
    const direct = d["TRACKING-NUMBER"] || d["tracking-number"] || d["TRACKINGNUMBER"] || d.tracking || "";
    if (direct) return String(direct);
    for (const k of Object.keys(d)) { const v = d[k]; if (v && typeof v === "object") { const t = dig(v); if (t) return t; } }
    return "";
  };
  const tracking = dig(data);
  // nœud de résultat d'Ozone : {"ADD-PARCEL":{"RESULT":"SUCCESS|ERROR","MESSAGE":"...","TRACKING-NUMBER":"..."}}
  const ap = (data && (data["ADD-PARCEL"] || data["add-parcel"])) || data;
  const apResult = String((ap && (ap.RESULT ?? ap.result)) ?? "").toUpperCase();
  const apMsg = (ap && (ap.MESSAGE ?? ap.message)) || "";

  // succès UNIQUEMENT si Ozone ne renvoie pas ERROR et fournit un numéro de suivi ; sinon réponse brute
  if (!r.ok || apResult === "ERROR" || !tracking) {
    return json({ error: "ozone_refus", status: r.status,
      message: apMsg || "Ozone n'a pas renvoyé de numéro de suivi — colis probablement non créé.",
      data }, 502);
  }
  return json({ ok: true, tracking, cityId: cid, data });
});
