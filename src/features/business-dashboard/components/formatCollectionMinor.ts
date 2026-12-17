export function formatCollectionMinor(value: string, currency: string) {
  const amount = BigInt(value);
  const whole = (amount / 100n).toLocaleString('en-US');
  const fractional = (amount % 100n).toString().padStart(2, '0');
  return `${whole}.${fractional} ${currency}`;
}
