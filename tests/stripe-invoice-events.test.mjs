import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { invoiceContainsPrice, subscriptionIdFromInvoice, subscriptionPeriodEnd } from "../supabase/functions/_shared/stripe-webhook-utils.mjs";

test("sandbox and live webhook parsers stay byte-for-byte aligned", () => {
  const live = readFileSync(new URL("../supabase/functions/_shared/stripe-webhook-utils.mjs", import.meta.url), "utf8");
  const sandbox = readFileSync(new URL("../supabase/functions/stripe-sandbox-webhook/stripe-webhook-utils.mjs", import.meta.url), "utf8");
  assert.equal(sandbox, live);
});

const priceId = "price_premium";

test("current Stripe invoice schema resolves the subscription and Premium price", () => {
  const invoice = {
    parent: { subscription_details: { subscription: "sub_current" } },
    lines: { data: [{ pricing: { price_details: { price: priceId } } }] }
  };
  assert.equal(subscriptionIdFromInvoice(invoice), "sub_current");
  assert.equal(invoiceContainsPrice(invoice, priceId), true);
});

test("legacy invoice schema remains readable during API version transitions", () => {
  const invoice = {
    subscription: { id: "sub_legacy" },
    lines: { data: [{ price: { id: priceId } }] }
  };
  assert.equal(subscriptionIdFromInvoice(invoice), "sub_legacy");
  assert.equal(invoiceContainsPrice(invoice, priceId), true);
});

test("invoice events without the configured Premium price are ignored", () => {
  assert.equal(invoiceContainsPrice({ lines: { data: [{ price: { id: "price_other" } }] } }, priceId), false);
  assert.equal(invoiceContainsPrice({ lines: { data: [] } }, priceId), false);
});

test("malformed subscription references are rejected", () => {
  assert.equal(subscriptionIdFromInvoice({ parent: { subscription_details: { subscription: "cus_not_subscription" } } }), null);
  assert.equal(subscriptionIdFromInvoice({}), null);
});

test("subscription billing period supports Basil API item-level periods", () => {
  const subscription = { items: { data: [
    { price: { id: "price_other" }, current_period_end: 1_900_000_000 },
    { price: { id: priceId }, current_period_end: 1_800_000_000 }
  ] } };
  assert.equal(subscriptionPeriodEnd(subscription, priceId), 1_800_000_000);
});
