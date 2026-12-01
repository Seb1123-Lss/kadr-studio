/* Contract test. Stripe verifies real webhook signatures. Its API and Supabase are simulated. */
const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const webModules = {paths:[path.join(__dirname,"../web")]};
const ts = require(process.env.KADR_TYPESCRIPT_MODULE || require.resolve("typescript",webModules));
const Stripe = require(process.env.KADR_STRIPE_MODULE || require.resolve("stripe",webModules));

Object.assign(process.env, {
  KADR_HOSTED_ENABLED:"1", KADR_CUSTOMER_SALES_ENABLED:"1", KADR_CREDIT_PACK_PRICE_ID:"price_fixture",
  KADR_CREDIT_PACK_CREDITS:"150", KADR_CREDIT_PACK_AMOUNT:"2500", KADR_PUBLIC_ORIGIN:"https://studio.test",
  STRIPE_SECRET_KEY:"sk_live_contract_fixture", STRIPE_WEBHOOK_SECRET:"whsec_contract_fixture",
  SUPABASE_URL:"https://db.test", SUPABASE_SERVICE_ROLE_KEY:"sb_secret_contract_fixture"
});
delete process.env.SUPABASE_SECRET_KEY;
const user = randomUUID(), attempt = randomUUID();
const price = {id:"price_fixture",type:"one_time",active:true,livemode:true,unit_amount:2500,currency:"pln"};
const payment = {id:"pi_fixture",livemode:true,status:"succeeded",amount_received:2500,currency:"pln",latest_charge:{paid:true,amount_refunded:0,disputed:false}};
const session = {
  id:"cs_live_fixture", url:"https://checkout.stripe.com/c/pay/cs_live_fixture", client_reference_id:user,
  livemode:true, mode:"payment", status:"complete", payment_status:"paid", amount_total:2500, currency:"pln", payment_intent:payment,
  line_items:{has_more:false,data:[{price,quantity:1,amount_total:2500,currency:"pln"}]}
};
const receipt = new Map(), writes = [], keys = [];
let calls = 0, success = true;
const sdk = new Stripe("sk_live_contract_fixture");
class FakeStripe {
  webhooks = sdk.webhooks;
  prices = {retrieve:async id => { calls++; assert.equal(id,price.id); return price; }};
  paymentIntents = {retrieve:async id => { assert.equal(id,payment.id); return payment; }};
  checkout = {sessions:{
    create:async (params,opts) => {
      keys.push(opts.idempotencyKey);
      assert.deepEqual(params.line_items,[{price:price.id,quantity:1}]);
      assert.equal(params.client_reference_id,user);
      assert.equal(new URL(params.success_url).origin,"https://studio.test");
      assert.deepEqual(params.adaptive_pricing,{enabled:false});
      session.metadata = params.metadata;
      payment.metadata = params.payment_intent_data.metadata;
      return session;
    },
    retrieve:async (id,params) => {
      assert.equal(id,session.id);
      assert.deepEqual(params.expand,["line_items","payment_intent.latest_charge"]);
      return session;
    }
  }};
}
global.fetch = async (target,init) => {
  assert.equal(new URL(target).origin,"https://db.test");
  assert.equal(new Headers(init.headers).get("apikey"),"sb_secret_contract_fixture");
  const method = new URL(target).pathname.split("/").pop(), args = JSON.parse(init.body);
  if (!success) return new Response(null,{status:503});
  writes.push({method,args});
  if (method === "kadr_settle_purchase") {
    assert.deepEqual(args,{p_user:user,p_session:session.id,p_payment:payment.id,p_amount:2500,p_currency:"pln",p_credits:150});
    receipt.set(args.p_session,args);
  } else assert.equal(method,"kadr_hold_payment");
  return Response.json(150);
};

const file = path.resolve(__dirname,"../web/lib/purchases.ts");
const mod = new Module(file);
const realRequire = mod.require.bind(mod);
mod.require = name => name === "server-only" ? {} : name === "stripe" ? {default:FakeStripe} : realRequire(name);
mod._compile(ts.transpileModule(fs.readFileSync(file,"utf8"),{
  compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}
}).outputText,file);
const {offer,createCheckout,paymentWebhook} = mod.exports;

async function webhook(type,object,options={}) {
  const payload = JSON.stringify({id:options.id || "evt_fixture",object:"event",livemode:true,type,data:{object},...options.event});
  const signature = sdk.webhooks.generateTestHeaderString({payload,
    secret:options.secret || process.env.STRIPE_WEBHOOK_SECRET,
    timestamp:options.timestamp || Math.floor(Date.now()/1000)});
  return (await paymentWebhook(new Request("https://studio.test/api/payments/webhook", {
    method:"POST", headers:{"stripe-signature":signature}, body:options.tamper ? payload+" " : payload
  }))).status;
}

async function main() {
  assert.deepEqual(offer(),{amount:2500,currency:"pln",credits:150});
  process.env.KADR_CUSTOMER_SALES_ENABLED = "0";
  assert.equal(offer(),null);
  await assert.rejects(createCheckout(user,attempt));
  assert.equal(calls,0);
  process.env.KADR_CUSTOMER_SALES_ENABLED = "1";
  process.env.STRIPE_SECRET_KEY = "sk_test_fixture";
  assert.equal(offer(),null);
  await assert.rejects(createCheckout(user,attempt));
  process.env.STRIPE_SECRET_KEY = "sk_live_contract_fixture";
  await assert.rejects(createCheckout(user,"invalid"));
  price.unit_amount = 2600;
  await assert.rejects(createCheckout(user,attempt));
  assert.equal(keys.length,0);
  price.unit_amount = 2500;
  assert.deepEqual(await createCheckout(user,attempt), {url:session.url});
  await createCheckout(user,attempt);
  assert.equal(keys[0],keys[1]);
  await createCheckout(user,randomUUID());
  assert.notEqual(keys[0],keys[2]);
  const object = {id:session.id, metadata:{...session.metadata}};
  const completed = "checkout.session.completed";
  assert.equal(await webhook(completed,object,{tamper:true}),400);
  assert.equal(await webhook(completed,object,{secret:"wrong"}),400);
  assert.equal(await webhook(completed,object,{timestamp:Math.floor(Date.now()/1000)-400}),400);
  assert.equal(await webhook(completed,object,{event:{livemode:false}}),204);
  assert.equal(await webhook(completed,object,{event:{account:"acct_another"}}),204);
  assert.equal(await webhook(completed,{id:session.id,metadata:{}}),204);
  session.payment_status = "unpaid";
  assert.equal(await webhook(completed,object),204);
  session.payment_status = "paid";
  session.line_items.data[0].price = {...price,id:"price_other"};
  assert.equal(await webhook(completed,object),503);
  session.line_items.data[0].price = price;
  session.client_reference_id = randomUUID();
  assert.equal(await webhook(completed,object),503);
  session.client_reference_id = user;
  session.amount_total = 2499;
  assert.equal(await webhook(completed,object),503);
  session.amount_total = 2500;
  assert.equal(writes.length,0);
  // Disputes can race the first completed event; persist the hold by payment ID.
  assert.equal(await webhook("charge.dispute.created",{payment_intent:payment.id}),204);
  assert.deepEqual(writes.at(-1),{method:"kadr_hold_payment",args:{p_payment:payment.id,p_event:"evt_fixture",p_reason:"dispute"}});
  success = false;
  assert.equal(await webhook(completed,object),503);
  success = true;
  assert.equal(await webhook("checkout.session.async_payment_succeeded",object),204);
  assert.equal(await webhook(completed,object),204);
  assert.equal(receipt.size,1);
  assert.equal(await webhook("charge.refunded",{payment_intent:payment.id},{id:"evt_other"}),204);
  assert.deepEqual(writes.at(-1),{method:"kadr_hold_payment",args:{p_payment:payment.id,p_event:"evt_other",p_reason:"refund"}});
  process.env.KADR_CUSTOMER_SALES_ENABLED = "0";
  process.env.KADR_CREDIT_PACK_CREDITS = "250";
  payment.latest_charge.amount_refunded = 50;
  assert.equal(await webhook(completed,object),204);
  assert.deepEqual(writes.slice(-2).map(write=>write.method),["kadr_hold_payment","kadr_settle_purchase"]);
  console.log("OK: closed sales, PLN price, checkout retries, signature/timestamp, isolation, delayed payment, receipt replay, price change, refund/dispute holds; provider calls simulated.");
}
main().catch(err=>{console.error(err);process.exitCode=1;});
