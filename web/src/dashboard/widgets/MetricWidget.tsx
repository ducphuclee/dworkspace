import type { DashboardWidget, PropDef, WidgetResult } from '../../types';
import { plural, t } from '../../i18n';
import { formatNumber } from '../../format';
import { describeFilters } from '../describe';

export default function MetricWidget({
  result,
  widget,
  schema,
  people,
  compact = false,
}: {
  result?: WidgetResult;
  widget: DashboardWidget;
  schema?: PropDef[];
  people?: Map<string, string>;
  /** Metric one grid row high: the value and the sub line sit side by side, no bar. */
  compact?: boolean;
}) {
  if (!result) return <div className="dash-skeleton" />;
  const aggregate = widget.query?.aggregate ?? 'count';
  const value = result.value === undefined ? '—' : formatNumber(result.value, { maximumFractionDigits: 2 });
  const filters = describeFilters(widget.query?.filters, schema, people);

  // What the number counts. A count shows "of N" when the server gave the
  // unfiltered total. Any other aggregate says how many rows it was computed
  // from, so a sum over three rows is not mistaken for one over three hundred.
  // result.of is a row count, so it is never shown against a non-count value.
  const parts: string[] = [];
  // Share of all rows, for a count against a known, non-empty total. A bar
  // shows the same share in the normal layout.
  let pct: number | null = null;
  let pctText = '';
  if (aggregate === 'count') {
    if (result.of !== undefined) parts.push(t('of {total}', { total: formatNumber(result.of) }));
    if (result.value !== undefined && result.of !== undefined && result.of > 0) {
      pct = Math.min(100, Math.max(0, Math.round((result.value / result.of) * 100)));
      pctText = formatNumber(pct / 100, { style: 'percent' });
      parts.push(pctText);
    }
  } else {
    parts.push(plural(result.count, '{n} row', '{n} rows', { n: formatNumber(result.count) }));
  }
  if (filters) parts.push(filters);
  const sub = parts.join(' · ');

  const subLine = sub ? (
    <div className="dash-metric-sub" title={sub}>
      {sub}
    </div>
  ) : null;

  if (compact) {
    return (
      <div className="dash-metric dash-metric--compact">
        <div className="dash-metric-value">{value}</div>
        {subLine}
      </div>
    );
  }

  return (
    <div className="dash-metric">
      <div className="dash-metric-stack">
        <div className="dash-metric-value">{value}</div>
        {subLine}
        {pct !== null && (
          <div className="dash-metric-bar" role="img" aria-label={t('{pct} of all rows', { pct: pctText })}>
            <div className="dash-metric-bar-fill" style={{ width: `${pct}%` }} />
          </div>
        )}
      </div>
    </div>
  );
}
