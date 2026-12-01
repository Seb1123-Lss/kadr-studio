-- Apply after credits.sql. Use the dashboard SQL editor to assign the operator's
-- verified Auth UUID. Only the database administrator can change this assignment.
begin;

create table if not exists public.kadr_operator (
    singleton boolean primary key default true check (singleton),
    user_id uuid not null unique references auth.users(id)
);

create table if not exists public.kadr_purchases (
    session_id text primary key check (length(session_id) between 1 and 255),
    payment_id text not null unique check (length(payment_id) between 1 and 255),
    user_id uuid not null references auth.users(id),
    amount integer not null check (amount > 0),
    currency text not null check (currency ~ '^[a-z]{3}$'),
    credits integer not null check (credits between 1 and 1000000),
    settled_at timestamptz not null default clock_timestamp()
);
create index if not exists kadr_purchases_by_user on public.kadr_purchases(user_id);
-- The administrator reconciles a refund/dispute against its receipt before marking
-- it reviewed. Revoked credits stay excluded, even after the account is reopened.
alter table public.kadr_purchases add column if not exists revoked_credits integer not null default 0
    check (revoked_credits between 0 and credits);
create table if not exists public.kadr_payment_holds (
    event_id text primary key,
    payment_id text not null,
    reason text not null check (reason in ('refund','dispute')),
    received_at timestamptz not null default clock_timestamp(),
    reviewed_at timestamptz
);
create index if not exists kadr_pending_holds on public.kadr_payment_holds(payment_id) where reviewed_at is null;
alter table public.kadr_jobs add column if not exists customer_paid boolean not null default false;
alter table public.kadr_operator enable row level security;
alter table public.kadr_purchases enable row level security;
alter table public.kadr_payment_holds enable row level security;
revoke all on public.kadr_operator, public.kadr_purchases, public.kadr_payment_holds from public, anon, authenticated, service_role;
grant select on public.kadr_operator to service_role;
-- The deployed API reads these tables and performs every write via the ledger RPCs.
revoke all on public.kadr_wallets, public.kadr_credit_entries, public.kadr_jobs from service_role;
grant select on public.kadr_wallets, public.kadr_credit_entries, public.kadr_jobs to service_role;

-- This lock also prevents an administrator changing the operator while a charge
-- or a purchase is in progress. Missing operator configuration closes both paths.
create or replace function public.kadr_require_customer(p_user uuid)
returns void language plpgsql security definer set search_path='' as $$
declare operator_id uuid;
begin
    select user_id into operator_id from public.kadr_operator where singleton for share;
    if not found then raise exception 'operator_unconfigured'; end if;
    if p_user is null then raise exception 'invalid_user'; end if;
    if p_user = operator_id then raise exception 'owner_local_only'; end if;
end $$;

create or replace function public.kadr_payment_review(p_user uuid)
returns boolean language sql stable security definer set search_path='' as $$
    select exists (select from public.kadr_purchases p join public.kadr_payment_holds h using(payment_id)
                   where p.user_id=p_user and h.reviewed_at is null);
$$;

-- A refund or dispute can be delivered before the successful payment webhook.
-- Serialize both by payment ID and acquire the account wallet lock when known.
create or replace function public.kadr_hold_payment(p_payment text, p_event text, p_reason text)
returns void language plpgsql security definer set search_path='' as $$
begin
    if p_payment is null or length(btrim(p_payment)) not between 1 and 255
        or p_event is null or length(btrim(p_event)) not between 1 and 255
        or p_reason is null or p_reason not in ('refund','dispute') then raise exception 'invalid_receipt'; end if;
    perform pg_advisory_xact_lock(hashtextextended('kadr-payment/' || p_payment, 0));
    perform 1 from public.kadr_wallets w join public.kadr_purchases p using(user_id)
        where p.payment_id=p_payment for update of w;
    insert into public.kadr_payment_holds(event_id,payment_id,reason) values(p_event,p_payment,p_reason)
        on conflict do nothing;
    if not found and not exists (select from public.kadr_payment_holds
        where event_id=p_event and payment_id=p_payment and reason=p_reason) then raise exception 'receipt_conflict'; end if;
end $$;

-- Historical grants and historical failed jobs can never fund a new customer job.
-- Reservations count immediately. The existing terminal failure transition releases
-- a reservation once, even when the provider retries its notification.
create or replace function public.kadr_customer_balance(p_user uuid)
returns integer language sql stable security definer set search_path='' as $$
    select case when exists (select from public.kadr_operator where singleton and user_id <> p_user)
        and not public.kadr_payment_review(p_user)
        then greatest(0, coalesce((select sum(credits-revoked_credits) from public.kadr_purchases where user_id=p_user), 0)
            - coalesce((select sum(credits) from public.kadr_jobs
                        where user_id=p_user and customer_paid and status <> 'failed'), 0))::integer
        else 0 end;
$$;

-- Called only after the backend verifies the provider's paid checkout event.
-- One session and one payment may each fund at most one wallet, across all users.
create or replace function public.kadr_settle_purchase(
    p_user uuid, p_session text, p_payment text, p_amount integer, p_currency text, p_credits integer)
returns integer language plpgsql security definer set search_path='' as $$
declare receipt public.kadr_purchases%rowtype;
begin
    perform public.kadr_require_customer(p_user);
    if p_session is null or length(btrim(p_session)) not between 1 and 255
        or p_payment is null or length(btrim(p_payment)) not between 1 and 255
        or p_amount is null or p_amount <= 0 or p_currency is null or p_currency !~ '^[a-z]{3}$'
        or p_credits is null or p_credits not between 1 and 1000000 then
        raise exception 'invalid_receipt';
    end if;
    perform pg_advisory_xact_lock(hashtextextended('kadr-payment/' || p_payment, 0));
    insert into public.kadr_wallets(user_id) values(p_user) on conflict do nothing;
    perform 1 from public.kadr_wallets where user_id=p_user for update;
    insert into public.kadr_purchases(session_id,payment_id,user_id,amount,currency,credits)
        values(p_session,p_payment,p_user,p_amount,p_currency,p_credits) on conflict do nothing;
    if found then
        insert into public.kadr_credit_entries(user_id,event_key,delta)
            values(p_user,'payment/' || p_session,p_credits);
        update public.kadr_wallets set balance=balance+p_credits where user_id=p_user;
    else
        select * into receipt from public.kadr_purchases where session_id=p_session;
        if not found or row(receipt.user_id, receipt.payment_id, receipt.amount, receipt.currency, receipt.credits)
            is distinct from row(p_user,p_payment,p_amount,p_currency,p_credits) then
            raise exception 'receipt_conflict';
        end if;
    end if;
    return public.kadr_customer_balance(p_user);
end $$;

create or replace function public.kadr_customer_reserve(
    p_user uuid,p_request uuid,p_prompt text,p_op text,p_expected_credits integer)
returns jsonb language plpgsql security definer set search_path='' as $$
declare previous public.kadr_jobs%rowtype; reservation jsonb; available integer;
begin
    perform public.kadr_require_customer(p_user);
    if p_expected_credits is null or p_expected_credits is distinct from
       (case p_op when 'txt2img' then 4 when 'txt2video' then 42 end) then
        raise exception 'invalid_offer';
    end if;
    insert into public.kadr_wallets(user_id) values(p_user) on conflict do nothing;
    perform 1 from public.kadr_wallets where user_id=p_user for update;
    if public.kadr_payment_review(p_user) then raise exception 'payment_review'; end if;
    available := public.kadr_customer_balance(p_user);
    select * into previous from public.kadr_jobs where user_id=p_user and request_id=p_request;
    if found then
        if not previous.customer_paid or row(previous.op,previous.prompt,previous.credits)
            is distinct from row(p_op,p_prompt,p_expected_credits) then raise exception 'request_conflict'; end if;
        return jsonb_build_object('job',to_jsonb(previous),'balance',available,'dispatch',false);
    end if;
    if available < p_expected_credits then raise exception 'insufficient_credits'; end if;
    -- Reuse the original definer-owned ledger transaction, idempotency and rate limit.
    -- Its direct service_role grant stays revoked, including for old deployments.
    reservation := public.kadr_reserve(p_user,p_request,p_prompt,p_op,p_expected_credits);
    update public.kadr_jobs set customer_paid=true where id=(reservation->'job'->>'id')::uuid
        returning * into previous;
    return jsonb_build_object('job',to_jsonb(previous),'balance',available-p_expected_credits,'dispatch',true);
end $$;

revoke all on function public.kadr_reserve(uuid,uuid,text,text,integer),
    public.kadr_require_customer(uuid), public.kadr_customer_balance(uuid),
    public.kadr_payment_review(uuid), public.kadr_hold_payment(text,text,text),
    public.kadr_settle_purchase(uuid,text,text,integer,text,integer),
    public.kadr_customer_reserve(uuid,uuid,text,text,integer) from public,anon,authenticated,service_role;
grant execute on function public.kadr_customer_balance(uuid),
    public.kadr_payment_review(uuid), public.kadr_hold_payment(text,text,text),
    public.kadr_settle_purchase(uuid,text,text,integer,text,integer),
    public.kadr_customer_reserve(uuid,uuid,text,text,integer) to service_role;

commit;
