export function subscriptionIdFromInvoice(invoice) {
  const value = invoice?.parent?.subscription_details?.subscription ?? invoice?.subscription;
  const id = typeof value === "string" ? value : value?.id;
  return typeof id === "string" && /^sub_[A-Za-z0-9]+$/.test(id) ? id : null;
}

export function invoiceContainsPrice(invoice, expectedPriceId) {
  if (!Array.isArray(invoice?.lines?.data) || !expectedPriceId) return false;
  return invoice.lines.data.some((line) => {
    const price = line?.price?.id ?? line?.pricing?.price_details?.price;
    return price === expectedPriceId;
  });
}

export function subscriptionPeriodEnd(subscription, expectedPriceId) {
  const matchingItem = subscription?.items?.data?.find((item) => item?.price?.id === expectedPriceId);
  const periodEnd = matchingItem?.current_period_end ?? subscription?.current_period_end;
  return Number.isSafeInteger(periodEnd) && periodEnd >= 0 && periodEnd <= 253402300799 ? periodEnd : null;
}
