import type { CollectionSummary } from '@/app/actions/dashboard';

import { formatCollectionMinor } from './formatCollectionMinor';

export default function CollectionValues({
  summary,
  comparison,
}: {
  summary: CollectionSummary | undefined;
  comparison: string;
}) {
  if (!summary) {
    return '—';
  }
  if (summary.currencies.length === 0 && summary.unresolvedCount === 0) {
    return 'No collections';
  }

  return (
    <>
      {summary.currencies.map(({ currency, amountMinor, previousMinor }) => {
        const previous = Number(previousMinor);
        const change = previous > 0 ? (Number(amountMinor) - previous) / previous * 100 : null;
        return (
          <span className="block" key={currency}>
            <span>{formatCollectionMinor(amountMinor, currency)}</span>
            <span className="block text-sm font-normal text-muted-foreground">
              {change === null || !Number.isFinite(change)
                ? 'No prior comparison'
                : `${change > 0 ? '+' : ''}${change.toFixed(1)}% ${comparison}`}
            </span>
          </span>
        );
      })}
      {summary.unresolvedCount > 0 && (
        <span className="block text-sm font-normal text-muted-foreground">
          Unresolved collections:
          {' '}
          {summary.unresolvedCount}
        </span>
      )}
    </>
  );
}
