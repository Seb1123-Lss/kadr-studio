import "server-only";
import { createHash } from "node:crypto";
import Stripe from "stripe";

const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const priceId = /^price_[a-z\d]+$/i;
const paymentId = /^pi_[a-z\d]+$/i;
const maxAmount = 99999999;
const maxCredits = 1000000;

function origin(value: string | undefined) {
  try {
    const url = new URL(value || "");
    if (url.protocol === "https:" && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash) return url.origin;
  } catch { /* Missing or malformed server configuration. */ }
  return null;
}

function positiveInt(value: string | undefined, max: number) {
  if (!value || !/^[1-9]\d{0,8}$/.test(value)) return null;
  const number = Number(value);
  return number <= max ? number : null;
}

function merchant() {
  const key = process.env.STRIPE_SECRET_KEY || "";
  const signing = process.env.STRIPE_WEBHOOK_SECRET || "";
  const database = origin(process.env.SUPABASE_URL);
  const service = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  // A test-mode payment must never buy a job on the real GPU provider.
  if (process.env.KADR_HOSTED_ENABLED !== "1" || !/^(sk|rk)_live_\S+$/.test(key) ||
      !/^whsec_\S+$/.test(signing) || !database || !service) return null;
  const studio = "kadr-prepaid-" + createHash("sha256").update(database).digest("hex").slice(0,32);
  return {key, signing, database, service, studio};
}

function checkoutConfig() {
  const shop = merchant();
  const storefront = origin(process.env.KADR_PUBLIC_ORIGIN);
  const price = process.env.KADR_CREDIT_PACK_PRICE_ID || "";
  const amount = positiveInt(process.env.KADR_CREDIT_PACK_AMOUNT, maxAmount);
  const credits = positiveInt(process.env.KADR_CREDIT_PACK_CREDITS, maxCredits);
  if (process.env.KADR_CUSTOMER_SALES_ENABLED !== "1" || !shop || !storefront ||
      !priceId.test(price) || !amount || !credits) return null;
  return {...shop, storefront, price, amount, credits, currency:"pln" as const};
}

export function offer() {
  const cfg = checkoutConfig();
  return cfg ? {amount:cfg.amount, credits:cfg.credits, currency:cfg.currency} : null;
}

function client(key: string) {
  return new Stripe(key, {timeout:8000, maxNetworkRetries:1});
}

export async function createCheckout(user: string, requestId: string): Promise<{url:string}> {
  const cfg = checkoutConfig();
  if (!cfg || !uuid.test(user) || !uuid.test(requestId)) throw Error("Zakup pakietu jest niedostępny.");
  const stripe = client(cfg.key);
  const price = await stripe.prices.retrieve(cfg.price);
  if (price.id !== cfg.price || !price.active || !price.livemode || price.type !== "one_time" ||
      price.unit_amount !== cfg.amount || price.currency !== cfg.currency || price.custom_unit_amount) {
    throw Error("Cena w kasie jest niezgodna z cennikiem studia.");
  }
  // The trusted order snapshot travels with both Stripe objects, including across price changes.
  const metadata = {kadr_studio:cfg.studio, user, price:cfg.price, credits:String(cfg.credits), amount:String(cfg.amount)};
  const attempt = createHash("sha256").update([cfg.studio, user, requestId].join("/")).digest("hex");
  const session = await stripe.checkout.sessions.create({
    mode:"payment", locale:"pl", client_reference_id:user, metadata,
    payment_intent_data:{metadata}, adaptive_pricing:{enabled:false},
    line_items:[{price:cfg.price,quantity:1}],
    success_url:cfg.storefront + "/?platnosc=przyjeto", cancel_url:cfg.storefront + "/?platnosc=anulowano"
  }, {idempotencyKey:"kadr-" + attempt});
  const url = new URL(session.url || "");
  if (!session.livemode || session.amount_total !== cfg.amount || session.currency !== cfg.currency ||
      url.origin !== "https://checkout.stripe.com" || url.username || url.password) throw Error("Nie udało się otworzyć kasy.");
  return {url:url.href};
}

type Merchant = NonNullable<ReturnType<typeof merchant>>;

async function ledger(cfg: Merchant, method: string, args: Record<string,unknown>) {
  const headers: Record<string,string> = {apikey:cfg.service, "Content-Type":"application/json"};
  if (!cfg.service.startsWith("sb_secret_")) headers.Authorization = "Bearer " + cfg.service;
  const res = await fetch(cfg.database + "/rest/v1/rpc/" + method, {
    method:"POST", headers, body:JSON.stringify(args), redirect:"error", cache:"no-store", signal:AbortSignal.timeout(10000)
  });
  if (!res.ok) throw Error("Rozliczenie wymaga ponowienia.");
}

function hold(cfg: Merchant, payment: string, event: string, reason: "refund" | "dispute") {
  return ledger(cfg, "kadr_hold_payment", {p_payment:payment,p_event:event,p_reason:reason});
}

async function fulfill(stripe: Stripe, cfg: Merchant, eventId: string, id: string) {
  const session = await stripe.checkout.sessions.retrieve(id, {expand:["line_items","payment_intent.latest_charge"]});
  const meta = session.metadata;
  if (meta?.kadr_studio !== cfg.studio || session.payment_status === "unpaid") return;
  const amount = positiveInt(meta.amount, maxAmount), credits = positiveInt(meta.credits, maxCredits);
  const items = session.line_items, item = items?.data[0], payment = session.payment_intent;
  const user = session.client_reference_id;
  if (session.id !== id || !session.livemode || session.mode !== "payment" || session.status !== "complete" ||
      session.payment_status !== "paid" || !user || !uuid.test(user) || user !== meta.user ||
      !amount || !credits || !priceId.test(meta.price || "") || session.amount_total !== amount ||
      session.currency !== "pln" || items?.has_more !== false || items.data.length !== 1 || item?.quantity !== 1 ||
      item.price?.id !== meta.price || item.price.unit_amount !== amount || item.amount_total !== amount ||
      item.currency !== "pln" || !payment || typeof payment === "string" || !paymentId.test(payment.id) ||
      !payment.livemode || payment.status !== "succeeded" || payment.amount_received !== amount || payment.currency !== "pln" ||
      payment.metadata.kadr_studio !== cfg.studio || payment.metadata.user !== user) throw Error("Niezgodność zamówienia.");
  const charge = payment.latest_charge;
  if (!charge || typeof charge === "string" || !charge.paid) throw Error("Brak potwierdzenia rozliczenia.");
  // A delayed completion event can arrive after a refund or dispute.
  if (charge.disputed || charge.amount_refunded > 0) await hold(cfg,payment.id,eventId,charge.disputed ? "dispute" : "refund");
  await ledger(cfg, "kadr_settle_purchase", {
    p_user:user, p_session:id, p_payment:payment.id, p_amount:amount, p_currency:"pln", p_credits:credits
  });
}

export async function paymentWebhook(req: Request): Promise<Response> {
  const cfg = merchant();
  if (!cfg) return new Response(null,{status:503});
  const stripe = client(cfg.key);
  let event: Stripe.Event;
  try {
    const payload = await req.text();
    if (Buffer.byteLength(payload) > 1024 * 1024) return new Response(null,{status:413});
    event = stripe.webhooks.constructEvent(payload,req.headers.get("stripe-signature") || "",cfg.signing);
  } catch { return new Response(null,{status:400}); }
  if (!event.livemode || event.account || event.context) return new Response(null,{status:204});
  try {
    if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
      const session = event.data.object;
      if (session.metadata?.kadr_studio === cfg.studio) await fulfill(stripe,cfg,event.id,session.id);
    } else if (event.type === "charge.refunded" || event.type === "charge.dispute.created") {
      const ref = event.data.object.payment_intent;
      const id = typeof ref === "string" ? ref : ref?.id;
      if (id && paymentId.test(id)) {
        const intent = await stripe.paymentIntents.retrieve(id);
        if (intent.livemode && intent.metadata.kadr_studio === cfg.studio) {
          await hold(cfg,id,event.id,event.type === "charge.refunded" ? "refund" : "dispute");
        }
      }
    }
    return new Response(null,{status:204});
  } catch {
    // Stripe retries non-2xx deliveries. Never acknowledge a failed database commit.
    return new Response(null,{status:503});
  }
}
