-- =============================================================================
-- BUSINESS SAARTHI — SUPABASE DATABASE (STEP 1: CORE SCHEMA)
--
-- Hosting + login stay on Firebase. Data lives here.
-- Supabase trusts Firebase login tokens ("Third-party auth: Firebase").
-- The Firebase user id arrives as auth.jwt()->>'sub'.
--
-- Every row carries company_id, so one shop can never see another shop's data.
-- Branch-level rows also carry branch_id, so staff only see their branches.
-- =============================================================================

-- Replace the old, empty draft tables from an earlier attempt.
drop table if exists public.sale_items, public.sales, public.customer_ledger,
  public.customers, public.inventory, public.products_master, public.suppliers,
  public.branches, public.shop_profiles, public.companies cascade;

create extension if not exists pg_trgm with schema extensions;

-- Internal helper functions live in "private" (not reachable through the API).
create schema if not exists private;
revoke all on schema private from public, anon;
grant usage on schema private to authenticated;

-- Keeps updated_at current on every edit.
create or replace function private.touch_updated_at()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.updated_at := now();
  return new;
end $$;

-- =============================================================================
-- 1. PLATFORM-WIDE (owned by you, the software owner)
-- =============================================================================

-- Global settings: key 'pricing' {monthlyFee, annualFee}, 'master_taxonomy' {...}
create table public.app_settings (
  key         text primary key,
  value       jsonb not null default '{}'::jsonb,
  updated_at  timestamptz not null default now()
);

-- =============================================================================
-- 2. COMPANIES (one row per shop / business = the "tenant")
-- =============================================================================
create table public.companies (
  id                     uuid primary key default gen_random_uuid(),
  owner_phone            text not null unique check (owner_phone ~ '^[0-9]{10}$'),
  business_name          text not null,
  email                  text,
  store_slug             text unique,                -- public online-order link
  tagline                text,
  owners                 text[] not null default '{}',
  phone_numbers          text[] not null default '{}',
  address                text,
  state                  text,
  pin_code               text,
  gst_number             text,
  tan_number             text,
  fssai_number           text,
  drug_license_number    text,
  upi_ids                text[] not null default '{}',
  invoice_terms          text[] not null default '{}',
  active_departments     text[] not null default '{}',
  roles                  text[] not null default '{}',
  expense_categories     text[] not null default '{}',
  khata_last_number      integer not null default 1000,

  -- Subscription / billing. PROTECTED: shops cannot change these themselves
  -- (see trigger below). Only you (super admin) or the payment function can.
  status                 text not null default 'ACTIVE' check (status in ('ACTIVE','LOCKED')),
  payment_status         text not null default 'UNPAID',
  subscription_tier      text,
  custom_fee_amount      numeric(12,2),
  license_starts_at      timestamptz,
  license_ends_at        timestamptz,
  trial_ends_at          timestamptz,
  lock_reason            text,
  locked_at              timestamptz,
  canceled_at            timestamptz,
  last_payment_id        text,
  last_payment_date      timestamptz,

  -- Manual UPI payment proof (the shop CAN submit these)
  pending_utr            text,
  payment_screenshot_url text,
  utr_submitted_at       timestamptz,

  last_login_time        timestamptz,
  current_session_id     text,
  extra                  jsonb not null default '{}'::jsonb,  -- any future field
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now()
);
create unique index companies_email_key on public.companies (lower(email)) where email is not null;

-- =============================================================================
-- 3. WHO IS LOGGED IN  (Firebase user id -> shop + role)
-- =============================================================================
create table public.app_users (
  firebase_uid  text primary key,
  company_id    uuid references public.companies(id) on delete cascade,
  role          text not null check (role in ('owner','staff','superadmin')),
  staff_id      uuid,                       -- set when role = 'staff'
  created_at    timestamptz not null default now(),
  check (role = 'superadmin' or company_id is not null),
  check (role <> 'staff' or staff_id is not null)
);
create index app_users_company_idx on public.app_users (company_id);

-- =============================================================================
-- 4. BRANCHES
-- =============================================================================
create table public.branches (
  id                     uuid primary key default gen_random_uuid(),
  company_id             uuid not null references public.companies(id) on delete cascade,
  code                   text,                        -- old id, e.g. 'branch_01'
  name                   text not null,
  location               text,
  bill_prefix            text not null default 'BILL-',
  last_bill_number       integer not null default 0,
  master_lat             double precision,
  master_lng             double precision,
  allowed_radius_meters  integer not null default 50,
  status                 text not null default 'active' check (status in ('active','inactive')),
  extra                  jsonb not null default '{}'::jsonb,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, code)
);

-- =============================================================================
-- 5. STAFF
-- =============================================================================
create table public.staff (
  id                    uuid primary key default gen_random_uuid(),
  company_id            uuid not null references public.companies(id) on delete cascade,
  name                  text not null,
  phone                 text not null check (phone ~ '^[0-9]{10}$'),
  role                  text not null default 'Staff',
  assigned_branch_ids   uuid[] not null default '{}',
  permissions           jsonb not null default '{}'::jsonb,
  base_salary           numeric(12,2) not null default 0,
  hourly_ot_rate        numeric(12,2) not null default 0,
  allowed_paid_leaves   numeric(5,1) not null default 2,
  sales_incentive_type  text not null default 'none' check (sales_incentive_type in ('none','flat','percent')),
  sales_incentive_val   numeric(12,2) not null default 0,
  upi_id                text,
  address               text,
  govt_id_ref           text,
  status                text not null default 'Active',
  pending_advance       numeric(12,2) not null default 0,
  bound_device_id       text,
  device_bound_at       timestamptz,
  last_login_time       timestamptz,
  current_session_id    text,
  termination_reason    text,
  terminated_on         timestamptz,
  extra                 jsonb not null default '{}'::jsonb,
  joined_at             timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, phone)
);

alter table public.app_users
  add constraint app_users_staff_fk foreign key (company_id, staff_id)
  references public.staff(company_id, id) on delete cascade;

-- =============================================================================
-- 6. SHOP SETTINGS (store_deals, khata, local_taxonomy, params, ...)
-- =============================================================================
create table public.company_settings (
  company_id  uuid not null references public.companies(id) on delete cascade,
  key         text not null,
  value       jsonb not null default '{}'::jsonb,
  updated_at  timestamptz not null default now(),
  primary key (company_id, key)
);

-- =============================================================================
-- 7. PRODUCTS & STOCK
-- =============================================================================
-- Shop-wide product catalogue (one row per barcode)
create table public.products_master (
  id           uuid primary key default gen_random_uuid(),
  company_id   uuid not null references public.companies(id) on delete cascade,
  barcode      text not null,
  name         text not null,
  hsn_code     text,
  department   text not null default 'General',
  category     text,
  sub_category text,
  unit         text not null default 'PCS',
  cost_per     numeric(14,2) not null default 0,
  msp          numeric(14,2) not null default 0,
  gst_rate     numeric(5,2) not null default 0,
  has_expiry   boolean not null default false,
  extra        jsonb not null default '{}'::jsonb,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (company_id, barcode)
);

-- Stock per branch (one row per item / batch)
create table public.inventory (
  id                  uuid primary key default gen_random_uuid(),
  company_id          uuid not null references public.companies(id) on delete cascade,
  branch_id           uuid not null,
  barcode             text not null,
  name                text not null,
  hsn_code            text,
  department          text not null default 'General',
  category            text,
  sub_category        text,
  unit                text not null default 'PCS',
  qty                 numeric(14,3) not null default 0,
  cost_per            numeric(14,2) not null default 0,
  msp                 numeric(14,2) not null default 0,
  retail_price        numeric(14,2),
  wholesale_price     numeric(14,2),
  mrp_print           numeric(14,2),
  alt_msp             numeric(14,2),
  gst_rate            numeric(5,2) not null default 0,
  batch_number        text,
  expiry_date         date,
  has_expiry          boolean not null default false,
  supplier_id         uuid,
  bill_num            text,
  is_system_barcode   boolean not null default false,
  needs_price_review  boolean not null default false,
  is_wholesale        boolean not null default false,
  is_bulk             boolean not null default false,
  item_type           text not null default 'standard' check (item_type in ('standard','multi_unit','combo')),
  bulk_multiplier     numeric(14,3),
  bulk_unit_name      text,
  multi_units         jsonb,     -- pack definitions
  combo_components    jsonb,     -- [{inventoryId, qty}]
  custom_params       jsonb,     -- size / colour / brand
  offer               jsonb,     -- item-level discount / BOGO
  extra               jsonb not null default '{}'::jsonb,
  entry_date          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (company_id, id),
  foreign key (company_id, branch_id) references public.branches(company_id, id) on delete cascade
);

-- Manual stock corrections (audit trail)
create table public.stock_adjustments (
  id            uuid primary key default gen_random_uuid(),
  company_id    uuid not null references public.companies(id) on delete cascade,
  branch_id     uuid not null,
  inventory_id  uuid,
  name          text,
  old_qty       numeric(14,3),
  new_qty       numeric(14,3),
  diff          numeric(14,3),
  reason        text,
  done_by       text,
  created_at    timestamptz not null default now(),
  foreign key (company_id, branch_id) references public.branches(company_id, id) on delete cascade,
  foreign key (company_id, inventory_id) references public.inventory(company_id, id) on delete set null (inventory_id)
);

-- =============================================================================
-- 8. SUPPLIERS (what the shop owes)
-- =============================================================================
create table public.suppliers (
  id             uuid primary key default gen_random_uuid(),
  company_id     uuid not null references public.companies(id) on delete cascade,
  business_name  text not null,
  owner_name     text,
  phone_numbers  text[] not null default '{}',
  gst_number     text,
  upi_id         text,
  address        text,
  balance_due    numeric(14,2) not null default 0,   -- auto-updated by trigger
  extra          jsonb not null default '{}'::jsonb,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  unique (company_id, id)
);

alter table public.inventory
  add constraint inventory_supplier_fk foreign key (company_id, supplier_id)
  references public.suppliers(company_id, id) on delete set null (supplier_id);

create table public.supplier_transactions (
  id                uuid primary key default gen_random_uuid(),
  company_id        uuid not null references public.companies(id) on delete cascade,
  supplier_id       uuid not null,
  branch_id         uuid,
  type              text not null check (type in ('Purchase','Payment')),
  bill_num          text,
  amount            numeric(14,2) not null check (amount >= 0),
  mode              text,
  ref_id            text,
  bill_image_url    text,
  bill_date         date,
  entered_by        text,
  entered_by_role   text,
  entered_by_phone  text,
  status            text,
  extra             jsonb not null default '{}'::jsonb,
  created_at        timestamptz not null default now(),
  foreign key (company_id, supplier_id) references public.suppliers(company_id, id) on delete cascade,
  foreign key (company_id, branch_id) references public.branches(company_id, id) on delete set null (branch_id)
);

-- =============================================================================
-- 9. CUSTOMERS, UDHAAR KHATA, B2B BUYERS
-- =============================================================================
create table public.customers (
  id             uuid primary key default gen_random_uuid(),
  company_id     uuid not null references public.companies(id) on delete cascade,
  phone          text not null check (phone ~ '^[0-9]{10}$'),
  name           text not null,
  khata_number   text,
  state          text,
  total_udhaar   numeric(14,2) not null default 0,   -- auto-updated by trigger
  extra          jsonb not null default '{}'::jsonb,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, phone)
);

-- balance_change: + increases what the customer owes, - reduces it
create table public.customer_ledger (
  id              uuid primary key default gen_random_uuid(),
  company_id      uuid not null references public.companies(id) on delete cascade,
  customer_id     uuid not null,
  sale_id         uuid,
  type            text not null check (type in ('PURCHASE','PAYMENT','REFUND','ADJUSTMENT')),
  bill_number     text,
  bill_amount     numeric(14,2) not null default 0,
  amount_paid     numeric(14,2) not null default 0,
  balance_change  numeric(14,2) not null default 0,
  note            text,
  created_by      text,
  created_at      timestamptz not null default now(),
  foreign key (company_id, customer_id) references public.customers(company_id, id) on delete cascade
);

create table public.b2b_clients (
  id              uuid primary key default gen_random_uuid(),
  company_id      uuid not null references public.companies(id) on delete cascade,
  business_name   text not null,
  gstin           text,
  is_urd          boolean not null default false,
  phone           text not null,
  contact_person  text,
  state           text not null,
  address         text,
  pincode         text,
  extra           jsonb not null default '{}'::jsonb,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (company_id, phone)
);

-- =============================================================================
-- 10. SALES (POS bills), BILL LINES, DRAFTS, ONLINE ORDERS
-- =============================================================================
create table public.sales (
  id                      uuid primary key default gen_random_uuid(),
  company_id              uuid not null references public.companies(id) on delete cascade,
  branch_id               uuid not null,
  bill_number             text not null,
  invoice_type            text not null default 'B2C' check (invoice_type in ('B2C','B2B')),
  payment_mode            text not null,
  is_return               boolean not null default false,
  original_sale_id        uuid,
  customer_id             uuid,
  customer_name           text,
  customer_phone          text,
  customer_state          text,
  khata_number            text,
  b2b_buyer               jsonb,
  is_igst                 boolean not null default false,
  total_amount            numeric(14,2) not null,
  total_cost              numeric(14,2) not null default 0,
  total_gst               numeric(14,2) not null default 0,
  profit                  numeric(14,2) not null default 0,
  cash_paid               numeric(14,2) not null default 0,
  udhaar_added            numeric(14,2) not null default 0,
  global_deal_discount    numeric(14,2) not null default 0,
  global_deal_description text,
  cart_discount           jsonb,
  cart_charge             jsonb,
  shop_snapshot           jsonb,   -- shop name/GST/address as printed on this bill
  staff_id                uuid,
  staff_name              text,
  owner_name              text,
  extra                   jsonb not null default '{}'::jsonb,
  created_at              timestamptz not null default now(),
  unique (company_id, id),
  foreign key (company_id, branch_id) references public.branches(company_id, id) on delete cascade,
  foreign key (company_id, customer_id) references public.customers(company_id, id) on delete set null (customer_id),
  foreign key (company_id, original_sale_id) references public.sales(company_id, id) on delete set null (original_sale_id)
);

alter table public.customer_ledger
  add constraint customer_ledger_sale_fk foreign key (company_id, sale_id)
  references public.sales(company_id, id) on delete set null (sale_id);

create table public.sale_items (
  id             uuid primary key default gen_random_uuid(),
  company_id     uuid not null,
  branch_id      uuid not null,
  sale_id        uuid not null,
  inventory_id   uuid,
  barcode        text,
  name           text not null,
  hsn_code       text,
  department     text,
  category       text,
  unit           text not null default 'PCS',
  qty            numeric(14,3) not null,
  unit_price     numeric(14,2) not null,
  cost_per       numeric(14,2) not null default 0,
  gst_rate       numeric(5,2) not null default 0,
  gst_amount     numeric(14,2) not null default 0,
  line_total     numeric(14,2) not null,
  is_pack_mode   boolean not null default false,
  pack_size      numeric(14,3) not null default 1,
  is_loose       boolean not null default false,
  is_combo       boolean not null default false,
  custom_params  jsonb,
  extra          jsonb not null default '{}'::jsonb,   -- full cart line as sent by POS
  created_at     timestamptz not null default now(),
  foreign key (company_id, sale_id) references public.sales(company_id, id) on delete cascade,
  foreign key (company_id, branch_id) references public.branches(company_id, id) on delete cascade
);

create table public.pos_drafts (
  id              uuid primary key default gen_random_uuid(),
  company_id      uuid not null references public.companies(id) on delete cascade,
  branch_id       uuid not null,
  note            text not null default '',
  customer_name   text,
  customer_phone  text,
  items           jsonb not null default '[]'::jsonb,
  total_amount    numeric(14,2) not null default 0,
  cart_discount   jsonb,
  cart_charge     jsonb,
  created_at      timestamptz not null default now(),
  foreign key (company_id, branch_id) references public.branches(company_id, id) on delete cascade
);

-- Orders placed by customers from the public order page
create table public.order_sessions (
  id              uuid primary key default gen_random_uuid(),
  company_id      uuid not null references public.companies(id) on delete cascade,
  branch_id       uuid not null,
  order_ref       text,
  status          text not null default 'SUBMITTED',
  customer_name   text,
  customer_phone  text,
  items           jsonb not null default '[]'::jsonb,
  total_amount    numeric(14,2) not null default 0,
  cart_discount   jsonb,
  cart_charge     jsonb,
  extra           jsonb not null default '{}'::jsonb,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  foreign key (company_id, branch_id) references public.branches(company_id, id) on delete cascade
);

-- =============================================================================
-- 11. EXPENSES
-- =============================================================================
create table public.expenses (
  id            uuid primary key default gen_random_uuid(),
  company_id    uuid not null references public.companies(id) on delete cascade,
  branch_id     uuid,
  category      text not null,
  amount        numeric(14,2) not null,
  vendor        text not null default '',
  method        text not null,
  status        text not null default 'APPROVED' check (status in ('PENDING','APPROVED','REJECTED')),
  receipt_url   text,
  submitted_by  text,
  is_auto       boolean not null default false,
  notes         text,
  extra         jsonb not null default '{}'::jsonb,
  expense_date  timestamptz not null default now(),
  actioned_at   timestamptz,
  created_at    timestamptz not null default now(),
  foreign key (company_id, branch_id) references public.branches(company_id, id) on delete set null (branch_id)
);

-- =============================================================================
-- 12. STAFF: ATTENDANCE, LEAVES, ADVANCES, SALARY
-- =============================================================================
create table public.attendance (
  id                uuid primary key default gen_random_uuid(),
  company_id        uuid not null references public.companies(id) on delete cascade,
  branch_id         uuid not null,
  staff_id          uuid not null,
  staff_name        text not null,
  branch_name       text,
  date_str          text not null,
  time_str          text not null,
  type              text not null check (type in ('PUNCH_IN','PUNCH_OUT')),
  distance_meters   double precision,
  selfie_photo_url  text,
  extra             jsonb not null default '{}'::jsonb,
  created_at        timestamptz not null default now(),
  foreign key (company_id, branch_id) references public.branches(company_id, id) on delete cascade,
  foreign key (company_id, staff_id) references public.staff(company_id, id) on delete cascade
);

create table public.leaves (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null references public.companies(id) on delete cascade,
  staff_id    uuid not null,
  staff_name  text not null,
  leave_type  text not null,
  start_date  date not null,
  end_date    date not null,
  reason      text,
  status      text not null default 'PENDING' check (status in ('PENDING','APPROVED','REJECTED')),
  created_at  timestamptz not null default now(),
  actioned_at timestamptz,
  foreign key (company_id, staff_id) references public.staff(company_id, id) on delete cascade
);

create table public.advance_requests (
  id               uuid primary key default gen_random_uuid(),
  company_id       uuid not null references public.companies(id) on delete cascade,
  staff_id         uuid not null,
  staff_name       text not null,
  amount           numeric(12,2) not null check (amount > 0),
  approved_amount  numeric(12,2),
  reason           text,
  status           text not null default 'PENDING' check (status in ('PENDING','APPROVED','REJECTED')),
  requested_at     timestamptz not null default now(),
  approved_at      timestamptz,
  foreign key (company_id, staff_id) references public.staff(company_id, id) on delete cascade
);

create table public.staff_advances (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null references public.companies(id) on delete cascade,
  staff_id    uuid not null,
  amount      numeric(12,2) not null,
  mode        text not null,
  type        text not null default 'GIVEN',
  note        text,
  created_at  timestamptz not null default now(),
  foreign key (company_id, staff_id) references public.staff(company_id, id) on delete cascade
);

create table public.salary_history (
  id            uuid primary key default gen_random_uuid(),
  company_id    uuid not null references public.companies(id) on delete cascade,
  staff_id      uuid not null,
  period_start  date not null,
  period_end    date not null,
  amount        numeric(12,2) not null,
  base          numeric(12,2) not null,
  ot            numeric(12,2) not null default 0,
  incentive     numeric(12,2) not null default 0,
  leave_deduct  numeric(12,2) not null default 0,
  adv_deduct    numeric(12,2) not null default 0,
  method        text not null,
  extra         jsonb not null default '{}'::jsonb,
  created_at    timestamptz not null default now(),
  foreign key (company_id, staff_id) references public.staff(company_id, id) on delete cascade
);

-- =============================================================================
-- 13. YOUR BUSINESS: SUBSCRIPTION RECEIPTS & SHOP FEEDBACK
-- =============================================================================
create table public.payment_receipts (
  id           uuid primary key default gen_random_uuid(),
  company_id   uuid not null references public.companies(id) on delete cascade,
  payment_id   text not null unique,
  plan_type    text not null,
  amount_paid  numeric(12,2),
  valid_until  timestamptz,
  method       text,
  status       text not null default 'SUCCESS',
  created_at   timestamptz not null default now()
);

create table public.shop_feedback (
  id             uuid primary key default gen_random_uuid(),
  company_id     uuid not null references public.companies(id) on delete cascade,
  shop_name      text,
  feedback_text  text not null,
  status         text not null default 'PENDING',
  created_at     timestamptz not null default now()
);
