type GeminiContext = {
  authorization: string;
  userId?: string;
  maxInputBytes: number;
};

const DENIED_MESSAGE = "Le service IA est temporairement désactivé ou a atteint son budget.";

function unavailable(status = 503) {
  return new Response(JSON.stringify({ error: { message: DENIED_MESSAGE } }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function inputTooLarge() {
  return new Response(JSON.stringify({ error: { message: "Votre contenu dépasse la limite de taille pour cette fonction IA." } }), {
    status: 413,
    headers: { "Content-Type": "application/json" },
  });
}

async function rpc<T>(name: string, body: Record<string, unknown>, url: string, serviceKey: string): Promise<T> {
  const response = await fetch(`${url}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error("Gemini budget RPC unavailable");
  return await response.json() as T;
}

async function resolveUserId(context: GeminiContext, url: string, anonKey: string): Promise<string | null> {
  if (context.userId && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(context.userId)) {
    return context.userId;
  }
  if (!context.authorization.startsWith("Bearer ")) return null;
  const response = await fetch(`${url}/auth/v1/user`, {
    headers: { apikey: anonKey, Authorization: context.authorization },
  });
  if (!response.ok) return null;
  const user = await response.json().catch(() => null);
  return typeof user?.id === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(user.id)
    ? user.id
    : null;
}

/** Fail-closed wrapper shared by every Gemini endpoint. No provider request is
 * sent unless the global database reservation succeeds. A missing usage report
 * is settled at the full reserved amount; an uncertain network failure is
 * therefore never treated as free. */
export async function budgetedGeminiFetch(
  input: RequestInfo | URL,
  init: RequestInit,
  context: GeminiContext,
): Promise<Response> {
  if (Deno.env.get("GEMINI_AI_ENABLED") !== "true") return unavailable();

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (!supabaseUrl || !anonKey || !serviceKey || typeof init.body !== "string") return unavailable();

  const userId = await resolveUserId(context, supabaseUrl, anonKey).catch(() => null);
  if (!userId) return unavailable(401);

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(init.body);
  } catch {
    return unavailable(400);
  }
  const outputTokens = Number((payload.generationConfig as Record<string, unknown> | undefined)?.maxOutputTokens);
  const inputBytes = new TextEncoder().encode(init.body).length;
  if (!Number.isSafeInteger(context.maxInputBytes) || context.maxInputBytes < 1) return unavailable();
  if (Number.isSafeInteger(inputBytes) && inputBytes > context.maxInputBytes) return inputTooLarge();
  if (!Number.isSafeInteger(inputBytes) || inputBytes < 1 || !Number.isSafeInteger(outputTokens) || outputTokens < 1) {
    return unavailable(400);
  }

  const reservationId = crypto.randomUUID();
  let reservation: { allowed?: boolean; reason?: string };
  try {
    reservation = await rpc("reserve_gemini_usage", {
      p_reservation_id: reservationId,
      p_user_id: userId,
      p_input_bytes: inputBytes,
      p_output_tokens: outputTokens,
    }, supabaseUrl, serviceKey);
  } catch {
    return unavailable();
  }
  if (reservation?.allowed !== true) return unavailable(429);

  const settle = async (usage: { inputTokens: number | null; outputTokens: number | null; succeeded: boolean }) => {
    try {
      await rpc("settle_gemini_usage", {
        p_reservation_id: reservationId,
        p_input_tokens: usage.inputTokens,
        p_output_tokens: usage.outputTokens,
        p_provider_succeeded: usage.succeeded,
      }, supabaseUrl, serviceKey);
    } catch {
      // The reservation remains charged at its conservative maximum on expiry.
    }
  };

  let response: Response;
  try {
    response = await fetch(input, init);
  } catch {
    await settle({ inputTokens: null, outputTokens: null, succeeded: false });
    return unavailable();
  }

  const text = await response.text();
  let inputTokens: number | null = null;
  let outputUsed: number | null = null;
  try {
    const data = JSON.parse(text);
    const usage = data?.usageMetadata;
    if (Number.isSafeInteger(usage?.promptTokenCount) && Number.isSafeInteger(usage?.candidatesTokenCount)) {
      inputTokens = usage.promptTokenCount;
      outputUsed = usage.candidatesTokenCount + (Number.isSafeInteger(usage.thoughtsTokenCount) ? usage.thoughtsTokenCount : 0);
    }
  } catch {
    // Missing or malformed usage metadata keeps the full reservation charged.
  }
  await settle({ inputTokens, outputTokens: outputUsed, succeeded: response.ok });
  return new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers });
}
