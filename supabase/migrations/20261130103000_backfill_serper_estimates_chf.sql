-- Recalculate existing Serper estimates at the current CHF reference rate.
-- Credit counts and provider requests are unchanged.
UPDATE public.provider_credit_usage u
SET estimated_cost_chf = u.credits * r.cost_chf_per_credit
FROM public.provider_credit_rates r
WHERE u.provider = 'serper'
  AND r.provider = u.provider
  AND r.operation = u.operation;
