-- =============================================================================
-- Sign-up from the Firebase Cloud Function (registerOwner) after phone OTP.
-- Only the server (service key) can call this; browsers cannot.
-- Creates the shop + Main Branch and links the owner's Firebase logins.
-- Safe to call again for the same phone (returns the existing shop).
-- =============================================================================
create or replace function public.server_register_company(
  p_owner_phone    text,
  p_business_name  text,
  p_email          text,
  p_payment_status text,
  p_trial_ends_at  timestamptz,
  p_firebase_uids  text[]
) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_company uuid;
begin
  select id into v_company from public.companies where owner_phone = p_owner_phone;

  if v_company is null then
    insert into public.companies (owner_phone, business_name, email, payment_status, trial_ends_at, license_ends_at)
    values (p_owner_phone, p_business_name, lower(nullif(trim(p_email), '')),
            coalesce(p_payment_status, 'UNPAID'), p_trial_ends_at, p_trial_ends_at)
    returning id into v_company;

    insert into public.branches (company_id, code, name)
    values (v_company, 'branch_01', 'Main Branch');
  end if;

  insert into public.app_users (firebase_uid, company_id, role)
  select u, v_company, 'owner'
    from unnest(p_firebase_uids) as u
   where u is not null and u <> ''
  on conflict (firebase_uid) do update
    set company_id = excluded.company_id, role = 'owner', staff_id = null;

  return v_company;
end $$;

revoke execute on function public.server_register_company(text, text, text, text, timestamptz, text[])
  from public, anon, authenticated;
grant execute on function public.server_register_company(text, text, text, text, timestamptz, text[])
  to service_role;
