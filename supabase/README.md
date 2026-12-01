# Supabase database (Business Saarthi)

- **Project:** "Inventory Portal" (`tgfxahzocugrbrjdjikp`, Mumbai region)
- **Hosting and login:** Firebase. **Data:** Supabase (Postgres).
- Supabase accepts Firebase login tokens (third-party auth). The Firebase user id is `auth.jwt()->>'sub'`.

## Files
| File | What it does |
|---|---|
| `migrations/20261201000001_core_schema.sql` | All 26 tables |
| `migrations/20261201000002_security_and_functions.sql` | Indexes, automatic balances, security rules (RLS), app functions |
| `migrations/20261201000003_advisor_fixes.sql` | Speed fixes from the Supabase advisor |
| `migrations/20261201000004_razorpay_only.sql` | Removes manual UPI proof (Razorpay only) |
| `migrations/20261201000005_server_register_company.sql` | Server-only sign-up used by the `registerOwner` Cloud Function |

## How access works
- `app_users` links a Firebase user to a shop (`company_id`) and a role: `owner`, `staff` or `superadmin`.
- Every table has `company_id`, so a shop can only see its own rows.
- Branch tables (inventory, sales, attendance, ...) also check `branch_id`. Owners see all branches; staff see only `staff.assigned_branch_ids`.
- Staff can create bills and khata entries but cannot edit or delete them (owner only).
- Staff whose `status` is not `Active` lose all access immediately.
- Licence/billing columns on `companies` cannot be changed by shops. Only the super admin, the service key (Cloud Functions) or the trusted functions below can change them.

## Functions the app calls (`supabase.rpc(...)`)
| Function | Use |
|---|---|
| `register_company(p_owner_phone, p_business_name, p_email)` | New shop sign-up (creates shop, Main Branch and owner login) |
| `next_bill_number(p_branch_id)` | Next bill number, safe with many counters |
| `next_khata_number()` | Next customer khata number |
| `cancel_subscription()` | Owner cancels |
| `inventory_stats(p_branch_id)` | Stock totals for dashboards |
| `sales_summary(p_from, p_to, p_branch_id)` | Sales/profit totals for a period |
| `sales_by_day(p_from, p_to, p_branch_id)` | Daily chart data |
| `khata_totals()` | Total udhaar owed by customers and to suppliers |

## Server-only functions (Cloud Functions with the service key)
| Function | Use |
|---|---|
| `server_register_company(...)` | Called by `registerOwner` after phone OTP: creates shop + Main Branch, links the owner's Firebase logins in `app_users` |

The Cloud Functions read the key from Secret Manager secret `SUPABASE_SERVICE_KEY`.

## Rules for app code (to avoid the 1000-row limit)
Supabase returns at most 1000 rows per request. Keep that limit; write the app around it:
1. **Totals and reports:** call the report functions above. Never download all rows to add them up.
2. **Lists (stock, bills, khata):** load one page at a time with `.range(from, to)` (e.g. 50 rows), plus search.
3. **Exports (Excel/PDF of everything):** loop through pages of 1000 until fewer than 1000 come back.
4. `customers.total_udhaar` and `suppliers.balance_due` update automatically from their ledgers, so read the balance directly.
