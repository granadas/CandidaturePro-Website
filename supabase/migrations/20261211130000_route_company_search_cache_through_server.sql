-- Prepared fix for the Free-search cache quota bypass.
-- Do not apply until the blocked Supabase migration review is resolved.
-- All cache reads move to app-services, which consumes the user's monthly
-- search quota before returning either cached or provider results.

create or replace function public.get_company_search_cache_for_service(
  p_mode text, p_sector text, p_city text, p_radius text
)
returns table(
  company_id bigint, company_name text, city text, sector text, email text,
  website text, address text, phone text, company_status text,
  refreshed_at timestamptz, is_fresh boolean
)
language plpgsql stable security definer
set search_path = public, auth, pg_temp as $$
declare v_radius integer;
begin
  if coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '') <> 'service_role' then
    raise exception 'Accès réservé au service de recherche';
  end if;
  if coalesce(p_mode, '') not in ('exact', 'geocoded', 'reusable') then
    raise exception 'Mode de cache invalide';
  end if;
  if coalesce(p_radius, '') !~ '^[0-9]{1,3}$'
    or length(trim(coalesce(p_sector, ''))) > 300
    or length(trim(coalesce(p_city, ''))) > 200 then
    raise exception 'Critères invalides';
  end if;
  v_radius := p_radius::integer;
  if v_radius > 500 or (p_mode = 'geocoded' and v_radius not between 1 and 100) then
    raise exception 'Rayon invalide';
  end if;

  if p_mode = 'exact' then
    return query
    select c.company_id, c.company_name, c.city, c.sector,
      case when exists(select 1 from public.company_blocked_emails b
        where b.company_key = c.company_key and b.email = chosen.mail) then '' else chosen.mail end,
      coalesce(nullif(d.website, ''), c.website), c.address, c.phone,
      coalesce(d.company_status, 'active'), c.refreshed_at,
      c.refreshed_at >= now() - interval '14 days'
    from public.company_search_cache c
    left join public.company_directory d on d.company_key = c.company_key
    cross join lateral (select lower(trim(coalesce(nullif(d.hr_email, ''),
      nullif(d.general_email, ''), nullif(c.email, ''), ''))) as mail) chosen
    where c.search_key = public.normalize_company_search_key(p_sector, p_city, v_radius)
      and coalesce(d.company_status, 'active') <> 'inactive'
    order by c.company_name;
    return;
  end if;

  if p_mode = 'reusable' then
    return query
    with matching as (
      select distinct on (c.cache_identity) c.*, r.radius
      from generate_series(0, v_radius - 1) as r(radius)
      join public.company_search_cache c
        on c.search_key = public.normalize_company_search_key(p_sector, p_city, r.radius)
      order by c.cache_identity, r.radius desc, c.refreshed_at desc
    )
    select c.company_id, c.company_name, c.city, c.sector,
      case when exists(select 1 from public.company_blocked_emails b
        where b.company_key = c.company_key and b.email = chosen.mail) then '' else chosen.mail end,
      coalesce(nullif(d.website, ''), c.website), c.address, c.phone,
      coalesce(d.company_status, 'active'), c.refreshed_at,
      c.refreshed_at >= now() - interval '14 days'
    from matching c left join public.company_directory d on d.company_key = c.company_key
    cross join lateral (select lower(trim(coalesce(nullif(d.hr_email, ''),
      nullif(d.general_email, ''), nullif(c.email, ''), ''))) as mail) chosen
    where coalesce(d.company_status, 'active') <> 'inactive'
    order by c.company_name limit 100;
    return;
  end if;

  return query
  with located as (
    select distinct on (c.cache_identity) c.*
    from public.company_search_centers target
    join public.company_search_cache c on c.latitude is not null and c.longitude is not null
    where target.city_key = lower(trim(p_city))
      and (trim(p_sector) = '' or lower(trim(c.sector)) = lower(trim(p_sector)))
      and 6371 * acos(least(1.0, greatest(-1.0,
        sin(radians(target.latitude)) * sin(radians(c.latitude)) +
        cos(radians(target.latitude)) * cos(radians(c.latitude)) *
        cos(radians(c.longitude - target.longitude))))) <= v_radius
    order by c.cache_identity, c.refreshed_at desc
  )
  select c.company_id, c.company_name, c.city, c.sector,
    case when exists(select 1 from public.company_blocked_emails b
      where b.company_key = c.company_key and b.email = chosen.mail) then '' else chosen.mail end,
    coalesce(nullif(d.website, ''), c.website), c.address, c.phone,
    coalesce(d.company_status, 'active'), c.refreshed_at,
    c.refreshed_at >= now() - interval '14 days'
  from located c left join public.company_directory d on d.company_key = c.company_key
  cross join lateral (select lower(trim(coalesce(nullif(d.hr_email, ''),
    nullif(d.general_email, ''), nullif(c.email, ''), ''))) as mail) chosen
  where coalesce(d.company_status, 'active') <> 'inactive'
  order by c.company_name limit 100;
end $$;

revoke all on function public.get_company_search_cache_for_service(text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.get_company_search_cache_for_service(text, text, text, text)
  to service_role;

-- Old clients must not be able to read these caches without a quota check.
revoke execute on function public.get_cached_company_search(text, text, text)
  from public, anon, authenticated;
revoke execute on function public.get_geocoded_company_search(text, text, text)
  from public, anon, authenticated;
revoke execute on function public.get_reusable_company_search(text, text, text)
  from public, anon, authenticated;
