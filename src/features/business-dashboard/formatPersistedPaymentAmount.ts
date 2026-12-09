export function formatPersistedPaymentAmount(amount: number, currency: string | null): string {
  const value = amount.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return currency ? `${value} ${currency}` : `${value} (currency unavailable)`;
}
