Deno.serve(async (req: Request) => {
  const reply = (x: unknown, s = 200) =>
    new Response(JSON.stringify(x), { status: s, headers: { "content-type": "application/json" } });
  if (req.method !== "POST") return reply({ error: "method" }, 405);

  const base = Deno.env.get("SUPABASE_URL") || "";
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  const pub = Deno.env.get("SUPABASE_ANON_KEY") || "";
  const auth = req.headers.get("authorization") || "";
  const supplied = req.headers.get("x-job-market-secret") || "";
  const cronSecret = Deno.env.get("JOB_MARKET_CRON_SECRET") || "";
  const cronSecretNext = Deno.env.get("JOB_MARKET_CRON_SECRET_NEXT") || "";
  if (!base || !key || !pub || (!auth.startsWith("Bearer ") && !supplied)) {
    return reply({ error: "auth" }, 401);
  }

  const headers = { apikey: key, authorization: "Bearer " + key, "content-type": "application/json" };
  const isCron = [cronSecret, cronSecretNext].some(secret => Boolean(secret) && supplied === secret);
  if (!isCron) {
    const userResponse = await fetch(base + "/auth/v1/user", {
      headers: { apikey: pub, authorization: auth },
    });
    if (!userResponse.ok) return reply({ error: "session" }, 401);
    const user = await userResponse.json();
    if (!user?.id) return reply({ error: "session" }, 401);

    const profileResponse = await fetch(
      base + "/rest/v1/profiles?id=eq." + encodeURIComponent(user.id) + "&select=is_admin",
      { headers },
    );
    const profiles = profileResponse.ok ? await profileResponse.json() : [];
    if (profiles.length !== 1 || profiles[0].is_admin !== true) return reply({ error: "admin only" }, 403);
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return reply({ error: "json" }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return reply({ error: "payload" }, 400);
  const limit = body.limit === undefined ? 5 : body.limit;
  if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > 10) {
    return reply({ error: "limit" }, 400);
  }

  const cutoff = new Date(Date.now() - 86400000).toISOString();
  const query = base + "/rest/v1/job_market_offers?source=eq.JobScout24&active=eq.true&or=(availability_checked_at.is.null,availability_checked_at.lt."
    + encodeURIComponent(cutoff)
    + ")&select=id,url,unavailable_first_seen_at&order=availability_checked_at.asc.nullsfirst&limit="
    + limit;
  const listResponse = await fetch(query, { headers });
  if (!listResponse.ok) return reply({ error: "list" }, 502);
  const offers = await listResponse.json();
  const results: Array<{ id: unknown; status: string }> = [];

  for (const offer of offers) {
    let status = "inconclusive";
    let first = offer.unavailable_first_seen_at || null;
    let expired = false;
    try {
      const url = new URL(offer.url);
      if (
        url.protocol === "https:" &&
        ["jobscout24.ch", "www.jobscout24.ch"].includes(url.hostname.toLowerCase()) &&
        url.pathname.startsWith("/fr/job/")
      ) {
        const response = await fetch(url.href, {
          method: "GET",
          redirect: "manual",
          signal: AbortSignal.timeout(6500),
        });
        if (response.status === 200) {
          status = "accessible";
          first = null;
        } else if (response.status === 404 || response.status === 410) {
          if (response.status === 410 && first && Date.now() - Date.parse(first) >= 86400000) {
            status = "confirmed_expired";
            expired = true;
          } else {
            status = "suspected_expired";
            first = first || new Date().toISOString();
          }
        }
        await response.body?.cancel();
      }
    } catch {
      status = "inconclusive";
    }
    const patch = {
      availability_status: status,
      availability_checked_at: new Date().toISOString(),
      unavailable_first_seen_at: first,
      ...(expired ? { active: false } : {}),
    };
    const saveResponse = await fetch(
      base + "/rest/v1/job_market_offers?id=eq." + encodeURIComponent(offer.id),
      { method: "PATCH", headers, body: JSON.stringify(patch) },
    );
    if (!saveResponse.ok) return reply({ error: "save", checked: results }, 502);
    results.push({ id: offer.id, status });
  }
  return reply({ checked: results.length, results, credits_used: 0 });
});
