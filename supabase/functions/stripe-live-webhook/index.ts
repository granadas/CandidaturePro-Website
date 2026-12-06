import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { invoiceContainsPrice, subscriptionIdFromInvoice, subscriptionPeriodEnd } from "../_shared/stripe-webhook-utils.mjs";

const encoder = new TextEncoder();
const EXPECTED_PRICE_ID = Deno.env.get("STRIPE_LIVE_PRICE_ID") || "price_1UgXeyLksdx1RrYz3hg6bfrK";
const encoderHex = (bytes: Uint8Array) => [...bytes].map(value => value.toString(16).padStart(2, "0")).join("");

async function verifyStripeSignature(raw: string, header: string, secret: string) {
  const parts = header.split(",").map(part => part.trim());
  const timestamp = parts.find(part => part.startsWith("t="))?.slice(2) || "";
  if (!/^\d+$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const expected = encoderHex(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestamp}.${raw}`))));
  return parts.filter(part => /^v1=[a-f0-9]{64}$/i.test(part)).some(part => {
    const actual = part.slice(3).toLowerCase();
    if (actual.length !== expected.length) return false;
    let difference = 0;
    for (let i = 0; i < expected.length; i++) difference |= expected.charCodeAt(i) ^ actual.charCodeAt(i);
    return difference === 0;
  });
}

const acceptedSubscriptionEvents = new Set(["customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted"]);
const acceptedInvoiceEvents = new Set(["invoice.paid", "invoice.payment_failed", "invoice.payment_action_required"]);

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const secret = Deno.env.get("STRIPE_LIVE_WEBHOOK_SECRET");
  const url = Deno.env.get("SUPABASE_URL");
  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const stripeKey = Deno.env.get("STRIPE_LIVE_SECRET_KEY");
  if (!secret || !url || !service || !EXPECTED_PRICE_ID.startsWith("price_")) return new Response("Not configured", { status: 503 });

  const raw = await req.text();
  if (!(await verifyStripeSignature(raw, req.headers.get("stripe-signature") || "", secret))) {
    return new Response("Invalid signature", { status: 400 });
  }
  let event: any;
  try { event = JSON.parse(raw); } catch { return new Response("Invalid JSON", { status: 400 }); }
  if (event?.livemode !== true || !/^evt_[A-Za-z0-9]+$/.test(event.id || "") ||
      !Number.isSafeInteger(event.created) || event.created < 0 || event.created > 253402300799) {
    return new Response("Invalid live event", { status: 400 });
  }
  const isSubscriptionEvent = acceptedSubscriptionEvents.has(event.type);
  const isInvoiceEvent = acceptedInvoiceEvents.has(event.type);
  if (!isSubscriptionEvent && !isInvoiceEvent) return new Response("Ignored", { status: 200 });

  let subscription: any;
  if (isSubscriptionEvent) {
    subscription = event.data?.object;
  } else {
    const invoice = event.data?.object;
    if (invoice?.livemode !== true || invoice?.currency !== "chf") return new Response("Invalid invoice payload", { status: 400 });
    if (!invoiceContainsPrice(invoice, EXPECTED_PRICE_ID)) return new Response("Ignored", { status: 200 });
    const subscriptionId = subscriptionIdFromInvoice(invoice);
    if (!subscriptionId || !(stripeKey?.startsWith("sk_live_") || stripeKey?.startsWith("rk_live_"))) return new Response("Invalid invoice subscription", { status: 400 });
    const subscriptionResponse = await fetch(`https://api.stripe.com/v1/subscriptions/${encodeURIComponent(subscriptionId)}`, {
      headers: { Authorization: `Bearer ${stripeKey}` }
    });
    if (!subscriptionResponse.ok) return new Response("Subscription lookup failed", { status: 503 });
    subscription = await subscriptionResponse.json();
    if (subscription?.livemode !== true || subscription?.id !== subscriptionId) return new Response("Invalid subscription mode", { status: 400 });
  }
  const userId = subscription?.metadata?.candidaturepro_user_id;
  const customerId = typeof subscription?.customer === "string" ? subscription.customer : subscription?.customer?.id;
  const priceId = subscription?.items?.data?.map((item: any) => item?.price?.id).find((id: string) => id === EXPECTED_PRICE_ID);
  const periodEnd = subscriptionPeriodEnd(subscription, EXPECTED_PRICE_ID);
  const status = subscription?.status;
  if (!/^sub_[A-Za-z0-9]+$/.test(subscription?.id || "") ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(userId || "") ||
      !/^cus_[A-Za-z0-9]+$/.test(customerId || "") || priceId !== EXPECTED_PRICE_ID ||
      periodEnd === null ||
      !["active", "trialing", "past_due", "unpaid", "canceled", "incomplete", "incomplete_expired", "paused"].includes(status)) {
    return new Response("Invalid subscription payload", { status: 400 });
  }

  const profileResponse = await fetch(`${url}/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}&select=id`, {
    headers: { apikey: service, Authorization: `Bearer ${service}`, Accept: "application/json" }
  });
  if (!profileResponse.ok) return new Response("Profile lookup failed", { status: 503 });
  if ((await profileResponse.json()).length === 0) return new Response("Unknown account", { status: 200 });

  const response = await fetch(`${url}/rest/v1/rpc/apply_stripe_live_subscription_event`, {
    method: "POST",
    headers: { apikey: service, Authorization: `Bearer ${service}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      p_event_id: event.id,
      p_event_type: isInvoiceEvent ? "customer.subscription.updated" : event.type,
      p_event_created_at: new Date(event.created * 1000).toISOString(),
      p_subscription_id: subscription.id,
      p_user_id: userId,
      p_customer_id: customerId,
      p_price_id: priceId,
      p_status: isSubscriptionEvent && event.type === "customer.subscription.deleted" ? "canceled" : status,
      p_current_period_end: new Date(periodEnd * 1000).toISOString(),
      p_cancel_at_period_end: subscription.cancel_at_period_end === true
    })
  });
  if (!response.ok) return new Response("Subscription update failed", { status: 503 });
  return new Response("Received", { status: 200 });
});
