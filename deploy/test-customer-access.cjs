const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");
const {readFileSync} = require("node:fs");
const path = require("node:path");
const {PGlite} = require(process.env.KADR_PGLITE_MODULE || "@electric-sql/pglite");
const db = new PGlite();

async function value(sql, args = []) {
    const result = await db.query(sql, args);
    return Object.values(result.rows[0])[0];
}
const settle = (...args) => value("select public.kadr_settle_purchase($1,$2,$3,$4,$5,$6)", args);
const reserve = (user, request=randomUUID(), op="txt2img", credits=4, prompt="zdjęcie") =>
    value("select public.kadr_customer_reserve($1,$2,$3,$4,$5)", [user,request,prompt,op,credits]);
const balance = user => value("select public.kadr_customer_balance($1)", [user]);
const hold = (...args) => value("select public.kadr_hold_payment($1,$2,$3)", args);
const review = user => value("select public.kadr_payment_review($1)", [user]);
const fail = (user, id) => value("select public.kadr_update($1,$2,'failed')", [user,id]);
const apply = name => db.exec(readFileSync(path.join(__dirname,name), "utf8"));

async function main() {
    await db.exec(`
        create role anon; create role authenticated; create role service_role bypassrls;
        create schema auth; create table auth.users(id uuid primary key);
        create schema storage; create table storage.objects(bucket_id text);
        create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);
    `);
    await apply("credits.sql");
    const owner = randomUUID(), customer = randomUUID(), other = randomUUID();
    const historicRequest = randomUUID();
    await db.query("insert into auth.users(id) values($1),($2),($3)", [owner,customer,other]);
    await value("select public.kadr_grant($1,46,'archive')", [owner]);
    await value("select public.kadr_grant($1,50,'legacy-gift')", [customer]);
    const archived = await value("select public.kadr_reserve($1,$2,'stare','txt2img',4)", [customer,historicRequest]);
    await apply("free-only.sql");
    await apply("customer-access.sql");
    await apply("customer-access.sql");
    const receipt = [customer,"cs_1","pi_1",3000,"pln",46];
    for (const role of ["anon","authenticated"]) {
        await db.exec("set role " + role);
        await assert.rejects(() => settle(...receipt), /permission denied/);
        await assert.rejects(() => reserve(customer), /permission denied/);
        await assert.rejects(() => hold("pi_1","evt_1","dispute"), /permission denied/);
        await assert.rejects(() => db.query("insert into public.kadr_operator(user_id) values($1)",[customer]), /permission denied/);
        await assert.rejects(() => db.query("insert into public.kadr_purchases values('s','p',$1,10,'pln',10)",[customer]), /permission denied/);
        await db.exec("reset role");
    }

    await db.exec("set role service_role");
    await assert.rejects(() => reserve(customer), /operator_unconfigured/);
    await assert.rejects(() => settle(...receipt), /operator_unconfigured/);
    await assert.rejects(() => db.query("select public.kadr_reserve($1,$2,'stare','txt2img',4)",[customer,randomUUID()]), /permission denied/);
    await assert.rejects(() => db.query("insert into public.kadr_operator(user_id) values($1)",[customer]), /permission denied/);
    await assert.rejects(() => db.exec("update public.kadr_jobs set customer_paid=true"), /permission denied/);
    await db.exec("reset role");
    await db.query("insert into public.kadr_operator(user_id) values($1)",[owner]);
    await assert.rejects(() => db.query("insert into public.kadr_operator(user_id) values($1)",[other]), /duplicate key/);
    await db.exec("set role service_role");

    await assert.rejects(() => reserve(owner), /owner_local_only/);
    await assert.rejects(() => settle(owner,...receipt.slice(1)), /owner_local_only/);
    assert.equal(await balance(owner),0);
    assert.equal(await balance(customer),0);
    await assert.rejects(() => reserve(customer), /insufficient_credits/);
    await fail(customer,archived.job.id);
    assert.equal(await balance(customer),0);
    assert.equal(await settle(...receipt),46);
    assert.equal(await settle(...receipt),46);
    for (const conflicting of [
        [other,...receipt.slice(1)], [customer,"cs_x",...receipt.slice(2)],
        [customer,"cs_1","pi_x",3000,"pln",46], [customer,"cs_1","pi_1",2900,"pln",46],
        [customer,"cs_1","pi_1",3000,"eur",46], [customer,"cs_1","pi_1",3000,"pln",47]
    ]) await assert.rejects(() => settle(...conflicting), /receipt_conflict/);
    assert.equal(await balance(other),0);
    await assert.rejects(() => reserve(customer,historicRequest,"txt2img",4,"stare"), /request_conflict/);
    await assert.rejects(() => reserve(customer,randomUUID(),"txt2video",4), /invalid_offer/);
    const imageRequest = randomUUID();
    const image = await reserve(customer,imageRequest);
    assert.equal(image.dispatch,true);
    assert.equal(image.job.customer_paid,true);
    assert.equal(image.balance,42);
    const movieRequest = randomUUID();
    const movie = await reserve(customer,movieRequest,"txt2video",42);
    assert.equal(movie.balance,0);
    assert.equal((await reserve(customer,movieRequest,"txt2video",42)).dispatch,false);
    await assert.rejects(() => reserve(customer,imageRequest,"txt2img",4,"zmiana"), /request_conflict/);
    await assert.rejects(() => reserve(customer), /insufficient_credits/);
    assert.equal(await settle(...receipt),0);
    await fail(customer,movie.job.id);
    await fail(customer,movie.job.id);
    assert.equal(await balance(customer),42);
    assert.equal((await reserve(customer,movieRequest,"txt2video",42)).dispatch,false);
    assert.equal(await balance(customer),42);
    assert.equal(await settle(customer,"cs_2","pi_2",500,"pln",4),46);
    const testRequests = await Promise.all(Array.from({length:4},()=>reserve(customer,imageRequest)));
    assert.ok(testRequests.every(result=>!result.dispatch && result.job.id === image.job.id));
    assert.equal(await balance(customer),46);
    assert.equal(await value("select count(*)::int from public.kadr_credit_entries where user_id=$1 and event_key like 'payment/%'",[customer]),2);
    assert.equal(await value("select balance from public.kadr_wallets where user_id=$1",[owner]),46);
    await hold("pi_1","evt_1","refund");
    await hold("pi_1","evt_1","refund");
    await assert.rejects(() => hold("pi_2","evt_1","refund"), /receipt_conflict/);
    await assert.rejects(() => reserve(customer), /payment_review/);
    assert.equal(await balance(customer),0);
    assert.equal(await review(customer),true);
    assert.equal(await review(other),false);
    await hold("pi_3","evt_3","dispute");
    assert.equal(await settle(other,"cs_3","pi_3",3000,"pln",46),0);
    assert.equal(await review(other),true);
    await assert.rejects(() => reserve(other), /payment_review/);
    await db.exec("reset role");
    await db.exec("update public.kadr_purchases set revoked_credits=credits where payment_id='pi_1'; update public.kadr_payment_holds set reviewed_at=now() where event_id='evt_1';");
    await db.exec("set role service_role");
    await hold("pi_1","evt_1","refund");
    assert.equal(await review(customer),false);
    assert.equal(await balance(customer),0);
    console.log("PASS customer SQL: operator, isolation, legacy grants, settlement, retries, reservations, failure refunds, disputes, and out-of-order payment events.");
}
main().catch(error=>{console.error(error); process.exitCode=1;}).finally(()=>db.close());
