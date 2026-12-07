-- Reconcile the effective Premium CV template policies with the web editor.
-- Keep this as a forward correction; do not rewrite the earlier migration.
-- Owner checks remain restrictive and Premium access still requires an active plan.
DROP POLICY IF EXISTS "CV template requires active Premium on insert" ON public.web_cv_variants;
DROP POLICY IF EXISTS "CV template requires active Premium on update" ON public.web_cv_variants;

CREATE POLICY "CV template requires active Premium on insert"
ON public.web_cv_variants AS RESTRICTIVE
FOR INSERT TO authenticated
WITH CHECK (
  user_id = (SELECT auth.uid())
  AND (
    fields->>'template' = 'classic'
    OR (
      fields->>'template' IN ('elegance', 'prestige', 'signature', 'modern', 'compact')
      AND EXISTS (
        SELECT 1 FROM public.profiles p
        WHERE p.id = (SELECT auth.uid())
          AND lower(p.plan) = 'premium'
          AND (p.premium_until IS NULL OR p.premium_until > now())
      )
    )
  )
);

CREATE POLICY "CV template requires active Premium on update"
ON public.web_cv_variants AS RESTRICTIVE
FOR UPDATE TO authenticated
USING (user_id = (SELECT auth.uid()))
WITH CHECK (
  user_id = (SELECT auth.uid())
  AND (
    fields->>'template' = 'classic'
    OR (
      fields->>'template' IN ('elegance', 'prestige', 'signature', 'modern', 'compact')
      AND EXISTS (
        SELECT 1 FROM public.profiles p
        WHERE p.id = (SELECT auth.uid())
          AND lower(p.plan) = 'premium'
          AND (p.premium_until IS NULL OR p.premium_until > now())
      )
    )
  )
);
