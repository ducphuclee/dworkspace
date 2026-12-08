import type { DashboardWidget, PropDef, WidgetResult } from '../../types';
import { t } from '../../i18n';
import { formatNumber } from '../../format';

type Row = NonNullable<WidgetResult['rows']>[number];

/** One cell as text. Option ids become option names, person ids become names;
 *  everything else is shown as plainly as its type allows. */
function cellText(v: unknown, prop: PropDef | undefined, people?: Map<string, string>): string {
  const options = prop?.options ?? [];
  const isPerson = prop?.type === 'person';
  const named = (id: string) =>
    isPerson ? (people?.get(id) ?? id) : (options.find((o) => o.id === id)?.name ?? id);
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return options.length || isPerson ? named(v) : v;
  if (typeof v === 'number') return formatNumber(v);
  if (typeof v === 'boolean') return v ? '✓' : '—';
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'string' ? named(x) : String(x))).join(', ');
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

export default function TableWidget({
  result,
  widget,
  schema,
  people,
  onOpenRow,
}: {
  result?: WidgetResult;
  widget: DashboardWidget;
  schema?: PropDef[];
  people?: Map<string, string>;
  onOpenRow: (id: string) => void;
}) {
  if (!result) return <div className="dash-skeleton" />;
  const rows: Row[] = result.rows ?? [];
  if (rows.length === 0) return <div className="dash-empty">{t('No data')}</div>;

  const columns = (widget.query?.columns ?? []).map((id) => {
    const prop = schema?.find((p) => p.id === id);
    return { id, prop, header: prop?.name || id };
  });

  return (
    <div className="dash-table-root">
      <div className="dash-table-scroll">
        <table className="dash-table">
          <thead>
            <tr>
              <th>{t('Name')}</th>
              {columns.map((c) => (
                <th key={c.id}>{c.header}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <td>
                  <button type="button" className="dash-table-link" onClick={() => onOpenRow(row.id)}>
                    {row.title || t('Untitled')}
                  </button>
                </td>
                {columns.map((c) => (
                  <td key={c.id}>{cellText(row.props?.[c.id], c.prop, people)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="dash-table-foot">
        {t('{shown} of {total}', {
          shown: formatNumber(rows.length),
          total: formatNumber(result.total ?? rows.length),
        })}
      </div>
    </div>
  );
}
