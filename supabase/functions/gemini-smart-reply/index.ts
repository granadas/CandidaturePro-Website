import { budgetedGeminiFetch } from "../_shared/gemini-budget.ts";
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

// Gratuit = aucun appel IA payant
const FREE_MONTHLY_AI_LIMIT = 0;

// Premium = limite de sécurité actuelle
const PREMIUM_MONTHLY_AI_LIMIT = 100;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", {
      headers: corsHeaders,
    });
  }

  try {
    const authHeader =
      req.headers.get("Authorization") ?? "";

    if (!authHeader.startsWith("Bearer ")) {
      return json(
        {
          message:
            "Authentification requise.",
        },
        401,
      );
    }

    const supabaseUrl =
      Deno.env.get("SUPABASE_URL") ?? "";

    const anonKey =
      Deno.env.get("SUPABASE_ANON_KEY") ?? "";

    const serviceKey =
      Deno.env.get(
        "SUPABASE_SERVICE_ROLE_KEY",
      ) ?? "";

    const geminiKey =
      Deno.env.get("GEMINI_API_KEY") ?? "";

    const model =
      Deno.env.get("GEMINI_MODEL") ||
      "gemini-3.6-flash";

    if (
      !supabaseUrl ||
      !anonKey ||
      !serviceKey ||
      !geminiKey
    ) {
      return json(
        {
          message:
            "Configuration du service intelligent incomplète.",
        },
        500,
      );
    }

    // Vérification du compte connecté
    const userClient =
      createClient(
        supabaseUrl,
        anonKey,
        {
          global: {
            headers: {
              Authorization: authHeader,
            },
          },
        },
      );

    const {
      data: { user },
      error: userError,
    } =
      await userClient.auth.getUser();

    if (userError || !user) {
      return json(
        {
          message:
            "Session utilisateur invalide.",
        },
        401,
      );
    }

    // Client serveur sécurisé
    const admin =
      createClient(
        supabaseUrl,
        serviceKey,
      );

    // Déterminer le plan côté serveur.
    // On ne fait jamais confiance à ce que
    // l'application cliente prétend être.
    const {
      data: profile,
      error: profileError,
    } =
      await admin
        .from("profiles")
        .select(
          "plan,premium_until",
        )
        .eq("id", user.id)
        .maybeSingle();

    if (profileError) {
      console.error(
        "profile error",
        profileError,
      );

      return json(
        {
          message:
            "Impossible de vérifier votre abonnement.",
        },
        500,
      );
    }

    const premiumUntil =
      profile?.premium_until
        ? new Date(
            profile.premium_until,
          )
        : null;

    const isPremium =
      profile?.plan === "premium" &&
      (
        !premiumUntil ||
        premiumUntil.getTime() >
          Date.now()
      );

    // Le plan gratuit n'utilise jamais Gemini.
    if (!isPremium) {
      return json(
        {
          message:
            "L'assistant intelligent avancé est réservé au plan Premium. Le plan Gratuit utilise les réponses locales.",
          quota: {
            used: 0,
            limit:
              FREE_MONTHLY_AI_LIMIT,
            remaining: 0,
            plan: "free",
          },
        },
        403,
      );
    }

    const limit =
      PREMIUM_MONTHLY_AI_LIMIT;

    const now =
      new Date();

    const period =
      `${now.getUTCFullYear()}-${
        String(
          now.getUTCMonth() + 1,
        ).padStart(2, "0")
      }`;

    // Lire l'utilisation du mois.
    const {
      data: usage,
      error: usageError,
    } =
      await admin
        .from("ai_monthly_usage")
        .select("request_count")
        .eq("user_id", user.id)
        .eq("period", period)
        .maybeSingle();

    if (usageError) {
      console.error(
        "usage read error",
        usageError,
      );

      return json(
        {
          message:
            "Impossible de vérifier le quota de l'assistant intelligent.",
        },
        500,
      );
    }

    const used =
      usage?.request_count ?? 0;

    if (used >= limit) {
      return json(
        {
          message:
            `Limite mensuelle de l'assistant intelligent atteinte (${limit}).`,
          quota: {
            used,
            limit,
            remaining: 0,
            plan: "premium",
          },
        },
        429,
      );
    }

    const input =
      await req.json();

    const received =
      String(
        input.replyBody ||
        input.replySubject ||
        "",
      ).trim();

    if (!received) {
      return json(
        {
          message:
            "Le message reçu est vide.",
        },
        400,
      );
    }

    const candidateName =
      String(
        input.candidateName ||
        "le candidat",
      );

    const companyName =
      String(
        input.companyName || "",
      );

    const jobTitle =
      String(
        input.jobTitle || "",
      );

    const originalSubject =
      String(
        input.originalSubject || "",
      );

    const classification =
      String(
        input.classification || "",
      );

    const prompt =
`Tu rédiges une réponse e-mail professionnelle en français pour une candidature à un emploi.

Règles obligatoires :
- Répondre uniquement au message reçu.
- Ne jamais inventer de faits.
- Ton professionnel, naturel, concis et poli.
- Ne jamais inventer une disponibilité.
- Ne jamais inventer une date.
- Ne jamais inventer un salaire.
- Ne jamais prétendre qu'un document est joint s'il n'est pas fourni.
- Ne jamais inventer une information personnelle.
- Si une information nécessaire manque, utiliser une formulation prudente que l'utilisateur pourra compléter.
- Ne pas ajouter d'objet d'e-mail.
- Retourner uniquement le corps de l'e-mail.
- Ne pas utiliser de markdown.
- Utiliser le vouvoiement.
- Longueur généralement comprise entre 80 et 180 mots.
- Le texte sera relu et validé par l'utilisateur avant tout envoi.

Candidat :
${candidateName}

Entreprise :
${companyName}

Poste :
${jobTitle}

Objet original :
${originalSubject}

Type de réponse détecté :
${classification}

Message reçu :
--- DEBUT DU MESSAGE ---
${received}
--- FIN DU MESSAGE ---

Rédige maintenant la réponse proposée.`;

    const geminiResponse =
      await budgetedGeminiFetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${
          encodeURIComponent(model)
        }:generateContent?key=${
          encodeURIComponent(
            geminiKey,
          )
        }`,
        {
          method: "POST",
          headers: {
            "Content-Type":
              "application/json",
          },
          body:
            JSON.stringify({
              contents: [
                {
                  parts: [
                    {
                      text: prompt,
                    },
                  ],
                },
              ],
              generationConfig: {
                temperature: 0.35,
                maxOutputTokens: 600,
              },
            }),
        },
        { authorization: authHeader, maxInputBytes: 18000 });

    const geminiData =
      await geminiResponse.json();

    if (!geminiResponse.ok) {
      console.error(
        "assistant error",
        geminiData,
      );

      return json(
        {
          message:
            geminiData?.error?.message ||
            "Le service intelligent est temporairement indisponible.",
        },
        geminiResponse.status,
      );
    }

    const reply =
      geminiData
        ?.candidates?.[0]
        ?.content
        ?.parts
        ?.map(
          (part: {
            text?: string;
          }) =>
            part?.text || "",
        )
        .join("")
        .trim() || "";

    if (!reply) {
      return json(
        {
          message:
            "L'assistant intelligent n'a généré aucune réponse.",
        },
        502,
      );
    }

    // On compte uniquement les générations
    // réellement réussies.
    const newUsed =
      used + 1;

    const {
      error: upsertError,
    } =
      await admin
        .from("ai_monthly_usage")
        .upsert(
          {
            user_id: user.id,
            period,
            request_count:
              newUsed,
            updated_at:
              new Date()
                .toISOString(),
          },
          {
            onConflict:
              "user_id,period",
          },
        );

    if (upsertError) {
      console.error(
        "quota update error",
        upsertError,
      );
    }

    return json(
      {
        reply,
        quota: {
          used: newUsed,
          limit,
          remaining:
            Math.max(
              0,
              limit - newUsed,
            ),
          plan: "premium",
        },
      },
      200,
    );
  }
  catch (error) {
    console.error(error);

    return json(
      {
        message:
          "Le service intelligent est temporairement indisponible.",
      },
      500,
    );
  }
});

function json(
  body: unknown,
  status: number,
) {
  return new Response(
    JSON.stringify(body),
    {
      status,
      headers: {
        ...corsHeaders,
        "Content-Type":
          "application/json",
      },
    },
  );
}
