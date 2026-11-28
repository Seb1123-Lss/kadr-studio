-- Apply after credits.sql. Old application deployments use this same role.
-- Deny new paid reservations while keeping the existing account ledger readable.
begin;

revoke execute on function public.kadr_reserve(uuid, uuid, text, text, integer)
    from public, anon, authenticated, service_role;

commit;
