-- =============================================================================
-- BUSINESS SAARTHI — STEP 1b: INDEXES, AUTOMATIC TOTALS, SECURITY (RLS), FUNCTIONS
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A. INDEXES — keep every screen fast with lakhs of rows.
-- -----------------------------------------------------------------------------
create index on public.branches (company_id);
create index on public.staff (company_id);
create index on public.app_users (company_id, staff_id);

create index on public.products_master using gin (name extensions.gin_trgm_ops);

create index on public.inventory (company_id, branch_id);
create index on public.inventory (branch_id, barcode);
create index on public.inventory (branch_id, name);
create index on public.inventory using gin (name extensions.gin_trgm_ops);
create index on public.inventory (branch_id, expiry_date) where has_expiry;
create index on public.inventory (company_id, supplier_id);

create index on public.stock_adjustments (branch_id, created_at desc);
create index on public.stock_adjustments (company_id, inventory_id);

create index on public.suppliers (company_id);
create index on public.suppliers using gin (business_name extensions.gin_trgm_ops);
create index on public.supplier_transactions (company_id, supplier_id, created_at desc);
create index on public.supplier_transactions (company_id, created_at desc);
create index on public.supplier_transactions (company_id, bill_num);
create index on public.supplier_transactions (company_id, branch_id);

create index on public.customers using gin (name extensions.gin_trgm_ops);
create index on public.customers (company_id, total_udhaar desc) where total_udhaar <> 0;
create index on public.customer_ledger (company_id, customer_id, created_at desc);
create index on public.customer_ledger (company_id, created_at desc);
create index on public.customer_ledger (company_id, sale_id);

-- A bill number is never repeated in a branch (return bills reuse "<bill>-RET")
create unique index sales_bill_number_unique on public.sales (branch_id, bill_number) where not is_return;
create index on public.sales (branch_id, created_at desc);
create index on public.sales (company_id, created_at desc);
create index on public.sales (company_id, customer_phone);
create index on public.sales (company_id, customer_id);
create index on public.sales (company_id, original_sale_id);
create index on public.sale_items (company_id, sale_id);
create index on public.sale_items (company_id, branch_id, created_at desc);
create index on public.sale_items (inventory_id);

create index on public.pos_drafts (company_id, branch_id, created_at desc);
create index on public.order_sessions (company_id, branch_id, status, created_at desc);
create index on public.expenses (company_id, expense_date desc);
create index on public.expenses (company_id, branch_id);

create index on public.attendance (company_id, date_str);
create index on public.attendance (company_id, staff_id, created_at desc);
create index on public.attendance (company_id, branch_id, created_at desc);
create index on public.leaves (company_id, staff_id, start_date desc);
create index on public.leaves (company_id, status);
create index on public.advance_requests (company_id, staff_id, requested_at desc);
create index on public.advance_requests (company_id, status);
create index on public.staff_advances (company_id, staff_id, created_at desc);
create index on public.salary_history (company_id, staff_id, period_start desc);
create index on public.payment_receipts (company_id, created_at desc);
create index on public.shop_feedback (company_id);

-- -----------------------------------------------------------------------------
-- B. updated_at kept current automatically
-- -----------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['app_settings','companies','branches','staff','company_settings',
    'products_master','inventory','suppliers','customers','b2b_clients','order_sessions']
  loop
    execute format('create trigger touch_updated_at before update on public.%I
                    for each row execute function private.touch_updated_at()', t);
  end loop;
end $$;

-- -----------------------------------------------------------------------------
-- C. AUTOMATIC BALANCES — no more "read every transaction to add them up".
--    (Saves thousands of reads per screen and is always correct.)
-- -----------------------------------------------------------------------------
-- Customer khata: total_udhaar = sum of ledger balance_change
create or replace function private.sync_customer_udhaar()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op in ('UPDATE','DELETE') then
    update public.customers set total_udhaar = total_udhaar - old.balance_change
     where id = old.customer_id;
  end if;
  if tg_op in ('INSERT','UPDATE') then
    update public.customers set total_udhaar = total_udhaar + new.balance_change
     where id = new.customer_id;
  end if;
  return null;
end $$;

create trigger sync_customer_udhaar
after insert or update of balance_change, customer_id or delete on public.customer_ledger
for each row execute function private.sync_customer_udhaar();

-- Supplier dues: Purchase adds, Payment reduces
create or replace function private.sync_supplier_balance()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op in ('UPDATE','DELETE') then
    update public.suppliers
       set balance_due = balance_due - (case when old.type = 'Purchase' then old.amount else -old.amount end)
     where id = old.supplier_id;
  end if;
  if tg_op in ('INSERT','UPDATE') then
    update public.suppliers
       set balance_due = balance_due + (case when new.type = 'Purchase' then new.amount else -new.amount end)
     where id = new.supplier_id;
  end if;
  return null;
end $$;

create trigger sync_supplier_balance
after insert or update of amount, type, supplier_id or delete on public.supplier_transactions
for each row execute function private.sync_supplier_balance();

-- -----------------------------------------------------------------------------
-- D. WHO AM I?  (reads the Firebase login token that Supabase verified)
-- -----------------------------------------------------------------------------
create or replace function private.firebase_uid()
returns text language sql stable set search_path = '' as $$
  select nullif(auth.jwt() ->> 'sub', '')
$$;

create or replace function private.my_company_id()
returns uuid language sql stable security definer set search_path = '' as $$
  select u.company_id
    from public.app_users u
    left join public.staff s on s.id = u.staff_id
   where u.firebase_uid = private.firebase_uid()
     and (u.role <> 'staff' or s.status = 'Active')
$$;

create or replace function private.my_role()
returns text language sql stable security definer set search_path = '' as $$
  select u.role
    from public.app_users u
    left join public.staff s on s.id = u.staff_id
   where u.firebase_uid = private.firebase_uid()
     and (u.role <> 'staff' or s.status = 'Active')
$$;

create or replace function private.my_staff_id()
returns uuid language sql stable security definer set search_path = '' as $$
  select u.staff_id from public.app_users u where u.firebase_uid = private.firebase_uid()
$$;

create or replace function private.is_owner()
returns boolean language sql stable set search_path = '' as $$
  select coalesce(private.my_role() = 'owner', false)
$$;

create or replace function private.is_superadmin()
returns boolean language sql stable set search_path = '' as $$
  select coalesce(private.my_role() = 'superadmin', false)
$$;

-- Branches I may work in: owner = all of the shop's branches, staff = assigned ones.
create or replace function private.my_branch_ids()
returns uuid[] language sql stable security definer set search_path = '' as $$
  select case
           when u.role = 'owner' then
             coalesce((select array_agg(b.id) from public.branches b where b.company_id = u.company_id), '{}')
           when u.role = 'staff' and s.status = 'Active' then s.assigned_branch_ids
           else '{}'::uuid[]
         end
    from public.app_users u
    left join public.staff s on s.id = u.staff_id
   where u.firebase_uid = private.firebase_uid()
$$;

grant execute on all functions in schema private to authenticated;

-- -----------------------------------------------------------------------------
-- E. PROTECT YOUR REVENUE: shops cannot mark themselves as paid.
--    Only you (super admin), the payment Cloud Function (service key), or the
--    trusted functions below may change licence / billing columns.
-- -----------------------------------------------------------------------------
create or replace function private.protect_company_columns()
returns trigger language plpgsql set search_path = '' as $$
begin
  -- Trusted callers: service key, database owner (inside trusted functions), super admin
  if current_user not in ('authenticated', 'anon') or private.is_superadmin() then
    return new;
  end if;

  if new.id is distinct from old.id
     or new.owner_phone         is distinct from old.owner_phone
     or new.status              is distinct from old.status
     or new.payment_status      is distinct from old.payment_status
     or new.subscription_tier   is distinct from old.subscription_tier
     or new.custom_fee_amount   is distinct from old.custom_fee_amount
     or new.license_starts_at   is distinct from old.license_starts_at
     or new.license_ends_at     is distinct from old.license_ends_at
     or new.trial_ends_at       is distinct from old.trial_ends_at
     or new.lock_reason         is distinct from old.lock_reason
     or new.locked_at           is distinct from old.locked_at
     or new.canceled_at         is distinct from old.canceled_at
     or new.last_payment_id     is distinct from old.last_payment_id
     or new.last_payment_date   is distinct from old.last_payment_date
     or new.pending_utr         is distinct from old.pending_utr
     or new.utr_submitted_at    is distinct from old.utr_submitted_at
     or new.khata_last_number   is distinct from old.khata_last_number
  then
    raise exception 'Licence and billing details can only be changed by Business Saarthi.'
      using errcode = '42501';
  end if;
  return new;
end $$;

create trigger protect_company_columns
before update on public.companies
for each row execute function private.protect_company_columns();

-- -----------------------------------------------------------------------------
-- F. ROW LEVEL SECURITY — each shop sees only its own rows.
-- -----------------------------------------------------------------------------
-- Anonymous visitors get nothing directly (public pages will use safe functions).
revoke all on all tables in schema public from anon;
grant select on public.app_settings to anon;

do $$
declare t text;
begin
  for t in select tablename from pg_tables where schemaname = 'public' loop
    execute format('alter table public.%I enable row level security', t);
  end loop;
end $$;

-- Platform settings: everyone may read pricing; only super admin writes.
create policy "read pricing (public)" on public.app_settings
  for select to anon using (key = 'pricing');
create policy "read settings" on public.app_settings
  for select to authenticated using (true);
create policy "superadmin writes settings" on public.app_settings
  for all to authenticated
  using ((select private.is_superadmin())) with check ((select private.is_superadmin()));

-- Companies
create policy "members read own company" on public.companies
  for select to authenticated
  using (id = (select private.my_company_id()) or (select private.is_superadmin()));
create policy "owner updates own company" on public.companies
  for update to authenticated
  using (id = (select private.my_company_id()) and (select private.is_owner()) or (select private.is_superadmin()))
  with check (id = (select private.my_company_id()) and (select private.is_owner()) or (select private.is_superadmin()));
create policy "superadmin deletes companies" on public.companies
  for delete to authenticated using ((select private.is_superadmin()));
-- (new companies are created only through register_company())

-- App users: see yourself; owner sees the shop's logins
create policy "read own login / shop logins" on public.app_users
  for select to authenticated
  using (firebase_uid = (select private.firebase_uid())
         or (company_id = (select private.my_company_id()) and (select private.is_owner()))
         or (select private.is_superadmin()));

-- Branches: everyone in the shop reads; only owner changes
create policy "members read branches" on public.branches
  for select to authenticated
  using (company_id = (select private.my_company_id()) or (select private.is_superadmin()));
create policy "owner manages branches" on public.branches
  for all to authenticated
  using (company_id = (select private.my_company_id()) and (select private.is_owner()))
  with check (company_id = (select private.my_company_id()) and (select private.is_owner()));

-- Staff records: owner manages; staff read only their own row
create policy "owner manages staff" on public.staff
  for all to authenticated
  using (company_id = (select private.my_company_id()) and (select private.is_owner()))
  with check (company_id = (select private.my_company_id()) and (select private.is_owner()));
create policy "staff read self" on public.staff
  for select to authenticated
  using (id = (select private.my_staff_id()) or (select private.is_superadmin()));

-- Shop-wide data: anyone logged into that shop (owner or active staff)
do $$
declare t text;
begin
  foreach t in array array['company_settings','products_master','suppliers','supplier_transactions',
                           'customers','b2b_clients','expenses']
  loop
    execute format($p$
      create policy "shop members read" on public.%1$I for select to authenticated
        using (company_id = (select private.my_company_id()) or (select private.is_superadmin()));
      create policy "shop members insert" on public.%1$I for insert to authenticated
        with check (company_id = (select private.my_company_id()));
      create policy "shop members update" on public.%1$I for update to authenticated
        using (company_id = (select private.my_company_id()))
        with check (company_id = (select private.my_company_id()));
      create policy "owner deletes" on public.%1$I for delete to authenticated
        using (company_id = (select private.my_company_id()) and (select private.is_owner()));
    $p$, t);
  end loop;
end $$;

-- Khata ledger: staff may add entries, but only the owner may edit or delete them
create policy "shop members read" on public.customer_ledger for select to authenticated
  using (company_id = (select private.my_company_id()) or (select private.is_superadmin()));
create policy "shop members insert" on public.customer_ledger for insert to authenticated
  with check (company_id = (select private.my_company_id()));
create policy "owner updates" on public.customer_ledger for update to authenticated
  using (company_id = (select private.my_company_id()) and (select private.is_owner()))
  with check (company_id = (select private.my_company_id()) and (select private.is_owner()));
create policy "owner deletes" on public.customer_ledger for delete to authenticated
  using (company_id = (select private.my_company_id()) and (select private.is_owner()));

-- Branch data: owner = all branches, staff = only their assigned branches
do $$
declare t text;
begin
  foreach t in array array['inventory','stock_adjustments','pos_drafts','order_sessions','attendance']
  loop
    execute format($p$
      create policy "branch members read" on public.%1$I for select to authenticated
        using ((company_id = (select private.my_company_id()) and branch_id = any((select private.my_branch_ids())::uuid[]))
               or (select private.is_superadmin()));
      create policy "branch members insert" on public.%1$I for insert to authenticated
        with check (company_id = (select private.my_company_id()) and branch_id = any((select private.my_branch_ids())::uuid[]));
      create policy "branch members update" on public.%1$I for update to authenticated
        using (company_id = (select private.my_company_id()) and branch_id = any((select private.my_branch_ids())::uuid[]))
        with check (company_id = (select private.my_company_id()) and branch_id = any((select private.my_branch_ids())::uuid[]));
      create policy "branch members delete" on public.%1$I for delete to authenticated
        using (company_id = (select private.my_company_id()) and branch_id = any((select private.my_branch_ids())::uuid[]));
    $p$, t);
  end loop;
end $$;

-- Bills: staff can create bills, but only the owner can edit or delete them
-- (stops "delete the bill, keep the cash").
do $$
declare t text;
begin
  foreach t in array array['sales','sale_items'] loop
    execute format($p$
      create policy "branch members read" on public.%1$I for select to authenticated
        using ((company_id = (select private.my_company_id()) and branch_id = any((select private.my_branch_ids())::uuid[]))
               or (select private.is_superadmin()));
      create policy "branch members insert" on public.%1$I for insert to authenticated
        with check (company_id = (select private.my_company_id()) and branch_id = any((select private.my_branch_ids())::uuid[]));
      create policy "owner updates" on public.%1$I for update to authenticated
        using (company_id = (select private.my_company_id()) and (select private.is_owner()))
        with check (company_id = (select private.my_company_id()) and (select private.is_owner()));
      create policy "owner deletes" on public.%1$I for delete to authenticated
        using (company_id = (select private.my_company_id()) and (select private.is_owner()));
    $p$, t);
  end loop;
end $$;

-- Staff self-service: leaves & advance requests (staff: own rows; owner: all)
do $$
declare t text;
begin
  foreach t in array array['leaves','advance_requests'] loop
    execute format($p$
      create policy "owner or self read" on public.%1$I for select to authenticated
        using ((company_id = (select private.my_company_id())
                and ((select private.is_owner()) or staff_id = (select private.my_staff_id())))
               or (select private.is_superadmin()));
      create policy "owner or self insert" on public.%1$I for insert to authenticated
        with check (company_id = (select private.my_company_id())
                    and ((select private.is_owner()) or (staff_id = (select private.my_staff_id()) and status = 'PENDING')));
      create policy "owner decides" on public.%1$I for update to authenticated
        using (company_id = (select private.my_company_id()) and (select private.is_owner()))
        with check (company_id = (select private.my_company_id()) and (select private.is_owner()));
      create policy "owner deletes" on public.%1$I for delete to authenticated
        using (company_id = (select private.my_company_id()) and (select private.is_owner()));
    $p$, t);
  end loop;
end $$;

-- Money given to staff & salary: owner manages; staff can see their own
do $$
declare t text;
begin
  foreach t in array array['staff_advances','salary_history'] loop
    execute format($p$
      create policy "owner or self read" on public.%1$I for select to authenticated
        using ((company_id = (select private.my_company_id())
                and ((select private.is_owner()) or staff_id = (select private.my_staff_id())))
               or (select private.is_superadmin()));
      create policy "owner manages" on public.%1$I for all to authenticated
        using (company_id = (select private.my_company_id()) and (select private.is_owner()))
        with check (company_id = (select private.my_company_id()) and (select private.is_owner()));
    $p$, t);
  end loop;
end $$;

-- Subscription receipts: written only by the payment Cloud Function; owner reads
create policy "owner reads receipts" on public.payment_receipts for select to authenticated
  using ((company_id = (select private.my_company_id()) and (select private.is_owner()))
         or (select private.is_superadmin()));

-- Feedback: shop writes, you read & update
create policy "shop sends feedback" on public.shop_feedback for insert to authenticated
  with check (company_id = (select private.my_company_id()) and status = 'PENDING');
create policy "read feedback" on public.shop_feedback for select to authenticated
  using (company_id = (select private.my_company_id()) or (select private.is_superadmin()));
create policy "superadmin updates feedback" on public.shop_feedback for update to authenticated
  using ((select private.is_superadmin())) with check ((select private.is_superadmin()));

-- -----------------------------------------------------------------------------
-- G. TRUSTED FUNCTIONS the app calls (supabase.rpc('name', {...}))
-- -----------------------------------------------------------------------------

-- Sign-up: creates the shop, its Main Branch and the owner login in one go.
-- The phone must match the Firebase account that is logged in.
create or replace function public.register_company(
  p_owner_phone text, p_business_name text, p_email text default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_uid text := private.firebase_uid();
  v_claims jsonb := auth.jwt();
  v_company uuid;
  v_trial_days int;
begin
  if v_uid is null then raise exception 'Not logged in' using errcode = '42501'; end if;
  if exists (select 1 from public.app_users where firebase_uid = v_uid) then
    raise exception 'This login already belongs to a shop' using errcode = '23505';
  end if;
  if coalesce(v_claims ->> 'phone_number', '') <> '+91' || p_owner_phone
     and lower(coalesce(v_claims ->> 'email', '')) <> p_owner_phone || '@businesssaarthi.com' then
    raise exception 'Phone number does not match the logged-in account' using errcode = '42501';
  end if;

  select coalesce((value ->> 'trialDays')::int, 0) into v_trial_days
    from public.app_settings where key = 'pricing';

  insert into public.companies (owner_phone, business_name, email, payment_status, trial_ends_at)
  values (p_owner_phone, p_business_name, lower(nullif(trim(p_email), '')),
          case when coalesce(v_trial_days, 0) > 0 then 'TRIAL' else 'UNPAID' end,
          case when coalesce(v_trial_days, 0) > 0 then now() + make_interval(days => v_trial_days) end)
  returning id into v_company;

  insert into public.branches (company_id, code, name) values (v_company, 'branch_01', 'Main Branch');
  insert into public.app_users (firebase_uid, company_id, role) values (v_uid, v_company, 'owner');
  return v_company;
end $$;

-- Next bill number for a branch — safe even when 5 counters bill at the same second.
create or replace function public.next_bill_number(p_branch_id uuid)
returns text language plpgsql security definer set search_path = '' as $$
declare v_bill text;
begin
  if not (p_branch_id = any(private.my_branch_ids())) then
    raise exception 'No access to this branch' using errcode = '42501';
  end if;
  update public.branches
     set last_bill_number = last_bill_number + 1
   where id = p_branch_id
  returning bill_prefix || last_bill_number into v_bill;
  return v_bill;
end $$;

-- Next khata (customer account) number for the shop.
create or replace function public.next_khata_number()
returns text language plpgsql security definer set search_path = '' as $$
declare v_next int;
begin
  if private.my_company_id() is null then
    raise exception 'Not logged in' using errcode = '42501';
  end if;
  update public.companies
     set khata_last_number = khata_last_number + 1
   where id = private.my_company_id()
  returning khata_last_number into v_next;
  return v_next::text;
end $$;

-- Shop submits UPI payment proof -> 7-day grace period (max once every 30 days).
create or replace function public.submit_payment_utr(p_utr text, p_screenshot_url text default null)
returns timestamptz language plpgsql security definer set search_path = '' as $$
declare
  v_company uuid := private.my_company_id();
  v_grace timestamptz := now() + interval '7 days';
  v_last timestamptz;
begin
  if v_company is null or not private.is_owner() then
    raise exception 'Only the shop owner can submit payment' using errcode = '42501';
  end if;
  if length(coalesce(trim(p_utr), '')) < 6 then
    raise exception 'Please enter a valid UTR number';
  end if;
  select utr_submitted_at into v_last from public.companies where id = v_company;
  if v_last is not null and v_last > now() - interval '30 days' then
    raise exception 'Payment proof was already submitted recently. Please wait for verification.';
  end if;
  update public.companies
     set payment_status = 'PENDING_VERIFICATION',
         pending_utr = trim(p_utr),
         payment_screenshot_url = p_screenshot_url,
         utr_submitted_at = now(),
         license_ends_at = greatest(coalesce(license_ends_at, now()), v_grace),
         trial_ends_at = greatest(coalesce(trial_ends_at, now()), v_grace)
   where id = v_company;
  return v_grace;
end $$;

-- Shop owner cancels their subscription.
create or replace function public.cancel_subscription()
returns void language plpgsql security definer set search_path = '' as $$
begin
  if private.my_company_id() is null or not private.is_owner() then
    raise exception 'Only the shop owner can cancel' using errcode = '42501';
  end if;
  update public.companies
     set payment_status = 'CANCELED_PENDING_REFUND',
         status = 'LOCKED',
         lock_reason = 'Subscription Canceled by User. Refund Pending.',
         canceled_at = now()
   where id = private.my_company_id();
end $$;

-- -----------------------------------------------------------------------------
-- H. REPORT FUNCTIONS — totals are calculated inside the database, so the app
--    receives ONE small row instead of thousands. This is how we stay clear of
--    the 1000-rows-per-request limit for dashboards and reports.
--    (Run as the caller, so the security rules above still apply.)
-- -----------------------------------------------------------------------------
create or replace function public.inventory_stats(p_branch_id uuid default null)
returns table (items bigint, total_qty numeric, stock_value numeric, retail_value numeric,
               out_of_stock bigint, low_stock bigint, expiring_30_days bigint, expired bigint)
language sql stable set search_path = '' as $$
  select count(*),
         coalesce(sum(qty), 0),
         coalesce(sum(qty * cost_per), 0),
         coalesce(sum(qty * coalesce(retail_price, msp)), 0),
         count(*) filter (where qty <= 0),
         count(*) filter (where qty > 0 and qty <= 5),
         count(*) filter (where has_expiry and expiry_date between current_date and current_date + 30),
         count(*) filter (where has_expiry and expiry_date < current_date)
    from public.inventory
   where p_branch_id is null or branch_id = p_branch_id
$$;

create or replace function public.sales_summary(
  p_from timestamptz, p_to timestamptz, p_branch_id uuid default null)
returns table (bills bigint, returns bigint, revenue numeric, gst numeric, cost numeric, profit numeric,
               cash numeric, upi numeric, udhaar numeric)
language sql stable set search_path = '' as $$
  select count(*) filter (where not is_return),
         count(*) filter (where is_return),
         coalesce(sum(total_amount), 0),
         coalesce(sum(total_gst), 0),
         coalesce(sum(total_cost), 0),
         coalesce(sum(profit), 0),
         coalesce(sum(total_amount) filter (where payment_mode = 'CASH'), 0),
         coalesce(sum(total_amount) filter (where payment_mode = 'UPI'), 0),
         coalesce(sum(udhaar_added), 0)
    from public.sales
   where created_at >= p_from and created_at < p_to
     and (p_branch_id is null or branch_id = p_branch_id)
$$;

-- Day-by-day sales for charts (one row per day, not per bill)
create or replace function public.sales_by_day(
  p_from timestamptz, p_to timestamptz, p_branch_id uuid default null)
returns table (day date, bills bigint, revenue numeric, profit numeric)
language sql stable set search_path = '' as $$
  select (created_at at time zone 'Asia/Kolkata')::date,
         count(*), coalesce(sum(total_amount), 0), coalesce(sum(profit), 0)
    from public.sales
   where created_at >= p_from and created_at < p_to
     and (p_branch_id is null or branch_id = p_branch_id)
   group by 1 order by 1
$$;

-- Khata totals: how much all customers owe, and all suppliers are owed
create or replace function public.khata_totals()
returns table (customers_owe numeric, customers_with_dues bigint,
               suppliers_owed numeric, suppliers_with_dues bigint)
language sql stable set search_path = '' as $$
  select (select coalesce(sum(total_udhaar), 0) from public.customers where total_udhaar > 0),
         (select count(*) from public.customers where total_udhaar > 0),
         (select coalesce(sum(balance_due), 0) from public.suppliers where balance_due > 0),
         (select count(*) from public.suppliers where balance_due > 0)
$$;

revoke execute on all functions in schema public from public, anon;
grant execute on all functions in schema public to authenticated;
