import { budgetedGeminiFetch } from "../_shared/gemini-budget.ts";
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";

serve(async (req) => {
  try {
    const auth = req.headers.get("Authorization") ?? "";

    if (!auth.startsWith("Bearer ")) {
      return Response.json(
        { message: "Session utilisateur requise." },
        { status: 401 },
      );
    }

    const apiKey = Deno.env.get("GEMINI_API_KEY");

    if (!apiKey) {
      return Response.json(
        { message: "GEMINI_API_KEY non configurée." },
        { status: 500 },
      );
    }

    const data = await req.json();

    const prompt = `
Tu aides un candidat à répondre à un e-mail de recrutement.

${data.instruction ?? ""}

ENTREPRISE:
${data.company ?? ""}

POSTE:
${data.jobTitle ?? ""}

VILLE:
${data.city ?? ""}

TYPE DE RÉPONSE DÉTECTÉ:
${data.replyType ?? ""}

ENTRETIEN DÉTECTÉ:
${data.interviewDetected ? "oui" : "non"}

OBJET DE LA CANDIDATURE INITIALE:
${data.originalApplicationSubject ?? ""}

MESSAGE DE CANDIDATURE INITIAL:
${data.originalApplicationMessage ?? ""}

OFFRE D'EMPLOI:
${data.jobOffer ?? ""}

OBJET DE LA RÉPONSE REÇUE:
${data.replySubject ?? ""}

RÉPONSE REÇUE:
${data.replyBody ?? ""}
`.trim();

    const response = await budgetedGeminiFetch(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify({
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
            maxOutputTokens: 900,
          },
        }),
      },
      { authorization: auth, maxInputBytes: 24000 });

    const responseText = await response.text();

    if (!response.ok) {
      if (response.status === 413) {
        return Response.json({ message: "Le message ou le dossier dépasse la limite de taille pour cette réponse." }, { status: 413 });
      }
      if (response.status === 429) {
        return Response.json({ message: "Le budget mensuel du service IA est atteint." }, { status: 429 });
      }
      console.error(responseText);

      return Response.json(
        { message: "Gemini n'a pas pu générer la réponse." },
        { status: response.status === 503 ? 503 : 502 },
      );
    }

    const json = JSON.parse(responseText);

    const reply =
      json?.candidates?.[0]?.content?.parts
        ?.map((part: any) => part?.text ?? "")
        .join("")
        .trim() ?? "";

    if (!reply) {
      return Response.json(
        { message: "Réponse IA vide." },
        { status: 502 },
      );
    }

    return Response.json({ reply });
  } catch (error) {
    console.error(error);

    return Response.json(
      { message: "Erreur du service IA." },
      { status: 500 },
    );
  }
});
