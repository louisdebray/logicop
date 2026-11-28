// Logicop — relais OpenRouteService.
// La clé ORS reste côté serveur (secret ORS_API_KEY). Seuls les utilisateurs connectés
// à Logicop peuvent appeler ce relais, et uniquement pour les services listés ci-dessous.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';

// api.openrouteservice.org a été fermée le 24/11/2026 : OpenRouteService est désormais servi par api.heigit.org.
const ORS = 'https://api.heigit.org/openrouteservice';
const PROFILES = ['driving-hgv', 'driving-car'];
const PATHS: Record<string, (p: string) => string> = {
  matrix: (p) => `/v2/matrix/${p}`,
  directions: (p) => `/v2/directions/${p}/geojson`,
};

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (obj: unknown, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'Méthode non autorisée' }, 405);

  // Vérifie que l'appel vient d'un utilisateur connecté (la clé publique seule ne suffit pas).
  const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
    global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } },
  });
  const { data: { user } } = await sb.auth.getUser();
  if (!user) return json({ error: 'Non connecté' }, 401);

  const key = Deno.env.get('ORS_API_KEY');
  if (!key) return json({ error: 'Clé OpenRouteService absente (secret ORS_API_KEY).' }, 500);

  let payload: { service?: string; profile?: string; body?: unknown };
  try { payload = await req.json(); } catch { return json({ error: 'Requête invalide' }, 400); }
  const { service = '', profile = 'driving-hgv', body } = payload;
  if (!PATHS[service] || !PROFILES.includes(profile) || typeof body !== 'object' || body === null) {
    return json({ error: 'Service non autorisé' }, 400);
  }

  const r = await fetch(ORS + PATHS[service](profile), {
    method: 'POST',
    headers: {
      Authorization: key,
      'Content-Type': 'application/json',
      Accept: 'application/json, application/geo+json',
    },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  return new Response(text, { status: r.status, headers: { ...cors, 'Content-Type': 'application/json' } });
});
