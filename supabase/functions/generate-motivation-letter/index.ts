import { budgetedGeminiFetch } from "../_shared/gemini-budget.ts";
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
    },
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", {
      headers: corsHeaders,
    });
  }

  try {
    const supabaseUrl =
      Deno.env.get("SUPABASE_URL") ?? "";

    const anonKey =
      Deno.env.get("SUPABASE_ANON_KEY") ?? "";

    const geminiApiKey =
      Deno.env.get("GEMINI_API_KEY") ?? "";

    const developerTestUserId =
      Deno.env.get("DEVELOPER_TEST_USER_ID") ?? "";

    const authorization =
      req.headers.get("Authorization") ?? "";

    if (!authorization.startsWith("Bearer ")) {
      return json(
        {
          message:
            "Session utilisateur requise.",
        },
        401
      );
    }

    if (!geminiApiKey) {
      return json(
        {
          message:
            "GEMINI_API_KEY n'est pas configurée côté serveur.",
        },
        503
      );
    }

    // Vérification de la session utilisateur Supabase.
    const userResponse = await fetch(
      `${supabaseUrl}/auth/v1/user`,
      {
        headers: {
          apikey: anonKey,
          Authorization: authorization,
        },
      }
    );

    if (!userResponse.ok) {
      return json(
        {
          message:
            "Session utilisateur invalide ou expirée.",
        },
        401
      );
    }

    const user = await userResponse.json();

    // Vérification du plan Premium côté serveur.
    const profileResponse = await fetch(
      `${supabaseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(
        user.id
      )}&select=plan,premium_until`,
      {
        headers: {
          apikey: anonKey,
          Authorization: authorization,
          Accept: "application/json",
        },
      }
    );

    if (!profileResponse.ok) {
      return json(
        {
          message:
            "Impossible de vérifier le plan Premium.",
        },
        403
      );
    }

    const profiles =
      await profileResponse.json();

    const profile =
      Array.isArray(profiles) &&
      profiles.length > 0
        ? profiles[0]
        : null;

    const premiumUntil =
      profile?.premium_until
        ? new Date(
            profile.premium_until
          ).getTime()
        : 0;

    const premium =
      String(
        profile?.plan ?? ""
      ).toLowerCase() === "premium" &&
      (
        !premiumUntil ||
        premiumUntil > Date.now()
      );

    const developerTest =
      developerTestUserId.length > 0 &&
      String(user.id) ===
        developerTestUserId;

    if (!premium && !developerTest) {
      return json(
        {
          message:
            "Cette fonction est réservée au plan Premium.",
        },
        403
      );
    }

    const body = await req.json();

    const company =
      String(body.company ?? "").trim();

    const jobTitle =
      String(body.jobTitle ?? "").trim();

    const city =
      String(body.city ?? "").trim();

    const jobOffer =
      String(body.jobOffer ?? "").trim();

    const cv = body.cv ?? {};

    if (!company) {
      return json(
        {
          message:
            "Entreprise manquante.",
        },
        400
      );
    }

    const source = {
      professionalTitle:
        String(
          cv.professionalTitle ?? ""
        ).trim(),

      summary:
        String(
          cv.summary ?? ""
        ).trim(),

      experiences:
        String(
          cv.experiences ?? ""
        ).trim(),

      education:
        String(
          cv.education ?? ""
        ).trim(),

      skills:
        String(
          cv.skills ?? ""
        ).trim(),

      languages:
        String(
          cv.languages ?? ""
        ).trim(),

      certifications:
        String(
          cv.certifications ?? ""
        ).trim(),
    };

    const prompt = `
Tu rédiges une lettre de motivation professionnelle en français pour Candidature Pro.

RÈGLES ABSOLUES :

- N'invente AUCUNE expérience.
- N'invente AUCUNE compétence.
- N'invente AUCUNE formation.
- N'invente AUCUN diplôme.
- N'invente AUCUNE certification.
- N'invente AUCUNE langue.
- N'invente AUCUNE responsabilité.
- N'invente AUCUN chiffre ou résultat.

Utilise uniquement les informations explicitement présentes dans les DONNÉES CV ci-dessous.

Si une information manque, omets-la au lieu de la supposer.

N'affirme pas connaître l'entreprise au-delà des informations fournies.

La lettre doit être :
- professionnelle ;
- naturelle ;
- crédible ;
- personnalisée ;
- élégante ;
- sans répétitions inutiles ;
- sans phrases génériques excessives.

Longueur souhaitée :
environ 250 à 380 mots maximum.

Commence par :

Madame, Monsieur,

Termine par une formule de politesse professionnelle puis :

Cordialement

Retourne UNIQUEMENT la lettre finale.

Ne mets :
- aucun titre ;
- aucune explication ;
- aucune note ;
- aucun markdown.

CANDIDATURE

Entreprise :
${company}

Poste :
${jobTitle || "non précisé"}

Ville :
${city || "non précisée"}

OFFRE D'EMPLOI

${
  jobOffer ||
  "Aucun texte d'offre fourni."
}

DONNÉES CV

Titre professionnel :
${source.professionalTitle}

Profil professionnel :
${source.summary}

Expériences :
${source.experiences}

Formation :
${source.education}

Compétences :
${source.skills}

Langues :
${source.languages}

Certifications :
${source.certifications}
`.trim();

    const geminiResponse =
      await budgetedGeminiFetch(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent",
        {
          method: "POST",

          headers: {
            "Content-Type":
              "application/json",

            "x-goog-api-key":
              geminiApiKey,
          },

          body: JSON.stringify({
            contents: [
              {
                role: "user",
                parts: [
                  {
                    text: prompt,
                  },
                ],
              },
            ],

generationConfig: {
  temperature: 0.5,
  maxOutputTokens: 1200,

  thinkingConfig: {
    thinkingLevel: "low",
  },
},
          }),
        },
        { authorization: authorization, maxInputBytes: 24000 });

    const geminiText =
      await geminiResponse.text();

    if (!geminiResponse.ok) {
      if (geminiResponse.status === 413) {
        return json({ message: "Votre CV ou votre offre dépasse la limite de taille pour cette génération." }, 413);
      }
      if (geminiResponse.status === 429) {
        return json({ message: "Le budget mensuel du service IA est atteint." }, 429);
      }
      console.error(
        "Gemini error:",
        geminiResponse.status,
        geminiText
      );

      return json(
        {
          message:
            "Le moteur Gemini n'a pas pu générer la lettre.",
        },
        geminiResponse.status === 503 ? 503 : 502
      );
    }

    const gemini =
      JSON.parse(geminiText);

    const letter =
      String(
        gemini?.candidates?.[0]
          ?.content?.parts?.[0]
          ?.text ?? ""
      ).trim();

    if (!letter) {
      console.error(
        "Gemini empty response:",
        geminiText
      );

      return json(
        {
          message:
            "Gemini a renvoyé une réponse vide.",
        },
        502
      );
    }

    return json({
      letter,
    });
  } catch (error) {
    console.error(
      "generate-motivation-letter:",
      error
    );

    return json(
      {
        message:
          "Erreur interne pendant la génération IA.",
      },
      500
    );
  }
});
