import type { DashboardWidget, PropDef, WidgetResult } from '../../types';
import { plural, t } from '../../i18n';
import { formatNumber } from '../../format';
import { describeFilters } from '../describe';

export default function MetricWidget({
  result,
  widget,
  schema,
  people,
}: {
  result?: WidgetResult;
  widget: DashboardWidget;
  schema?: PropDef[];
  people?: Map<string, string>;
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
  if (aggregate === 'count') {
    if (result.of !== undefined) parts.push(t('of {total}', { total: formatNumber(result.of) }));
  } else {
    parts.push(plural(result.count, '{n} row', '{n} rows', { n: formatNumber(result.count) }));
  }
  if (filters) parts.push(filters);
  const sub = parts.join(' · ');

  return (
    <div className="dash-metric">
      <div className="dash-metric-value">{value}</div>
      {sub && (
        <div className="dash-metric-sub" title={sub}>
          {sub}
        </div>
      )}
    </div>
  );
}
