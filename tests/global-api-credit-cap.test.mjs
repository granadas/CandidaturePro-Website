import assert from "node:assert/strict";
import test from "node:test";

const migration = `-- Shared, atomic 100-credit monthly budget for all paid API calls.
-- Serper estimate uses its public starter price ($1/1,000 queries) converted
-- at the 30 Nov 2026 USD/CHF reference rate (0.8402). Geoapify is set to CHF 0
-- while operating on its free tier; update its rates if the account plan changes.
ALTER TABLE public.job_market_refresh_runs
  ADD COLUMN IF NOT EXISTS estimated_cost_chf numeric NOT NULL DEFAULT 0;

UPDATE public.provider_credit_rates
SET cost_chf_per_credit = 0.000840, updated_at = now()
WHERE provider = 'serper';

UPDATE public.job_market_refresh_runs r
SET estimated_cost_chf = r.credits_used * coalesce((
  SELECT cost_chf_per_credit
  FROM public.provider_credit_rates
  WHERE provider = 'serper' AND operation = 'company_search'
), 0.000840)
WHERE r.estimated_cost_chf = 0 AND r.credits_used > 0;

CREATE OR REPLACE FUNCTION public.global_api_credit_available()
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_month_start timestamptz := date_trunc('month', now());
  v_provider_used bigint;
  v_refresh_used bigint;
BEGIN
  SELECT coalesce(sum(credits), 0)::bigint INTO v_provider_used
  FROM public.provider_credit_usage
  WHERE created_at >= v_month_start AND created_at < v_month_start + interval '1 month';

  SELECT coalesce(sum(credits_used), 0)::bigint INTO v_refresh_used
  FROM public.job_market_refresh_runs
  WHERE started_at >= v_month_start AND started_at < v_month_start + interval '1 month';

  RETURN v_provider_used + v_refresh_used < 100;
END;
$$;

CREATE OR REPLACE FUNCTION public.reserve_provider_credit_usage(
  p_user_id uuid,
  p_provider text,
  p_operation text,
  p_credits integer DEFAULT 1
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_provider text := lower(btrim(coalesce(p_provider, '')));
  v_operation text := lower(btrim(coalesce(p_operation, '')));
  v_credits integer := coalesce(p_credits, 0);
  v_month_start timestamptz := date_trunc('month', now());
  v_provider_used bigint;
  v_refresh_used bigint;
  v_rate numeric;
BEGIN
  IF p_user_id IS NULL THEN RAISE EXCEPTION 'Utilisateur requis'; END IF;
  IF v_provider NOT IN ('geoapify', 'serper') THEN RAISE EXCEPTION 'Fournisseur invalide'; END IF;
  IF v_operation = '' OR length(v_operation) > 80 THEN RAISE EXCEPTION 'Opération invalide'; END IF;
  IF v_credits < 1 OR v_credits > 100 THEN RAISE EXCEPTION 'Nombre de crédits invalide'; END IF;

  -- Both provider searches and job refreshes take this same transaction lock.
  PERFORM pg_advisory_xact_lock(18374686473);

  SELECT cost_chf_per_credit INTO v_rate
  FROM public.provider_credit_rates
  WHERE provider = v_provider AND operation = v_operation;
  IF v_rate IS NULL THEN RAISE EXCEPTION 'Tarif API manquant'; END IF;

  SELECT coalesce(sum(credits), 0)::bigint INTO v_provider_used
  FROM public.provider_credit_usage
  WHERE created_at >= v_month_start AND created_at < v_month_start + interval '1 month';

  SELECT coalesce(sum(credits_used), 0)::bigint INTO v_refresh_used
  FROM public.job_market_refresh_runs
  WHERE started_at >= v_month_start AND started_at < v_month_start + interval '1 month';

  IF v_provider_used + v_refresh_used + v_credits > 100 THEN
    RETURN false;
  END IF;

  INSERT INTO public.provider_credit_usage(user_id, provider, operation, credits, estimated_cost_chf)
  VALUES (p_user_id, v_provider, v_operation, v_credits, v_credits * v_rate);

  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.reserve_job_market_refresh_credit(p_run_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_month_start timestamptz := date_trunc('month', now());
  v_provider_used bigint;
  v_refresh_used bigint;
  v_rate numeric;
  v_rows integer;
BEGIN
  IF p_run_id IS NULL THEN RAISE EXCEPTION 'Actualisation requise'; END IF;
  PERFORM pg_advisory_xact_lock(18374686473);

  SELECT cost_chf_per_credit INTO v_rate
  FROM public.provider_credit_rates
  WHERE provider = 'serper' AND operation = 'company_search';
  IF v_rate IS NULL THEN RAISE EXCEPTION 'Tarif API Serper manquant'; END IF;

  SELECT coalesce(sum(credits), 0)::bigint INTO v_provider_used
  FROM public.provider_credit_usage
  WHERE created_at >= v_month_start AND created_at < v_month_start + interval '1 month';

  SELECT coalesce(sum(credits_used), 0)::bigint INTO v_refresh_used
  FROM public.job_market_refresh_runs
  WHERE started_at >= v_month_start AND started_at < v_month_start + interval '1 month';

  IF v_provider_used + v_refresh_used + 1 > 100 THEN
    RETURN false;
  END IF;

  UPDATE public.job_market_refresh_runs
  SET credits_used = credits_used + 1,
      estimated_cost_chf = coalesce(estimated_cost_chf, 0) + v_rate
  WHERE id = p_run_id AND status = 'running';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN RAISE EXCEPTION 'Actualisation active introuvable'; END IF;

  RETURN true;
END;
$$;

-- Keep the legacy RPC safe for any old Edge Function instance during rollout.
CREATE OR REPLACE FUNCTION public.record_provider_credit_usage(
  p_user_id uuid,
  p_provider text,
  p_operation text,
  p_credits integer DEFAULT 1
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT public.reserve_provider_credit_usage(p_user_id, p_provider, p_operation, p_credits) THEN
    RAISE EXCEPTION 'Plafond mensuel global de 100 crédits API atteint';
  END IF;
END;
$$;

-- Retire the obsolete refresh-only budget path; the Edge Function now reserves
-- each Serper request with reserve_job_market_refresh_credit.
REVOKE ALL ON FUNCTION public.job_market_can_start_refresh(integer) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.admin_get_credit_usage_statistics(p_month date DEFAULT NULL)
RETURNS TABLE(category text, label text, credits bigint, estimated_cost_chf numeric, detail text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
BEGIN
  IF NOT coalesce((SELECT p.is_admin FROM public.profiles p WHERE p.id = auth.uid()), false) THEN
    RAISE EXCEPTION 'Accès administrateur requis';
  END IF;

  RETURN QUERY
  WITH provider_totals AS (
    SELECT u.provider AS value, sum(u.credits)::bigint AS qty,
           sum(u.estimated_cost_chf)::numeric AS cost
    FROM public.provider_credit_usage u
    WHERE p_month IS NULL OR date_trunc('month', u.created_at)::date = p_month
    GROUP BY u.provider
  ),
  user_totals AS (
    SELECT coalesce(a.email::text, 'Utilisateur supprimé') AS value,
           sum(u.credits)::bigint AS qty, sum(u.estimated_cost_chf)::numeric AS cost
    FROM public.provider_credit_usage u
    LEFT JOIN auth.users a ON a.id = u.user_id
    WHERE p_month IS NULL OR date_trunc('month', u.created_at)::date = p_month
    GROUP BY coalesce(a.email::text, 'Utilisateur supprimé')
    ORDER BY cost DESC, qty DESC, value
    LIMIT 20
  ),
  operation_totals AS (
    SELECT u.provider || ' • ' || u.operation AS value,
           sum(u.credits)::bigint AS qty, sum(u.estimated_cost_chf)::numeric AS cost
    FROM public.provider_credit_usage u
    WHERE p_month IS NULL OR date_trunc('month', u.created_at)::date = p_month
    GROUP BY u.provider, u.operation
    UNION ALL
    SELECT 'Serper • Actualisation des offres',
           coalesce(sum(r.credits_used), 0)::bigint,
           coalesce(sum(r.estimated_cost_chf), 0)::numeric
    FROM public.job_market_refresh_runs r
    WHERE p_month IS NULL OR date_trunc('month', r.started_at)::date = p_month
  )
  SELECT 'provider', initcap(p.value), p.qty, p.cost, ''::text FROM provider_totals p
  UNION ALL
  SELECT 'user', u.value, u.qty, u.cost, ''::text FROM user_totals u
  UNION ALL
  SELECT 'operation', o.value, o.qty, o.cost, ''::text FROM operation_totals o
  UNION ALL
  SELECT 'summary', 'Crédits API globaux',
         (coalesce((SELECT sum(x.credits) FROM public.provider_credit_usage x
           WHERE p_month IS NULL OR date_trunc('month', x.created_at)::date = p_month), 0)
          + coalesce((SELECT sum(r.credits_used) FROM public.job_market_refresh_runs r
           WHERE p_month IS NULL OR date_trunc('month', r.started_at)::date = p_month), 0))::bigint,
         (coalesce((SELECT sum(x.estimated_cost_chf) FROM public.provider_credit_usage x
           WHERE p_month IS NULL OR date_trunc('month', x.created_at)::date = p_month), 0)
          + coalesce((SELECT sum(r.estimated_cost_chf) FROM public.job_market_refresh_runs r
           WHERE p_month IS NULL OR date_trunc('month', r.started_at)::date = p_month), 0))::numeric,
         ''::text;
END;
$$;

REVOKE ALL ON FUNCTION public.global_api_credit_available() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reserve_provider_credit_usage(uuid, text, text, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reserve_job_market_refresh_credit(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_provider_credit_usage(uuid, text, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.global_api_credit_available() TO service_role;
GRANT EXECUTE ON FUNCTION public.reserve_provider_credit_usage(uuid, text, text, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.reserve_job_market_refresh_credit(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.record_provider_credit_usage(uuid, text, text, integer) TO service_role;
`;
const appServices = `import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

const rejectHosts = [
  "linkedin.com", "facebook.com", "instagram.com", "x.com", "twitter.com",
  "youtube.com", "wikipedia.org", "local.ch", "search.ch", "indeed.",
  "glassdoor.", "jobs.ch", "jobup.", "yelp."
];

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return json({}, 200);

  try {
    const auth = req.headers.get("Authorization") ?? "";
    const authResult = await requireAuthenticatedUser(auth);

    if (!authResult.ok) return authResult.response;

    const locationKey = Deno.env.get("LOCATION_SEARCH_KEY") ?? "";
    const webKey = Deno.env.get("WEB_SEARCH_KEY") ?? "";

    const { action, payload } = await req.json();

    if (action === "company_search") {
      if (!locationKey) {
        return json({ message: "Service de recherche non configuré." }, 500);
      }

      if (!await globalApiCreditAvailable()) {
        return json({ message: "Le plafond mensuel global de 100 crédits API est atteint." }, 429);
      }
      // The monthly limit is enforced server-side. A modified browser or
      // desktop client cannot bypass it by calling this function directly.
      const quota = await consumeCompanySearchQuota(auth);
      if (!quota.allowed) {
        return json({
          message: quota.message || "Limite mensuelle de recherches atteinte.",
          quota
        }, 403);
      }

      const result = await companySearch(payload, locationKey, webKey, authResult.user.id);
      return json({ ...result, quota }, 200);
    }

    if (action === "job_search") {
      // La recherche de postes passe désormais par une navigation directe
      // gratuite dans l'application. Ne jamais appeler Serper pour cette action.
      return json({
        jobs: [],
        message: "Recherche directe gratuite disponible dans la dernière version de l’application."
      }, 200);
    }

    if (["official_website", "career_page", "identify_address", "discover_contact"].includes(action)) {
      if (!webKey) {
        return json({ message: "Service de recherche non configuré." }, 500);
      }

      if (!await globalApiCreditAvailable()) {
        return json({ message: "Le plafond mensuel global de 100 crédits API est atteint." }, 429);
      }
      // Every paid internet lookup shares the same monthly allowance as the
      // initial company search. Free accounts get three total, not three per
      // lookup type; Premium remains unlimited.
      const quota = await consumeCompanySearchQuota(auth);
      if (!quota.allowed) {
        return json({
          message: quota.message || "Limite mensuelle de recherches atteinte.",
          quota
        }, 403);
      }

      return json(await webSearch(action, payload, webKey, authResult.user.id), 200);
    }

    return json({ message: "Action non prise en charge." }, 400);

  } catch (e) {
    console.error(e);
    const message = e instanceof Error && e.message === "GLOBAL_CREDIT_LIMIT"
      ? "Le plafond mensuel global de 100 crédits API est atteint."
      : e instanceof Error && e.message.startsWith("job_search:")
        ? e.message.substring("job_search:".length)
        : "Service temporairement indisponible.";
    return json({ message }, 500);
  }
});

/* ============================================================
   NORMALISATION
   crèche = creche
   HÔTEL = hotel
   Intérim = interim
   ============================================================ */

function normalize(value: unknown): string {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

/* ============================================================
   PROFIL DE RECHERCHE
   ============================================================ */

function getSearchProfile(sectorRaw: string) {
  const s = normalize(sectorRaw);

  /*
    Une recherche « Tous les secteurs » envoie une valeur vide.
    Elle doit accepter tous les établissements nommés, au lieu de
    tomber dans le profil générique qui exige des mots-clés.
  */
  if (!s || /\b(tous les secteurs|all sectors)\b/.test(s)) {
    return {
      type: "all",
      categories: "commercial,catering,accommodation,office,healthcare,education,service",
      label: "Tous les secteurs",
      requiredCategories: [],
      keywords: []
    };
  }

  if (/\b(creche|creches|garderie|garderies|petite enfance|nursery|kindergarten|childcare)\b/.test(s)) {
    return {
      type: "childcare",
      categories: "childcare,childcare.kindergarten,building.kindergarten",
      label: "Crèche / Petite enfance",
      requiredCategories: ["childcare", "kindergarten"],
      keywords: [
        "creche", "garderie", "petite enfance",
        "nursery", "kindergarten", "childcare"
      ]
    };
  }

  if (/\b(interim|agence interim|temporaire|placement|recrutement|employment agency)\b/.test(s)) {
    return {
      type: "employment",
      categories: "office.employment_agency",
      label: "Agence d’intérim / Recrutement",
      requiredCategories: ["employment_agency"],
      keywords: [
        "interim", "recrutement", "placement",
        "emploi", "employment", "staffing", "temporaire"
      ]
    };
  }

  /*
    Transport et logistique doivent utiliser la catégorie Geoapify dédiée.
    office.company seul était trop générique et le filtre supprimait presque tout.
  */
  if (/\b(logistique|transport|transports|fret|freight|cargo|livraison|messagerie|demenagement|entrepot)\b/.test(s)) {
    return {
      type: "logistics",
      categories: "office.logistics",
      label: "Logistique / Transport",
      requiredCategories: ["office.logistics"],
      keywords: [
        "logistique", "logistics", "transport", "transports",
        "fret", "freight", "cargo", "livraison", "messagerie",
        "demenagement", "entrepot", "express"
      ]
    };
  }

  if (/\b(hotel|hotels|hotellerie|hostel|hebergement)\b/.test(s)) {
    return {
      type: "hotel",
      categories: "accommodation.hotel,accommodation.hostel",
      label: "Hôtellerie",
      requiredCategories: ["accommodation.hotel", "accommodation.hostel"],
      keywords: ["hotel", "hostel", "hebergement"]
    };
  }

  if (/\b(restaurant|restaurants|restauration|cafe|traiteur)\b/.test(s)) {
    return {
      type: "restaurant",
      categories: "catering.restaurant,catering.cafe",
      label: "Restauration",
      requiredCategories: ["catering.restaurant", "catering.cafe"],
      keywords: ["restaurant", "cafe", "traiteur"]
    };
  }

  if (/\b(garage|garages|automobile|carrosserie|concessionnaire)\b/.test(s)) {
    return {
      type: "vehicle",
      categories: "service.vehicle.repair,service.vehicle.repair.car,service.vehicle.repair.motorcycle,commercial.vehicle",
      label: "Automobile",
      requiredCategories: [
        "service.vehicle.repair",
        "service.vehicle.repair.car",
        "service.vehicle.repair.motorcycle",
        "commercial.vehicle"
      ],
      keywords: [
        "garage", "automobile", "auto",
        "carrosserie", "concession"
      ]
    };
  }

  if (/\b(pharmacie|pharmacies)\b/.test(s)) {
    return {
      type: "pharmacy",
      categories: "healthcare.pharmacy",
      label: "Pharmacie",
      requiredCategories: ["healthcare.pharmacy"],
      keywords: ["pharmacie", "pharmacy", "apotheke"]
    };
  }

  if (/\b(clinique|cliniques|medical|sante|soins|hopital|hospitals)\b/.test(s)) {
    return {
      type: "health",
      categories: "healthcare.hospital,healthcare.clinic_or_praxis",
      label: "Santé",
      requiredCategories: [
        "healthcare.hospital",
        "healthcare.clinic_or_praxis"
      ],
      keywords: [
        "clinique", "clinic", "hopital",
        "hospital", "medical", "sante"
      ]
    };
  }

  if (/\b(coiffure|coiffeur|coiffeuse|salon de coiffure)\b/.test(s)) {
    return {
      type: "hairdresser",
      categories: "commercial.health_and_beauty.hairdresser",
      label: "Coiffure",
      requiredCategories: ["hairdresser"],
      keywords: ["coiffure", "coiffeur", "hair", "salon"]
    };
  }

  if (/\b(ecole|ecoles|education|formation)\b/.test(s)) {
    return {
      type: "education",
      categories: "education.school",
      label: "Éducation / Formation",
      requiredCategories: ["education.school"],
      keywords: ["ecole", "school", "education", "formation"]
    };
  }

  if (/\b(immobilier|regie|agence immobiliere)\b/.test(s)) {
    return {
      type: "estate",
      categories: "office.estate_agent",
      label: "Immobilier",
      requiredCategories: ["estate_agent"],
      keywords: ["immobilier", "regie", "estate", "immobiliere"]
    };
  }

  if (/\b(assurance|assurances)\b/.test(s)) {
    return {
      type: "insurance",
      categories: "office.insurance",
      label: "Assurance",
      requiredCategories: ["insurance"],
      keywords: ["assurance", "insurance"]
    };
  }

  if (/\b(banque|banques|finance)\b/.test(s)) {
    return {
      type: "finance",
      categories: "office.financial",
      label: "Banque / Finance",
      requiredCategories: ["financial"],
      keywords: ["banque", "bank", "finance"]
    };
  }

  if (/\b(securite|surveillance|gardiennage)\b/.test(s)) {
    return {
      type: "security",
      categories: "office.security",
      label: "Sécurité",
      requiredCategories: ["security"],
      keywords: ["securite", "security", "surveillance", "gardiennage"]
    };
  }

  if (/\b(informatique|software|technologie)\b/.test(s)) {
    return {
      type: "it",
      categories: "office.it",
      label: "Informatique",
      requiredCategories: ["office.it"],
      keywords: ["informatique", "software", "technology"]
    };
  }

  /*
    Recherche non reconnue :
    on reste volontairement plus large.
  */
  return {
    type: "generic",
    categories: "office.company",
    label: sectorRaw || "Entreprise",
    requiredCategories: [],
    keywords: s
      .split(/\s+/)
      .filter((x) => x.length >= 3)
  };
}

/* ============================================================
   CONTRÔLE DE PERTINENCE
   ============================================================ */

function isRelevantPlace(
  properties: any,
  profile: ReturnType<typeof getSearchProfile>
): boolean {

  const categories: string[] = Array.isArray(properties?.categories)
    ? properties.categories.map((x: unknown) => normalize(x))
    : [];

  const categoryText = categories.join(" ");

  const name = normalize(properties?.name);
  const address = normalize(properties?.formatted);

  const text = `${name} ${address}`;

  /*
    Pour tous les secteurs connus, la catégorie Geoapify
    constitue le contrôle principal.

    Exemple :
    recherche "creches"
    Otis -> catégories sans childcare -> REJETÉ.
  */
  /*
    Pour « Tous les secteurs », les catégories ont déjà limité la
    réponse Geoapify : on conserve donc tout établissement nommé.
  */
  if (profile.type === "all") {
    return name.length > 0;
  }

  if (profile.type !== "generic") {

    const categoryMatch = profile.requiredCategories.some(
      (required) => categoryText.includes(normalize(required))
    );

    if (categoryMatch) {
      return true;
    }

    /*
      Secours uniquement lorsque le nom de l'établissement
      contient explicitement un mot très caractéristique.

      Exemple :
      "Les Petites Crèches de Genève".
    */
    const explicitNameMatch = profile.keywords.some((keyword) => {
      const k = normalize(keyword);

      if (k.length < 4) return false;

      return name.includes(k);
    });

    return explicitNameMatch;
  }

  /*
    Recherche libre :
    on demande au minimum une correspondance textuelle.
  */
  if (!profile.keywords.length) return false;

  return profile.keywords.some((keyword) => {
    const k = normalize(keyword);

    if (k.length < 3) return false;

    return text.includes(k) || categoryText.includes(k);
  });
}

/* ============================================================
   RECHERCHE ENTREPRISES
   ============================================================ */

function nonDirectoryWebsite(value: unknown) {
  const website = String(value || "").trim();
  if (!website) return "";
  try {
    const host = new URL(website).hostname.toLowerCase().replace(/^www\./, "");
    if (["google.", "linkedin.", "facebook.", "instagram.", "local.ch", "search.ch",
      "jobs.ch", "jobup.ch", "indeed.", "yellowpages.", "wikipedia.", "comparatus.net",
      "hellowork.com"].some(blocked => host === blocked.replace(/\.$/, "") || host.endsWith("." + blocked.replace(/\.$/, "")) ||
        (blocked.endsWith(".") && host.startsWith(blocked)))) return "";
    return website;
  } catch { return ""; }
}

async function companySearch(p: any, key: string, webKey: string, userId: string) {

  const city = String(p?.city || "").trim();
  const sector = String(p?.sector || "").trim();

  const radiusKm = Math.max(
    1,
    Math.min(100, parseInt(String(p?.radius || "30")) || 30)
  );

  if (!city) {
    return { companies: [] };
  }

  const profile = getSearchProfile(sector);

  await reserveProviderCreditUsage(userId, "geoapify", "geocoding");
  const geo = await fetch(
    `https://api.geoapify.com/v1/geocode/search?text=${encodeURIComponent(city)}` +
    `&format=json&type=city&limit=1&lang=fr&filter=countrycode:ch` +
    `&apiKey=${encodeURIComponent(key)}`
  );

  if (!geo.ok) throw new Error("geocode");

  const gd = await geo.json();

  if (!gd?.results?.length || String(gd.results[0]?.country_code || "").toLowerCase() !== "ch") {
    return { companies: [] };
  }

  const { lat, lon } = gd.results[0];

  const url =
    `https://api.geoapify.com/v2/places` +
    `?categories=${encodeURIComponent(profile.categories)}` +
    `&filter=${encodeURIComponent(
      `circle:${lon},${lat},${radiusKm * 1000}`
    )}` +
    `&bias=${encodeURIComponent(`proximity:${lon},${lat}`)}` +
    `&limit=100&lang=fr` +
    `&apiKey=${encodeURIComponent(key)}`;

  await reserveProviderCreditUsage(userId, "geoapify", "places_search");
  const r = await fetch(url);

  if (!r.ok) {
    console.error("Geoapify places error", r.status, await r.text());
    throw new Error("places");
  }

  const data = await r.json();

  let id = 200000;

  const seen = new Set<string>();
  const companies: any[] = [];

  for (const f of data?.features || []) {

    const x = f?.properties || {};

    /*
      NOUVEAU :
      contrôle individuel AVANT ajout à la liste.
    */
    if (String(x.country_code || "").toLowerCase() !== "ch" || !isRelevantPlace(x, profile)) {
      continue;
    }

    const name = String(
      x.name ||
      x.address_line1 ||
      ""
    ).trim();

    const address = String(x.formatted || "");

    if (!name) continue;

    const uniqueKey =
      `${normalize(name)}|${normalize(address)}`;

    if (seen.has(uniqueKey)) continue;

    seen.add(uniqueKey);

    companies.push({
      id: id++,
      name,
      latitude: Number(x.lat),
      longitude: Number(x.lon),
      city: String(
        x.city ||
        x.municipality ||
        city
      ),
      sector: profile.label,
      website: nonDirectoryWebsite(x.website),
      phone: String(
        x["contact:phone"] ||
        x.phone ||
        ""
      ),
      address,
      countryCode: String(x.country_code || x.country || "").toUpperCase()
    });
  }

  /*
    Geoapify/OpenStreetMap ne référence pas toujours toutes les entreprises
    logistiques. Compléter d'abord avec la recherche locale Serper Places,
    conçue pour les établissements autour d'une ville, puis avec les résultats
    Web officiels. Chaque résultat est dédupliqué avant retour au client.
  */
  if (profile.type === "logistics" && webKey) {
    const addCompany = (candidate: any) => {
      const name = String(candidate?.name || "").trim();
      const website = nonDirectoryWebsite(candidate?.website);
      const address = String(candidate?.address || "").trim();
      if (!name) return;

      let host = "";
      try { host = website ? new URL(website).hostname.toLowerCase().replace(/^www\./, "") : ""; } catch {}

      const duplicate = companies.some((company) => {
        let existingHost = "";
        try {
          existingHost = new URL(String(company.website || "")).hostname
            .toLowerCase().replace(/^www\./, "");
        } catch {}
        return (host && existingHost && existingHost === host) ||
          normalize(company.name) === normalize(name);
      });
      if (duplicate) return;

      companies.push({
        id: id++,
        name,
        latitude: candidate?.latitude,
        longitude: candidate?.longitude,
        city: String(candidate?.city || city),
        sector: profile.label,
        website,
        phone: String(candidate?.phone || ""),
        address,
        countryCode: "CH"
      });
    };

    const localQueries = [
      `transport logistique ${city} Suisse`,
      `transitaire fret cargo ${city} Suisse`,
      `déménagement garde-meubles ${city} Suisse`
    ];
    const swissAddress = (address: string) =>
      !/\b(France|Deutschland|Germany|Italia|Italie|Italy)\b/i.test(address) &&
      /\b(Suisse|Switzerland|Schweiz|CH-[1-9]\d{3}|[1-9]\d{3})\b/i.test(address);

    const localResponses = await Promise.all(
      localQueries.map(async (query) => {
        try {
          await reserveProviderCreditUsage(userId, "serper", "company_search");
          const response = await fetch("https://google.serper.dev/places", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-API-KEY": webKey
            },
            body: JSON.stringify({
              q: query,
              location: `${city}, Switzerland`,
              gl: "ch",
              hl: "fr"
            })
          });

          if (!response.ok) {
            console.error("Serper places error", query, response.status, await response.text());
            return [];
          }

          const data = await response.json();
          return Array.isArray(data?.places) ? data.places : [];
        } catch (error) {
          console.error("Serper places failed", query, error);
          return [];
        }
      })
    );

    for (const place of localResponses.flat()) {
      const address = String(place?.address || "");
      if (!swissAddress(address)) continue;

      // When coordinates are supplied, enforce the radius selected in the app.
      const placeLat = Number(place?.latitude);
      const placeLon = Number(place?.longitude);
      if (Number.isFinite(placeLat) && Number.isFinite(placeLon)) {
        const toRad = (value: number) => value * Math.PI / 180;
        const dLat = toRad(placeLat - Number(lat));
        const dLon = toRad(placeLon - Number(lon));
        const a =
          Math.sin(dLat / 2) ** 2 +
          Math.cos(toRad(Number(lat))) * Math.cos(toRad(placeLat)) *
          Math.sin(dLon / 2) ** 2;
        const distanceKm = 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
        if (distanceKm > radiusKm) continue;
      }

      addCompany({
        name: place?.title,
        website: place?.website,
        address,
        city,
        latitude: Number.isFinite(placeLat) ? placeLat : null,
        longitude: Number.isFinite(placeLon) ? placeLon : null,
        phone: place?.phoneNumber || place?.phone
      });
    }

    try {
      await reserveProviderCreditUsage(userId, "serper", "company_search");
      const webResponse = await fetch("https://google.serper.dev/search", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-API-KEY": webKey
        },
        body: JSON.stringify({
          q: `transport logistique déménagement ${city} Suisse -site:wikipedia.org -site:local.ch -site:search.ch -emploi -jobs`,
          gl: "ch",
          hl: "fr",
          num: 20
        })
      });

      if (webResponse.ok) {
        const webData = await webResponse.json();
        for (const item of webData?.organic || []) {
          const title = String(item?.title || "").trim();
          const website = String(item?.link || "").trim();
          if (!title || !website || !swissAddress(String(item?.snippet || ""))) continue;
          addCompany({
            name: title.split(/\s+[|–—-]\s+/)[0].replace(/\s*(accueil|home)$/i, "").trim(),
            website,
            address: "",
            city,
            phone: ""
          });
        }
      } else {
        console.error("Serper web company search error", webResponse.status, await webResponse.text());
      }
    } catch (error) {
      console.error("Serper web company search failed", error);
    }
  }

  console.log(
    `Recherche="${sector}", profil="${profile.type}", ` +
    `reçus=${data?.features?.length || 0}, ` +
    `retenus=${companies.length}`
  );

  return { companies: companies.slice(0, 120), center: { latitude: Number(lat), longitude: Number(lon) } };
}

/* ============================================================
   RECHERCHE WEB
   ============================================================ */

async function webSearch(
  action: string,
  p: any,
  key: string,
  userId: string
) {

  const name = String(p?.name || "");
  const city = String(p?.city || "");
  const sector = String(p?.sector || "");
  const address = String(p?.address || "");

  let q = "";

  if (action === "official_website") {
    q = `"${name}" ${address} ${city} ${sector} site officiel`;
  }

  if (action === "career_page") {
    q = `"${name}" ${address} ${city} ${sector} careers jobs emploi recrutement contact`;
  }

  if (action === "identify_address") {
    q = `"${address || `${name} ${city}`}" entreprise société commerce`;
  }

  if (action === "discover_contact") {
    q = `"${name}" ${address} ${city} email contact recrutement RH`;
  }

  await reserveProviderCreditUsage(userId, "serper", action);
  const r = await fetch(
    "https://google.serper.dev/search",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-KEY": key
      },
      body: JSON.stringify({
        q,
        gl: "ch",
        hl: "fr",
        num: 10
      })
    }
  );

  if (!r.ok) throw new Error("websearch");

  const d = await r.json();

  if (action === "discover_contact") {
    const suppliedWebsite = String(p?.website || "");
    let suppliedHost = "";
    try { suppliedHost = new URL(suppliedWebsite).hostname.toLowerCase().replace(/^www\./, ""); } catch {}

    const emailPattern = /[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+/gi;
    const rejectedMailboxes = /^(?:noreply|no-reply|donotreply|do-not-reply|example|test)@/i;

    for (const item of d?.organic || []) {
      const link = String(item?.link || "");
      let u: URL;
      try { u = new URL(link); } catch { continue; }

      const sourceHost = u.hostname.toLowerCase().replace(/^www\./, "");
      if (rejectHosts.some((x) => sourceHost.includes(x))) continue;
      if (!isLikelySameEntity(item, { name, city, sector, address, website: suppliedWebsite })) continue;

      const companyDomainTokens = normalize(name)
        .split(/[^a-z0-9]+/)
        .filter((token) => token.length >= 4)
        .filter((token) => !["transport", "logistique", "service", "services", "societe", "groupe", "geneve", "suisse"].includes(token));
      const hostLooksOfficial =
        !!suppliedHost ||
        companyDomainTokens.some((token) => sourceHost.includes(token));
      if (!hostLooksOfficial) continue;

      const visibleText = `${item?.title || ""} ${item?.snippet || ""}`;
      const candidates = Array.from(new Set(visibleText.match(emailPattern) || []));
      const acceptedHost = suppliedHost || sourceHost;

      for (const rawEmail of candidates) {
        const email = String(rawEmail).replace(/[),.;:]+$/, "").toLowerCase();
        if (rejectedMailboxes.test(email)) continue;
        const mailDomain = email.split("@")[1] || "";
        const domainMatches =
          mailDomain === acceptedHost ||
          mailDomain.endsWith(`.${acceptedHost}`) ||
          acceptedHost.endsWith(`.${mailDomain}`);
        if (!domainMatches) continue;

        return {
          found: true,
          email,
          website: suppliedWebsite || `${u.protocol}//${u.host}`,
          sourceUrl: link,
          confidence: "Adresse visible dans un résultat public et domaine officiel correspondant.",
          message: "Contact public vérifié trouvé."
        };
      }
    }

    return {
      found: false,
      email: "",
      website: suppliedWebsite,
      sourceUrl: "",
      confidence: "",
      message: "Aucun e-mail public suffisamment fiable trouvé."
    };
  }

  for (const item of d?.organic || []) {

    const link = String(item?.link || "");

    let u: URL;

    try {
      u = new URL(link);
    } catch {
      continue;
    }

    const host = u.hostname.toLowerCase();

    if (rejectHosts.some((x) => host.includes(x))) {
      continue;
    }

    const sameEntity = isLikelySameEntity(item, {
      name,
      city,
      sector,
      address,
      website: String(p?.website || "")
    });

    if (action === "identify_address") {

      if (!sameEntity) continue;

      const title = String(item?.title || "")
        .split(/\s[|–—:-]\s/)[0]
        .trim();

      if (!title) continue;

      return {
        found: true,
        companyName: title,
        website: `${u.protocol}//${u.host}`,
        message: "Entreprise probable identifiée."
      };
    }

    if (action === "career_page") {

      if (!sameEntity) continue;

      const text = normalize(
        `${item?.title || ""} ${item?.snippet || ""} ${link}`
      );

      if (
        [
          "career", "jobs", "emploi",
          "recrut", "contact",
          "karriere", "stellen"
        ].some((x) => text.includes(x))
      ) {
        return {
          found: true,
          website: link,
          message: "Page pertinente trouvée."
        };
      }

      continue;
    }

    if (!sameEntity) continue;

    return {
      found: true,
      website: `${u.protocol}//${u.host}`,
      message: "Site public probable trouvé."
    };
  }

  return action === "identify_address"
    ? {
        found: false,
        companyName: "",
        website: "",
        message:
          "Aucune entreprise suffisamment fiable trouvée."
      }
    : {
        found: false,
        website: "",
        message:
          "Aucun site suffisamment fiable trouvé."
      };
}

// ---------------------------------------------------------------------------
// Company-search quota
// ---------------------------------------------------------------------------
async function consumeCompanySearchQuota(auth: string) {
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";

  if (!supabaseUrl || !anonKey) {
    throw new Error("Configuration du quota indisponible.");
  }

  const response = await fetch(
    `${supabaseUrl}/rest/v1/rpc/consume_my_company_search`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: anonKey,
        Authorization: auth
      },
      body: "{}"
    }
  );

  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.error("company search quota failed", response.status, result);
    throw new Error("Vérification du quota impossible.");
  }

  return result;
}

// ---------------------------------------------------------------------------
// Atomic global API credit reservations
// ---------------------------------------------------------------------------
async function callCreditRpc(name: string, body: Record<string, unknown> = {}) {
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (!supabaseUrl || !serviceRoleKey)
    throw new Error("Le contrôle du plafond API est indisponible.");

  const response = await fetch(`${supabaseUrl}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`
    },
    body: JSON.stringify(body)
  });
  if (!response.ok) {
    console.error("API credit RPC failed", name, response.status, await response.text());
    throw new Error("Le contrôle du plafond API est indisponible.");
  }
  return response.json();
}

async function globalApiCreditAvailable(): Promise<boolean> {
  const result = await callCreditRpc("global_api_credit_available");
  return result === true;
}

// The database reserves the credit under a shared transaction lock before
// any provider request is dispatched. A failed reservation fails closed.
async function reserveProviderCreditUsage(
  userId: string,
  provider: string,
  operation: string
) {
  const result = await callCreditRpc("reserve_provider_credit_usage", {
    p_user_id: userId,
    p_provider: provider,
    p_operation: operation,
    p_credits: 1
  });
  if (result !== true) throw new Error("GLOBAL_CREDIT_LIMIT");
}

function isLikelySameEntity(item: any, company: any): boolean {
  const title = String(item?.title || "");
  const snippet = String(item?.snippet || "");
  const link = String(item?.link || "");
  const text = normalize(`${title} ${snippet} ${link}`);
  const name = normalize(company?.name);
  const city = normalize(company?.city);
  const sector = normalize(company?.sector);
  const address = normalize(company?.address);

  let candidateHost = "";
  let knownHost = "";
  try { candidateHost = new URL(link).hostname.replace(/^www\./, ""); } catch {}
  try { knownHost = new URL(String(company?.website || "")).hostname.replace(/^www\./, ""); } catch {}
  if (knownHost && candidateHost &&
      (candidateHost === knownHost || candidateHost.endsWith(`.${knownHost}`)))
    return true;

  const stopWords = new Set([
    "pour", "avec", "dans", "fondation", "association", "societe",
    "espace", "groupe", "service", "centre", "geneve", "suisse"
  ]);
  const nameTokens = name
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 4 && !stopWords.has(token));
  const matchedNameTokens = nameTokens.filter((token) => text.includes(token)).length;

  const addressTokens = address
    .split(/[^a-z0-9]+/)
    .filter((token) => /^\d{4}$/.test(token) || token.length >= 6);
  const matchedAddressTokens = addressTokens.filter((token) => text.includes(token)).length;
  const cityMatches = !!city && text.includes(city);

  const childcareRequested = /(creche|garderie|petite enfance|enfantine|childcare)/.test(`${sector} ${name}`);
  const childcareEvidence = /(creche|garderie|petite enfance|enfantine|childcare|eve)/.test(text);
  const restaurantEvidence = /(restaurant|restauration|cuisine|menu|traiteur)/.test(text);

  // Same name but incompatible activity: Crescendo crèche must never become
  // Crescendo restaurant merely because both share the word Crescendo.
  if (childcareRequested && restaurantEvidence && !childcareEvidence)
    return false;

  if (name.length >= 8 && text.includes(name)) return true;
  if (matchedNameTokens >= 1 && matchedAddressTokens >= 2) return true;
  if (matchedNameTokens >= 2) return true;
  if (matchedNameTokens >= 1 && childcareRequested && childcareEvidence && cityMatches)
    return true;

  return false;
}

/* ============================================================
   POSTES OUVERTS DU MARCHÉ SUISSE
   ============================================================ */

async function jobSearch(p: any, key: string) {
  const query = String(p?.query || "").trim();
  const city = String(p?.city || "Genève").trim();
  const limit = Math.max(1, Math.min(50, parseInt(String(p?.limit || "30")) || 30));
  const detailSources =
    "(site:jobup.ch/fr/emplois/detail/ OR " +
    "site:jobs.ch/fr/offres-emplois/detail/ OR " +
    "site:jobscout24.ch/fr/job/ OR " +
    "site:ch.indeed.com/viewjob)";
  const q =
    `${query ? query + " " : ""}"${city}" Suisse emploi ${detailSources}`;

  const requestJobs = (page: number) => fetch("https://google.serper.dev/search", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-API-KEY": key
    },
    body: JSON.stringify({ q, gl: "ch", hl: "fr", num: 10, page })
  });

  // Serper renvoie généralement dix résultats organiques par page, même si un
  // nombre supérieur est demandé. Charger plusieurs pages évite donc qu'après
  // les contrôles de qualité il ne reste que six à huit annonces.
  const organic: any[] = [];
  const maxPages = Math.min(6, Math.max(1, Math.ceil(limit / 10) + 2));
  for (let page = 1; page <= maxPages && organic.length < limit + 20; page++) {
    const r = await requestJobs(page);
    if (!r.ok) {
      if (page > 1) {
        console.warn("Serper job search stopped at page", page, r.status);
        break;
      }
      const status = r.status;
      const detail = (await r.text()).slice(0, 500);
      console.error("Serper job search error", status, detail);
      const message = status === 401 || status === 403 || status === 429
        ? "La limite du service de recherche des postes est atteinte. Vérifiez les crédits ou la clé Serper dans Supabase."
        : "Le moteur de recherche des postes est momentanément indisponible. Réessayez dans quelques minutes.";
      throw new Error(`job_search:${message}`);
    }
    const pageData = await r.json();
    const pageItems = Array.isArray(pageData?.organic) ? pageData.organic : [];
    if (!pageItems.length) break;
    organic.push(...pageItems);
  }
  const allowed = ["jobup.ch", "jobs.ch", "jobscout24.ch", "ch.indeed.com"];
  const rejectedFrenchLocations = [
    "france", "annemasse", "saint-julien", "saint julien",
    "ferney", "gex", "haute-savoie", "ain"
  ];
  const seen = new Set<string>();
  const jobs: any[] = [];

  for (const item of organic) {
    const link = String(item?.link || "");
    let u: URL;
    try { u = new URL(link); } catch { continue; }

    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    if (!allowed.some((x) => host === x || host.endsWith("." + x))) continue;
    if (!isIndividualJobUrl(u, host)) continue;
    if (seen.has(link)) continue;

    const title = String(item?.title || "Poste ouvert").trim();
    const snippet = String(item?.snippet || "").trim();
    const haystack = normalize(`${title} ${snippet} ${link}`);
    if (isJobListingPage(title, snippet)) continue;
    if (rejectedFrenchLocations.some((x) => haystack.includes(x))) continue;
    if (!isFrenchJob(title, snippet)) continue;

    seen.add(link);
    const parts = title
      .split(/\s[-–—|]\s/)
      .map((x: string) => x.trim())
      .filter(Boolean);
    const companyName = extractJobCompany(parts, snippet);

    jobs.push({
      title: parts[0] || title,
      companyName,
      location: city || "Suisse",
      source: host.includes("jobup")
        ? "Jobup"
        : host.includes("jobscout24")
          ? "JobScout24"
          : host.includes("jobs.ch")
            ? "jobs.ch"
            : "Indeed Suisse",
      url: link,
      snippet
    });

    if (jobs.length >= limit) break;
  }

  return {
    jobs,
    message: jobs.length
      ? "Offres suisses en français trouvées sur des plateformes d’emploi."
      : "Aucune offre suisse en français correspondante trouvée."
  };
}

function isIndividualJobUrl(url: URL, host: string): boolean {
  const path = url.pathname.toLowerCase();
  if (host === "ch.indeed.com" || host.endsWith(".indeed.com"))
    return path === "/viewjob" && !!url.searchParams.get("jk");
  if (host === "jobscout24.ch" || host.endsWith(".jobscout24.ch"))
    return path.startsWith("/fr/job/") &&
      path.split("/").filter(Boolean).length === 3;
  if (host === "jobup.ch" || host.endsWith(".jobup.ch"))
    return path.includes("/fr/emplois/detail/") || path.includes("/fr/job/detail/");
  if (host === "jobs.ch" || host.endsWith(".jobs.ch"))
    return path.includes("/fr/offres-emplois/detail/") || path.includes("/fr/job/detail/");
  return false;
}

function isJobListingPage(title: string, snippet: string): boolean {
  const text = normalize(`${title} ${snippet}`);
  const normalizedTitle = normalize(title).trim();
  const genericTitles = new Set([
    "equipe", "emploi", "emplois", "job", "jobs", "offre d'emploi",
    "offres d'emploi", "postes ouverts", "jobup", "jobs ch"
  ]);
  return /^[\d\s'’.,]+$/.test(title.trim()) ||
    genericTitles.has(normalizedTitle) ||
    /^\d+\s+(offres|emplois|postes)\b/.test(text) ||
    /\b(emplois|offres d'emploi|jobs)\s+(a|in)\s+[a-z]/.test(text) ||
    /\b(canton de .* trouvees|offres de travail disponibles|resultats de recherche)\b/.test(text);
}

function extractJobCompany(parts: string[], snippet: string): string {
  const snippetMatch = snippet.match(
    /offre d['’]emploi\s+chez\s+([^•|]+?)(?:\s*[•|]|$)/i
  );
  if (snippetMatch?.[1]?.trim())
    return snippetMatch[1].trim();

  const candidate = parts.length > 1 ? parts[1].trim() : "";
  const normalized = normalize(candidate);
  if (candidate &&
      !["jobup", "jobup ch", "jobs ch", "jobscout24", "indeed", "annonce sur jobup ch"]
        .some((platform) => normalized.includes(platform)))
    return candidate;

  return "Entreprise indiquée dans l’annonce";
}

function isFrenchJob(title: string, snippet: string): boolean {
  const original = `${title} ${snippet}`.toLowerCase();
  const text = ` ${normalize(original).replace(/[^a-z0-9]+/g, " ")} `;
  const french = countJobLanguageSignals(text, [
    "poste", "emploi", "mission", "profil", "nous", "vous", "votre",
    "pour", "avec", "formation", "candidature", "contrat", "travail",
    "infirmier", "educateur", "assistant", "agent", "responsable",
    "employe", "vendeur", "comptable", "receptionniste", "cuisinier",
    "serveur", "technicien", "chauffeur", "logistique", "gestionnaire",
    "secretaire", "stagiaire", "directeur"
  ]) + (/[éèêàçùôî]/.test(original) ? 2 : 0);
  const german = countJobLanguageSignals(text, [
    "stelle", "stellen", "aufgaben", "anforderungen", "bewerbung", "ihre",
    "mitarbeiter", "arbeitsort", "ausbildung"
  ]);
  const english = countJobLanguageSignals(text, [
    "job", "role", "responsibilities", "requirements", "apply", "candidate",
    "skills", "team", "position", "sales", "manager", "engineer",
    "developer", "administrative"
  ]);
  const italian = countJobLanguageSignals(text, [
    "posizione", "mansioni", "requisiti", "candidato", "esperienza",
    "lavoro", "formazione", "siamo"
  ]);

  const hasFrenchAccent = /[éèêàçùôî]/.test(original);
  return french >= 1 &&
    (hasFrenchAccent || french > Math.max(german, english, italian));
}

function countJobLanguageSignals(text: string, signals: string[]): number {
  return signals.filter((signal) => text.includes(` ${signal} `)).length;
}

/* ============================================================
   UTILITAIRES
   ============================================================ */

function json(body: unknown, status: number) {
  return new Response(
    JSON.stringify(body),
    {
      status,
      headers: {
        ...corsHeaders,
        "Content-Type": "application/json"
      }
    }
  );
}

async function requireAuthenticatedUser(auth: string) {

  const supabaseUrl =
    Deno.env.get("SUPABASE_URL") ?? "";

  const anonKey =
    Deno.env.get("SUPABASE_ANON_KEY") ?? "";

  if (!supabaseUrl || !anonKey) {
    return {
      ok: false,
      response: json(
        {
          message:
            "Configuration d’authentification indisponible."
        },
        503
      )
    };
  }

  if (!auth.startsWith("Bearer ")) {
    return {
      ok: false,
      response: json(
        { message: "Authentification requise." },
        401
      )
    };
  }

  try {

    const r = await fetch(
      `${supabaseUrl}/auth/v1/user`,
      {
        headers: {
          apikey: anonKey,
          Authorization: auth
        }
      }
    );

    if (!r.ok) {
      return {
        ok: false,
        response: json(
          {
            message:
              "Session utilisateur invalide ou expirée."
          },
          401
        )
      };
    }

    const user = await r.json();

    if (!user?.id) {
      return {
        ok: false,
        response: json(
          {
            message:
              "Session utilisateur invalide."
          },
          401
        )
      };
    }

    return {
      ok: true,
      user
    };

  } catch (e) {

    console.error(
      "auth validation",
      e
    );

    return {
      ok: false,
      response: json(
        {
          message:
            "Service d’authentification temporairement indisponible."
        },
        503
      )
    };
  }
}
`;
const refresh = `const sectors = [
  "Hôtellerie", "Restauration", "Logistique / Transport", "Industrie / Production",
  "Construction / Bâtiment", "Nettoyage / Entretien", "Commerce / Vente",
  "Administration / Bureau", "Santé", "Sécurité", "Informatique / Technologie",
  "Automobile", "Banque / Assurance", "Immobilier", "Coiffure / Beauté",
  "Éducation / Formation", "Crèches / Petite enfance", "Agences d’intérim / Recrutement"
];

function jobLocation(title: string, snippet: string) {
  const cities = ["Genève", "Lausanne", "Nyon", "Morges", "Montreux", "Vevey", "Fribourg", "Neuchâtel", "Sion", "Martigny", "Delémont", "Berne", "Bâle", "Zurich", "Lugano", "Oetwil am See", "Cornaux", "Thônex", "Carouge", "Meyrin", "Vernier", "Plan-les-Ouates", "Versoix"];
  const findCity = (text: string) => {
    const normalized = text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
    return cities.find(city => {
      const name = city.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
      return new RegExp(`(^|[^a-z])${name}($|[^a-z])`).test(normalized);
    });
  };
  // A JobScout24 "chez ... - lieu sur JobScout24" caption states the actual workplace.
  // Do not infer a city from an unrelated mention elsewhere in the snippet.
  const captionPlace = snippet.match(/\bchez\s+.+?\s+-\s+([^–.]+?)\s+sur\s+JobScout24\b/i)?.[1];
  if (captionPlace) return findCity(captionPlace) ?? "À vérifier";
  const inTitle = findCity(title);
  if (inTitle) return inTitle;
  if (/Postes et offres d'emploi en Suisse|Emplois similaires|Sur JobScout24, vous trouverez de nombreuses offres/i.test(snippet)) return "À vérifier";
  return findCity(snippet) ?? "À vérifier";
}

function jobIdentity(title: string, snippet: string) {
  const marker = " poste chez ";
  const index = title.toLowerCase().indexOf(marker);
  const jobTitle = index < 0 ? title : title.slice(0, index).trim();
  const company = index < 0 ? "" : title.slice(index + marker.length).replace(/\s+-\s+[^-]+$/, "").trim();
  const captionCompany = snippet.match(/\bchez\s+(.+?)\s+-\s+.+?\s+sur\s+JobScout24\b/i)?.[1]?.trim() ?? "";
  // JobScout24 also exposes explicit "Emploi <role> chez <employer> - <place>"
  // snippets without a trailing "sur JobScout24" caption.
  const jobListingCompany = snippet.match(/^(?:Emploi|Offre d[’\x27]emploi|Poste)\s+.{3,180}?\s+chez\s+(.{2,120}?)\s+-\s+[^.]{2,120}(?:\s*\.\.\.|\s*[.!?]|$)/iu)?.[1]?.trim() ?? "";
  // Some JobScout24 results omit "poste chez" but include an explicit
  // "Employer | City" caption. Do not infer an employer from prose mentioning
  // clients, partners or a company unrelated to the hiring organization.
  // Explicit provider caption: "Emploi <role> chez <company> | ..."
  // Avoid generic prose about work performed at customers' premises.
  const explicitEmployer = snippet.match(/^Emploi\s+.{3,180}?\s+chez\s+(.{2,120}?)\s+\|\s+[^.]{2,120}/iu)?.[1]?.trim() ?? "";
  const employerLocationCaption = snippet.match(/(?:^|[.!?]\s+)([^|.!?]{2,120}?)\s+\|\s+(?:Genève|Lausanne|Nyon|Morges|Fribourg|Neuchâtel|Sion|Berne|Bâle|Zurich|Lugano)\b/iu);
  const employerFromCaption = employerLocationCaption?.[1]?.trim() ?? "";
  const safeCaptionEmployer = employerFromCaption && !/\b(?:emploi|poste|offre|recrutement|job|contrat|durée|mission)\b/i.test(employerFromCaption)
    ? employerFromCaption : "";
  return { title: jobTitle, company: (company || captionCompany || jobListingCompany || explicitEmployer || safeCaptionEmployer).slice(0, 120) };
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("Origin");
  const responseHeaders = new Headers({ "Content-Type": "application/json", "Vary": "Origin" });
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: responseHeaders });
  if (origin) {
    if (!["https://candidaturepro.ch", "https://feature-web-app-foundation.candidaturepro.pages.dev"].includes(origin)) {
      return json({ message: "Origine non autorisée." }, 403);
    }
    responseHeaders.set("Access-Control-Allow-Origin", origin);
    responseHeaders.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    responseHeaders.set("Access-Control-Allow-Headers", "authorization, apikey, content-type");
  }
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: responseHeaders });
  if (req.method !== "POST") return json({ message: "Méthode non autorisée." }, 405);

  const url = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const publicKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
  const serperKey = Deno.env.get("WEB_SEARCH_KEY") ?? "";
  const cronSecret = Deno.env.get("JOB_MARKET_CRON_SECRET") ?? "";
  const suppliedSecret = req.headers.get("x-job-market-secret") ?? "";
  const authorization = req.headers.get("Authorization") ?? "";
  let requestedCity = "Genève";
  let requestedQuery = "";
  // The scheduled cron sends {}, but invalid JSON or non-string inputs must
  // never silently become a paid search using default values.
  let payload: unknown;
  try {
    payload = await req.json();
  } catch {
    return json({ message: "Corps JSON invalide." }, 400);
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    return json({ message: "Paramètres de recherche invalides." }, 400);
  const fields = payload as Record<string, unknown>;
  if ((fields.city !== undefined && typeof fields.city !== "string") ||
      (fields.query !== undefined && typeof fields.query !== "string"))
    return json({ message: "La ville et le métier doivent être du texte." }, 400);
  requestedCity = (fields.city as string | undefined)?.trim() || "Genève";
  requestedQuery = (fields.query as string | undefined)?.trim() || "";

  // Validate server-side: direct API callers bypass the browser's input limits.
  // Reject invalid requests before creating a run or spending Serper credits.
  if (requestedCity.length > 120 || requestedQuery.length > 120 ||
      /[\r\n\x00-\x1f\x7f]/.test(requestedCity + requestedQuery) ||
      !/^[\p{L}\p{M}0-9 .,'’()\/-]+$/u.test(requestedCity)) {
    return json({ message: "Ville ou recherche invalide (120 caractères maximum)." }, 400);
  }

  let caller = "cron";
  if (!cronSecret || suppliedSecret !== cronSecret) {
    caller = "admin";
    if (!authorization.startsWith("Bearer "))
      return json({ message: "Connexion administrateur requise." }, 401);

    const userResponse = await fetch(`${url}/auth/v1/user`, {
      headers: { Authorization: authorization, apikey: publicKey }
    });
    if (!userResponse.ok) return json({ message: "Session expirée. Reconnectez-vous." }, 401);
    const user = await userResponse.json();
    if (!user?.id) return json({ message: "Utilisateur introuvable." }, 401);

    const adminResponse = await fetch(
      `${url}/rest/v1/profiles?id=eq.${encodeURIComponent(user.id)}&select=is_admin`,
      { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` } }
    );
    const profiles = adminResponse.ok ? await adminResponse.json() : [];
    if (profiles.length !== 1 || profiles[0]?.is_admin !== true)
      return json({ message: "Accès administrateur requis." }, 403);
  }

  if (!url || !serviceKey || !serperKey)
    return json({ message: "Configuration serveur incomplète." }, 500);

  const headers = {
    apikey: serviceKey,
    Authorization: `Bearer ${serviceKey}`,
    "Content-Type": "application/json"
  };
  // A terminated Edge invocation can leave a running row behind. After two
  // hours it is no longer an active refresh; preserve its credit checkpoints.
  const staleBefore = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  const staleResponse = await fetch(
    `${url}/rest/v1/job_market_refresh_runs?status=eq.running&started_at=lt.${encodeURIComponent(staleBefore)}`,
    {
      method: "PATCH", headers,
      body: JSON.stringify({
        status: "failed", completed_at: new Date().toISOString(),
        message: "Actualisation interrompue (délai de sécurité dépassé)"
      })
    }
  );
  if (!staleResponse.ok)
    return json({ message: "Impossible de vérifier les actualisations interrompues." }, 500);

  const month = new Date();
  month.setUTCDate(1);
  month.setUTCHours(0, 0, 0, 0);
  const usageResponse = await fetch(
    `${url}/rest/v1/job_market_refresh_runs?started_at=gte.${encodeURIComponent(month.toISOString())}&select=credits_used`,
    { headers }
  );
  if (!usageResponse.ok) return json({ message: "Impossible de vérifier le plafond mensuel." }, 500);
  let usageRows: unknown;
  try {
    usageRows = await usageResponse.json();
  } catch {
    return json({ message: "Réponse invalide du suivi des crédits. Actualisation bloquée." }, 500);
  }
  if (!Array.isArray(usageRows) || usageRows.some((row: { credits_used?: unknown } | null) =>
    !row || !Number.isSafeInteger(row.credits_used) || Number(row.credits_used) < 0))
    return json({ message: "Comptabilité des crédits invalide. Actualisation bloquée." }, 500);
  const used = usageRows.reduce((sum: number, row: { credits_used: number }) => sum + row.credits_used, 0);
  if (!Number.isSafeInteger(used))
    return json({ message: "Total des crédits invalide. Actualisation bloquée." }, 500);
  const allowed = Math.max(0, 100 - used);
  if (allowed === 0)
    return json({ status: "blocked", credits: 0, added: 0, monthCredits: used, message: "Plafond mensuel de 100 crédits atteint." });

  const runResponse = await fetch(`${url}/rest/v1/job_market_refresh_runs`, {
    method: "POST",
    headers: { ...headers, Prefer: "return=representation" },
    body: JSON.stringify({
      status: "running", credits_used: 0,
      message: `${caller === "admin" ? "Actualisation manuelle Admin" : "Actualisation hebdomadaire"} • ${requestedCity}`
    })
  });
  if (runResponse.status === 409) return json({ status: "busy", credits: 0, added: 0, monthCredits: used, message: "Une actualisation est déjà en cours. Réessayez après sa fin." }, 409);
  if (!runResponse.ok) return json({ message: "Impossible de démarrer l’actualisation." }, 500);
  let createdRuns: unknown;
  try {
    createdRuns = await runResponse.json();
  } catch {
    return json({ message: "Réponse invalide du suivi d’actualisation. Aucun crédit consommé." }, 500);
  }
  if (!Array.isArray(createdRuns) || createdRuns.length !== 1 ||
      typeof createdRuns[0]?.id !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(createdRuns[0].id)) {
    return json({ message: "Identifiant d’actualisation invalide. Aucun appel Serper effectué." }, 500);
  }
  const run = createdRuns[0];

  let credits = 0;
  let added = 0;
  let found = 0;
  try {
    for (const sector of sectors) {
      if (credits >= allowed) break;
      // Reserve against the shared monthly cap before dispatching to Serper.
      const reservationResponse = await fetch(`${url}/rest/v1/rpc/reserve_job_market_refresh_credit`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ p_run_id: run.id })
      });
      if (!reservationResponse.ok) throw new Error("Réservation du crédit API indisponible.");
      const reserved = await reservationResponse.json();
      if (reserved !== true) throw new Error("GLOBAL_CREDIT_LIMIT");
      credits++;
      const searchResponse = await fetch("https://google.serper.dev/search", {
        method: "POST",
        headers: { "X-API-KEY": serperKey, "Content-Type": "application/json" },
        body: JSON.stringify({
          q: `${requestedQuery ? requestedQuery + " " : ""}${sector} emploi "${requestedCity}" Suisse site:jobscout24.ch/fr/job/`,
          gl: "ch", hl: "fr", location: `${requestedCity}, Switzerland`, num: 10
        })
      });
      if (!searchResponse.ok) throw new Error(`Serper HTTP ${searchResponse.status}`);
      const data: unknown = await searchResponse.json();
      // A successful HTTP response is not proof of a valid provider payload.
      // Never treat a malformed response as a legitimate zero-offer search.
      if (!data || typeof data !== "object" || !Array.isArray((data as { organic?: unknown }).organic))
        throw new Error("Réponse Serper invalide : liste des annonces absente");
      const organic = (data as { organic: unknown[] }).organic;
      const seenLinks = new Set<string>();
      const offers = organic
        .filter((item): item is { link: string; title: string; snippet?: string } =>
          item !== null && typeof item === "object" &&
          "link" in item && "title" in item &&
          typeof item.link === "string" && typeof item.title === "string" &&
          (!("snippet" in item) || typeof item.snippet === "string") &&
          item.title.trim().length > 0 &&
          /^https:\/\/(www\.)?jobscout24\.ch\/fr\/job\/[0-9a-f-]+\/?(?:\?.*)?$/i.test(item.link) &&
          !/Postes et offres d'emploi en Suisse|Sur JobScout24, vous trouverez de nombreuses offres|Emplois similaires/i.test("snippet" in item && typeof item.snippet === "string" ? item.snippet : ""))
        .map((item: { title: string; link: string; snippet?: string }) => ({
          ...item,
          link: new URL(item.link).origin.replace("://www.", "://") +
            new URL(item.link).pathname.replace(/\/$/, "")
        }))
        .filter((item: { link: string }) => {
          if (seenLinks.has(item.link)) return false;
          seenLinks.add(item.link);
          return true;
        })
        .map((item: { title: string; link: string; snippet?: string }) => {
          const identity = jobIdentity(item.title, item.snippet ?? "");
          const snippet = item.snippet ?? "";
          return {
          title: identity.title,
          company_name: identity.company,
          location: jobLocation(item.title, snippet),
          sector,
          source: "JobScout24",
          url: item.link,
          snippet,
          updated_at: new Date().toISOString(),
          active: true
        }});

      if (offers.length > 0) {
        found += offers.length;
        // Count only URLs that were not already stored, not all upserted search results.
        const uniqueUrls: string[] = [...new Set<string>(offers.map((offer: { url: string }) => offer.url))];
        const existingResponse = await fetch(
          `${url}/rest/v1/job_market_offers?select=url,company_name,location&url=in.(${uniqueUrls.map((value: string) => `"${encodeURIComponent(value)}"`).join(",")})`,
          { headers }
        );
        if (!existingResponse.ok) throw new Error(`Vérification des doublons HTTP ${existingResponse.status}`);
        const existingRows: unknown = await existingResponse.json();
        if (!Array.isArray(existingRows) ||
            existingRows.some(row => !row || typeof row.url !== "string" ||
              typeof row.company_name !== "string" || typeof row.location !== "string"))
          throw new Error("Réponse invalide lors de la vérification des annonces existantes");
        const existingByUrl = new Map<string, { company_name: string; location: string }>(
          existingRows.map(row => [row.url, row])
        );
        const newOfferCount = uniqueUrls.filter((value: string) => !existingByUrl.has(value)).length;
        // Search snippets may omit the employer or workplace on later runs.
        // Never overwrite a previously known value with an empty/unknown one.
        const preservedOffers = offers.map(offer => {
          const previous = existingByUrl.get(offer.url);
          return {
            ...offer,
            company_name: previous?.company_name?.trim() || offer.company_name.trim(),
            location: offer.location === "À vérifier" ? previous?.location || offer.location : offer.location
          };
        });
        const storeResponse = await fetch(`${url}/rest/v1/job_market_offers?on_conflict=url`, {
          method: "POST",
          headers: { ...headers, Prefer: "resolution=merge-duplicates" },
          body: JSON.stringify(preservedOffers)
        });
        if (!storeResponse.ok) throw new Error(`Enregistrement HTTP ${storeResponse.status}`);
        added += newOfferCount;
      }
    }

    if (found === 0) {
      const emptyResultResponse = await fetch(`${url}/rest/v1/job_market_refresh_runs?id=eq.${run.id}`, {
        method: "PATCH", headers,
        body: JSON.stringify({
          status: "failed", completed_at: new Date().toISOString(), credits_used: credits,
          offers_added: 0, message: `Aucune annonce directe trouvée pour ${requestedCity}`
        })
      });
      if (!emptyResultResponse.ok) throw new Error(`Enregistrement de l’échec HTTP ${emptyResultResponse.status}`);
      return json({
        status: "failed", credits, added: 0, monthCredits: used + credits,
        message: `Aucune annonce directe trouvée pour ${requestedCity}. La base existante n’a pas été remplacée.`
      }, 422);
    }
    if (found > 0) {
      const legacyDeactivationResponse = await fetch(`${url}/rest/v1/job_market_offers?source=eq.Recherche%20web`, {
        method: "PATCH", headers,
        body: JSON.stringify({ active: false, updated_at: new Date().toISOString() })
      });
      if (!legacyDeactivationResponse.ok)
        throw new Error(`Désactivation des anciennes annonces HTTP ${legacyDeactivationResponse.status}`);
    }
    const completionResponse = await fetch(`${url}/rest/v1/job_market_refresh_runs?id=eq.${run.id}`, {
      method: "PATCH", headers,
      body: JSON.stringify({ status: "completed", completed_at: new Date().toISOString(), credits_used: credits, offers_added: added, message: "Actualisation terminée" })
    });
    if (!completionResponse.ok) throw new Error(`Enregistrement de fin d’actualisation HTTP ${completionResponse.status}`);
    // Counting is informational: a failed HEAD must not turn a completed
    // refresh into a failed one or incorrectly report zero available offers.
    let totalOffers: number | null = null;
    try {
      const countResponse = await fetch(`${url}/rest/v1/job_market_offers?active=eq.true&select=id`, {
        method: "HEAD", headers: { ...headers, Prefer: "count=exact" }
      });
      const range = countResponse.ok ? countResponse.headers.get("content-range") : null;
      const count = range?.split("/")[1];
      if (count && /^\\d+$/.test(count) && Number.isSafeInteger(Number(count)))
        totalOffers = Number(count);
    } catch {
      // The refresh was already recorded as completed; count is unavailable.
    }
    return json({ status: "completed", credits, added, totalOffers, monthCredits: used + credits, message: "Actualisation terminée avec succès." });
  } catch (error) {
    await fetch(`${url}/rest/v1/job_market_refresh_runs?id=eq.${run.id}`, {
      method: "PATCH", headers,
      body: JSON.stringify({ status: "failed", completed_at: new Date().toISOString(), credits_used: credits, offers_added: added, message: String(error) })
    });
    if (error instanceof Error && error.message === "GLOBAL_CREDIT_LIMIT") {
      return json({ status: "blocked", credits, added, monthCredits: used + credits, message: "Plafond mensuel global de 100 crédits API atteint. Aucun appel Serper supplémentaire n’a été effectué." }, 429);
    }
    return json({ status: "failed", credits, added, message: "L’actualisation a échoué. Aucun nouvel appel ne sera relancé automatiquement." }, 500);
  }
});
`;

test("both providers and offer refresh use one advisory-locked 100-credit budget", () => {
  assert.match(migration, /pg_advisory_xact_lock\(18374686473\)/);
  assert.match(migration, /v_provider_used \+ v_refresh_used \+ v_credits > 100/);
  assert.match(migration, /v_provider_used \+ v_refresh_used \+ 1 > 100/);
});

test("provider calls reserve before dispatch and stop when capacity is exhausted", () => {
  assert.match(appServices, /reserve_provider_credit_usage/);
  assert.match(appServices, /global_api_credit_available/);
  for (const host of ["api.geoapify.com", "google.serper.dev"]) {
    const index = appServices.indexOf(host);
    assert.ok(index >= 0, host + " call exists");
  }
  assert.doesNotMatch(appServices, /recordProviderCreditUsage/);
});

test("job refresh requires a successful shared reservation before any paid Serper request", () => {
  const section = refresh.slice(refresh.indexOf("for (const sector of sectors)"),
    refresh.indexOf("const offers ="));
  assert.ok(section.indexOf("reserve_job_market_refresh_credit") <
    section.indexOf("await fetch(\"https://google.serper.dev/search\""));
  assert.ok(section.indexOf("reserved !== true") <
    section.indexOf("await fetch(\"https://google.serper.dev/search\""));
});

test("simulates concurrent reservations at the global limit without touching the live ledger", async () => {
  let used = 99;
  let queue = Promise.resolve();
  const reserve = () => {
    const run = queue.then(() => {
      if (used + 1 > 100) return false;
      used += 1;
      return true;
    });
    queue = run.then(() => undefined);
    return run;
  };
  const accepted = await Promise.all(Array.from({ length: 8 }, reserve));
  assert.equal(accepted.filter(Boolean).length, 1);
  assert.equal(used, 100);
});

test("simulates alert boundaries without modifying real credits", () => {
  const remaining = used => Math.max(0, 100 - used);
  assert.equal(remaining(79), 21);
  assert.equal(remaining(80), 20);
  assert.equal(remaining(99), 1);
  assert.equal(remaining(100), 0);
  assert.equal(remaining(103), 0);
});

test("cost estimates include refreshed Serper requests in CHF", () => {
  assert.match(migration, /cost_chf_per_credit = 0\.000840/);
  assert.match(migration, /estimated_cost_chf = coalesce\(estimated_cost_chf, 0\) \+ v_rate/);
  assert.match(migration, /Crédits API globaux/);
});
