import type { DashboardWidget, WidgetResult } from '../../types';
import { plural } from '../../i18n';
import { formatNumber } from '../../format';

export default function MetricWidget({ result, widget }: { result?: WidgetResult; widget: DashboardWidget }) {
  if (!result) return <div className="dash-skeleton" />;
  const aggregate = widget.query?.aggregate ?? 'count';
  const value = result.value === undefined ? '—' : formatNumber(result.value, { maximumFractionDigits: 2 });
  // A count is the number itself; any other aggregate says how many rows it
  // was computed from, so a sum over three rows is not mistaken for one over three hundred.
  const caption =
    aggregate === 'count'
      ? null
      : plural(result.count, '{n} row', '{n} rows', { n: formatNumber(result.count) });
  return (
    <div className="dash-metric-wrap">
      <div className="dash-metric">{value}</div>
      {caption && <div className="dash-metric-caption">{caption}</div>}
    </div>
  );
}
