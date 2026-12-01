-- =============================================================================
-- Subscriptions are paid only through Razorpay. Remove the manual UPI proof
-- (7-day grace period) function.
-- =============================================================================
drop function if exists public.submit_payment_utr(text, text);
