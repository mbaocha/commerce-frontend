// Shared across Next's separately bundled server entry points. Never send payloads.
type Signal = (operation: string, outcome: string, org?: number, booking?: number) => void;

export const signals = globalThis as typeof globalThis & {
  dcSignal?: Signal;
  dcPool?: () => Record<string, number>;
};

export function observe(operation: 'payment' | 'booking' | 'refund' | 'recovery' | 'application', outcome: 'committed' | 'failed' | 'pending' | 'rejected' | 'unknown' | 'error' | 'warning' | 'info', org?: number, booking?: number) {
  try {
    signals.dcSignal?.(operation, outcome, org, booking);
  } catch {
    // No observability failure may change a transaction outcome.
  }
}
