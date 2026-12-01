-- =============================================================================
-- STEP 1c: fixes suggested by Supabase's performance advisor
-- =============================================================================

-- Indexes for the shop+branch links on bills and stock corrections
create index on public.sales (company_id, branch_id);
create index on public.stock_adjustments (company_id, branch_id);

-- Split "for all" rules into insert / update / delete so that reads are
-- checked by ONE rule only (faster on big tables).
do $$
declare
  r record;
begin
  for r in select * from (values
      ('app_settings',   'superadmin writes settings', '(select private.is_superadmin())'),
      ('branches',       'owner manages branches',     '(company_id = (select private.my_company_id()) and (select private.is_owner()))'),
      ('staff',          'owner manages staff',        '(company_id = (select private.my_company_id()) and (select private.is_owner()))'),
      ('staff_advances', 'owner manages',              '(company_id = (select private.my_company_id()) and (select private.is_owner()))'),
      ('salary_history', 'owner manages',              '(company_id = (select private.my_company_id()) and (select private.is_owner()))')
    ) as v(tbl, pol, cond)
  loop
    execute format('drop policy %I on public.%I', r.pol, r.tbl);
    execute format('create policy "write: insert" on public.%I for insert to authenticated with check (%s)', r.tbl, r.cond);
    execute format('create policy "write: update" on public.%I for update to authenticated using (%s) with check (%s)', r.tbl, r.cond, r.cond);
    execute format('create policy "write: delete" on public.%I for delete to authenticated using (%s)', r.tbl, r.cond);
  end loop;
end $$;

-- Staff table: one combined read rule (owner sees all staff, staff see themselves)
drop policy "staff read self" on public.staff;
create policy "read staff" on public.staff for select to authenticated
  using ((company_id = (select private.my_company_id()) and (select private.is_owner()))
         or id = (select private.my_staff_id())
         or (select private.is_superadmin()));
