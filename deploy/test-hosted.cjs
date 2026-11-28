/* Offline contract test. No real credentials, network, or paid generators are used. */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const {randomUUID} = require("node:crypto");
const {PGlite} = require(process.env.KADR_PGLITE_MODULE || "@electric-sql/pglite");
const ts = require(process.env.KADR_TYPESCRIPT_MODULE || "typescript");
const base = path.resolve(__dirname,"..");
const db = new PGlite();

function load(relative) {
  const file = path.join(base, relative);
  const source = ts.transpileModule(fs.readFileSync(file,"utf8"), {
    compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}
  }).outputText;
  const mod = new Module(file);
  const realRequire = mod.require.bind(mod);
  mod.require = name => name === "server-only" ? {} : realRequire(name);
  mod._compile(source,file);
  return mod.exports;
}

async function main() {
  const account = randomUUID(), other = randomUUID(), image = randomUUID(), movie = randomUUID(), queued = randomUUID();
  await db.exec("create schema auth; create table auth.users(id uuid primary key); create role anon; create role authenticated; create role service_role bypassrls; create schema storage; create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]); create table storage.objects(bucket_id text); alter table storage.objects enable row level security;");
  const migration = fs.readFileSync(path.join(base,"deploy/credits.sql"), "utf8");
  await db.exec(migration);
  await db.query("insert into auth.users(id) values($1),($2)", [account,other]);
  await db.query("select public.kadr_grant($1,46,'opening-balance')",[account]);
  for (const [id,op,credits,status,extension] of [
    [image,"txt2img",4,"done",".jpg"], [movie,"txt2video",42,"done",".mp4"], [queued,"txt2video",42,"queued",null]
  ]) {
    await db.query("insert into public.kadr_jobs(id,user_id,request_id,op,prompt,credits,status,result_path) values ($1,$2,$3,$4,'archiwum',$5,$6,$7)",
      [id,account,randomUUID(),op,credits,status,extension ? account+"/"+id+extension : null]);
  }

  Object.assign(process.env, {
    KADR_HOSTED_ENABLED:"1", SUPABASE_URL:"https://project.test", SUPABASE_ANON_KEY:"sb_publishable_test",
    SUPABASE_SERVICE_ROLE_KEY:"sb_secret_fixture", FAL_KEY:"a-former-server-key", CRON_SECRET:"s".repeat(32)
  });
  delete process.env.SUPABASE_SECRET_KEY;
  delete process.env.SUPABASE_PUBLISHABLE_KEY;
  let reads = 0, privateBucket = true;
  const unexpected = [];
  const signatures = [];
  global.fetch = async (url, init={}) => {
    const endpoint = new URL(url), headers = new Headers(init.headers);
    reads++;
    if (endpoint.origin === "https://project.test") {
      if (endpoint.pathname === "/auth/v1/user" && !init.method) {
        assert.equal(headers.get("apikey"),"sb_publishable_test");
        const user = {"Bearer owner":account, "Bearer other":other}[headers.get("authorization")];
        return user ? Response.json({id:user}) : Response.json({}, {status:401});
      }
      assert.equal(headers.get("apikey"),"sb_secret_fixture");
      if (endpoint.pathname === "/storage/v1/bucket/kadr-results" && !init.method) return Response.json({public:!privateBucket});
      const user = endpoint.searchParams.get("user_id")?.slice(3);
      if (endpoint.pathname === "/rest/v1/kadr_wallets" && !init.method) {
        if (endpoint.searchParams.get("limit") === "0") return Response.json([]);
        return Response.json((await db.query("select balance from public.kadr_wallets where user_id=$1",[user])).rows);
      }
      if (endpoint.pathname === "/rest/v1/kadr_jobs" && !init.method) {
        const id = endpoint.searchParams.get("id")?.slice(3);
        const fields="id,op,prompt,status,credits,created_at,error";
        assert.equal(endpoint.searchParams.get("select"),id ? fields+",result_path" : fields);
        const query = id
          ? "select " + fields + ",result_path from public.kadr_jobs where user_id=$1 and id=$2"
          : "select " + fields + " from public.kadr_jobs where user_id=$1 order by created_at desc limit 40";
        return Response.json((await db.query(query,id ? [user,id] : [user])).rows);
      }
      if (endpoint.pathname.startsWith("/storage/v1/object/sign/kadr-results/") && init.method==="POST") {
        assert.deepEqual(JSON.parse(init.body),{expiresIn:300});
        signatures.push(endpoint.pathname);
        return Response.json({signedURL:endpoint.pathname.slice("/storage/v1".length)+"?token=short"});
      }
    }
    unexpected.push(url);
    throw Error("Unexpected external call");
  };

  const {hosted} = load("web/lib/hosted.ts");
  async function api(route, token, body) {
    const req = new Request("https://app.test/"+route,{method:body ? "POST" : "GET",
      headers:token ? {Authorization:"Bearer "+token} : {},
      body:body ? JSON.stringify(body) : undefined});
    const res = await hosted(req,route.split("/"));
    return {code:res.status, data:await res.json()};
  }
  const order = {prompt:"test", confirm:true, request_id:randomUUID()};
  for (const [op,cost] of [["txt2img",4],["txt2video",42]]) {
    for (const token of ["owner","other",null]) {
      assert.equal((await api("jobs",token,{...order,op,expected_credits:cost})).code,403);
    }
  }
  const cron = load("web/app/api/cron/collect/route.ts");
  const req = new Request("https://app.test/api/cron/collect",{headers:{Authorization:"Bearer "+process.env.CRON_SECRET}});
  assert.equal((await cron.GET(req)).status,410);
  assert.equal(reads,0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(base,"web/vercel.json"),"utf8")).crons,undefined);

  for (const style of ["legacy","marketplace"]) {
    if(style==="marketplace"){
      process.env.SUPABASE_PUBLISHABLE_KEY=process.env.SUPABASE_ANON_KEY;
      process.env.SUPABASE_SECRET_KEY=process.env.SUPABASE_SERVICE_ROLE_KEY;
      delete process.env.SUPABASE_ANON_KEY;
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      delete process.env.FAL_KEY;
    }
    const {data} = await api("status");
    assert.equal(data.mode,"local-only"); assert.deepEqual(data.operations,[]);
    assert.equal(data.configured,false); assert.equal(data.account_configured,true);
    assert.deepEqual(data.auth,{url:"https://project.test",anonKey:"sb_publishable_test"});
  }
  assert.equal((await api("jobs")).code,401);
  assert.equal((await api("jobs","invalid")).code,401);
  assert.deepEqual((await api("jobs","other")).data,{balance:0,jobs:[]});
  assert.equal((await api("jobs/"+image,"other")).code,404);
  const history = (await api("jobs","owner")).data;
  assert.equal(history.balance,46); assert.equal(history.jobs.length,3);
  assert.equal(signatures.length,0);
  assert.equal((await api("jobs/"+queued,"owner")).data.job.status,"queued");
  assert.equal(signatures.length,0);
  for(const [id,extension] of [[image,".jpg"],[movie,".mp4"]]){
    const {data} = await api("jobs/"+id,"owner");
    assert.equal(data.job.result_url,"https://project.test/storage/v1/object/sign/kadr-results/"+account+"/"+id+extension+"?token=short");
    assert.equal(data.job.result_path,undefined);
  }
  privateBucket=false;
  assert.equal((await api("status")).data.account_configured,false);
  assert.equal((await api("jobs/"+image,"owner")).code,503);
  assert.equal(signatures.length,2); assert.deepEqual(unexpected,[]);
  const events=await db.query("select delta from public.kadr_credit_entries where user_id=$1",[account]);
  assert.deepEqual(events.rows,[{delta:46}]);
  console.log("PASS: archived forms and cron blocked before fetch; status, Auth, archive, balance, private signed JPEG/MP4, isolation and zero debits verified.");
}
main().catch(error=>{console.error(error); process.exitCode=1}).finally(()=>db.close());
