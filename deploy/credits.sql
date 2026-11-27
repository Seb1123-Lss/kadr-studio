begin;

create table if not exists public.kadr_wallets (
    user_id uuid primary key references auth.users(id) on delete cascade,
    balance integer not null default 0 check (balance >= 0)
);
create table if not exists public.kadr_jobs (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references auth.users(id) on delete cascade,
    request_id uuid not null,
    op text not null,
    prompt text not null check (length(prompt) between 1 and 1200),
    credits integer not null,
    status text not null check (status in ('submitting','queued','running','done','failed','uncertain')),
    provider_id uuid,
    result_path text,
    error text,
    created_at timestamptz not null default clock_timestamp(),
    updated_at timestamptz not null default clock_timestamp(),
    next_poll timestamptz,
    unique(user_id, request_id)
);
-- Upgrade the image-only release in place. Existing reservations and grants survive.
alter table public.kadr_jobs drop constraint if exists kadr_jobs_op_check;
alter table public.kadr_jobs drop constraint if exists kadr_jobs_credits_check;
alter table public.kadr_jobs drop constraint if exists kadr_job_offer;
alter table public.kadr_jobs add constraint kadr_job_offer check
    ((op='txt2img' and credits=4) or (op='txt2video' and credits=42));
create index if not exists kadr_user_jobs on public.kadr_jobs(user_id, created_at desc);
create table if not exists public.kadr_credit_entries (
    id bigint generated always as identity primary key,
    user_id uuid not null references auth.users(id) on delete cascade,
    event_key text not null,
    delta integer not null check (delta <> 0),
    created_at timestamptz not null default clock_timestamp(),
    unique(user_id,event_key)
);

alter table public.kadr_wallets enable row level security;
alter table public.kadr_jobs enable row level security;
alter table public.kadr_credit_entries enable row level security;
revoke all on public.kadr_wallets,public.kadr_jobs,public.kadr_credit_entries from public, anon, authenticated;
grant select,insert,update on public.kadr_wallets,public.kadr_jobs to service_role;
grant select,insert on public.kadr_credit_entries to service_role;

-- Server identity is verified by Supabase Auth before the service-only RPCs are called.
-- Row locks serialize the balance, deduplication, and the rolling per-account limit.
drop function if exists public.kadr_reserve(uuid,uuid,text);
create or replace function public.kadr_reserve(p_user uuid,p_request uuid,p_prompt text,p_op text,p_expected_credits integer)
returns jsonb language plpgsql security definer set search_path='' as $$
declare w integer; price integer; j public.kadr_jobs%rowtype;
begin
    price := case p_op when 'txt2img' then 4 when 'txt2video' then 42 else null end;
    if price is null or p_expected_credits is distinct from price then raise exception 'invalid_offer'; end if;
    if p_user is null or p_request is null or p_prompt is null or length(btrim(p_prompt)) not between 1 and 1200 then
        raise exception 'invalid_job';
    end if;
    insert into public.kadr_wallets(user_id) values(p_user) on conflict do nothing;
    select balance into w from public.kadr_wallets where user_id=p_user for update;
    select * into j from public.kadr_jobs where user_id=p_user and request_id=p_request;
    if found then
        if j.prompt <> p_prompt or j.op <> p_op or j.credits <> price then raise exception 'request_conflict'; end if;
        return jsonb_build_object('job',to_jsonb(j),'balance',w,'dispatch',false);
    end if;
    if (select count(*) from public.kadr_jobs where user_id=p_user and created_at>clock_timestamp()-interval '1 minute')>=5
        then raise exception 'rate_limit'; end if;
    if w<price then raise exception 'insufficient_credits'; end if;
    insert into public.kadr_jobs(user_id,request_id,op,prompt,credits,status)
      values(p_user,p_request,p_op,p_prompt,price,'submitting') returning * into j;
    update public.kadr_wallets set balance=balance-price where user_id=p_user returning balance into w;
    insert into public.kadr_credit_entries(user_id,event_key,delta) values(p_user,'reserve/'||j.id,-price);
    return jsonb_build_object('job',to_jsonb(j),'balance',w,'dispatch',true);
end $$;

-- Results and refunds are monotonic. Duplicate completion or refund is a no-op.
create or replace function public.kadr_update(p_user uuid,p_job uuid,p_next text,
    p_provider uuid default null,p_path text default null,p_error text default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare j public.kadr_jobs%rowtype;
begin
    select * into j from public.kadr_jobs where id=p_job and user_id=p_user for update;
    if not found then raise exception 'not_found'; end if;
    if j.status in ('done','failed') then return to_jsonb(j); end if;
    if p_next='queued' and p_provider is not null and j.status in ('submitting','uncertain') then
        update public.kadr_jobs set status='queued',provider_id=p_provider,error=null,updated_at=clock_timestamp() where id=p_job returning * into j;
    elsif p_next='uncertain' and j.status='submitting' then
        update public.kadr_jobs set status='uncertain',error=left(p_error,180),updated_at=clock_timestamp() where id=p_job returning * into j;
    elsif p_next='running' and j.status='queued' then
        update public.kadr_jobs set status='running',updated_at=clock_timestamp() where id=p_job returning * into j;
    elsif p_next='done' and j.status in ('queued','running') then
        if p_path is distinct from (p_user::text||'/'||p_job::text||case j.op when 'txt2video' then '.mp4' else '.jpg' end) then raise exception 'invalid_path'; end if;
        update public.kadr_jobs set status='done',result_path=p_path,error=null,updated_at=clock_timestamp() where id=p_job returning * into j;
    elsif p_next='failed' and j.status in ('submitting','uncertain','queued','running') then
        insert into public.kadr_credit_entries(user_id,event_key,delta) values(p_user,'refund/'||p_job,j.credits) on conflict do nothing;
        if found then update public.kadr_wallets set balance=balance+j.credits where user_id=p_user; end if;
        update public.kadr_jobs set status='failed',error=left(p_error,180),updated_at=clock_timestamp() where id=p_job returning * into j;
    end if;
    return to_jsonb(j);
end $$;

create or replace function public.kadr_claim_poll(p_user uuid,p_job uuid)
returns boolean language plpgsql security definer set search_path='' as $$
begin
    update public.kadr_jobs set next_poll=clock_timestamp()+interval '12 seconds'
      where id=p_job and user_id=p_user and status in ('queued','running')
        and (next_poll is null or next_poll<=clock_timestamp());
    return found;
end $$;

-- Administrative funding only, default new balance is zero. Reuse the same receipt on retries.
create or replace function public.kadr_grant(p_user uuid,p_amount integer,p_receipt text)
returns integer language plpgsql security definer set search_path='' as $$
declare w integer; previous integer;
begin
    if p_amount is null or p_amount not between 1 and 1000000 or p_receipt is null or length(btrim(p_receipt)) not between 1 and 100 then
        raise exception 'invalid_grant';
    end if;
    insert into public.kadr_wallets(user_id) values(p_user) on conflict do nothing;
    select balance into w from public.kadr_wallets where user_id=p_user for update;
    select delta into previous from public.kadr_credit_entries where user_id=p_user and event_key='grant/'||p_receipt;
    if found then
        if previous<>p_amount then raise exception 'receipt_conflict'; end if;
        return w;
    end if;
    insert into public.kadr_credit_entries(user_id,event_key,delta) values(p_user,'grant/'||p_receipt,p_amount);
    update public.kadr_wallets set balance=balance+p_amount where user_id=p_user returning balance into w;
    return w;
end $$;

revoke all on function public.kadr_reserve(uuid,uuid,text,text,integer),public.kadr_update(uuid,uuid,text,uuid,text,text),
    public.kadr_claim_poll(uuid,uuid),public.kadr_grant(uuid,integer,text) from public,anon,authenticated;
grant execute on function public.kadr_reserve(uuid,uuid,text,text,integer),public.kadr_update(uuid,uuid,text,uuid,text,text),
    public.kadr_claim_poll(uuid,uuid),public.kadr_grant(uuid,integer,text) to service_role;
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values ('kadr-results','kadr-results',false,50331648,array['image/jpeg','video/mp4'])
on conflict(id) do update set public=false,file_size_limit=excluded.file_size_limit,allowed_mime_types=excluded.allowed_mime_types;
-- Deny ordinary client access even when unrelated project policies are permissive.
drop policy if exists kadr_private_results on storage.objects;
create policy kadr_private_results on storage.objects as restrictive for all to anon, authenticated
using (bucket_id <> 'kadr-results') with check (bucket_id <> 'kadr-results');
commit;
