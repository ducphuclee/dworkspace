import type { DashboardWidget, PropDef, WidgetResult } from '../../types';
import { t } from '../../i18n';
import { formatDay, formatNumber } from '../../format';

type Row = NonNullable<WidgetResult['rows']>[number];

/** One cell as text. Option ids become option names, person ids become names;
 *  everything else is shown as plainly as its type allows. */
function cellText(v: unknown, prop: PropDef | undefined, people?: Map<string, string>): string {
  const options = prop?.options ?? [];
  const isPerson = prop?.type === 'person';
  const named = (id: string) =>
    isPerson ? (people?.get(id) ?? id) : (options.find((o) => o.id === id)?.name ?? id);
  if (v === null || v === undefined) return '';
  if (prop?.type === 'date' && typeof v === 'string') return formatDay(v) || v;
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
  interactive = true,
}: {
  result?: WidgetResult;
  widget: DashboardWidget;
  schema?: PropDef[];
  people?: Map<string, string>;
  onOpenRow: (id: string) => void;
  /** false in edit mode: rows are plain text, not clickable or focusable. */
  interactive?: boolean;
}) {
  if (!result) return <div className="dash-skeleton" />;
  const rows: Row[] = result.rows ?? [];
  if (rows.length === 0) return <div className="dash-empty">{t('No data')}</div>;

  const columns = (widget.query?.columns ?? []).map((id) => {
    const prop = schema?.find((p) => p.id === id);
    return { id, prop, header: prop?.name || id };
  });
  // The title takes 40% when there are other columns; the rest share what is left.
  // Short, fixed-shape values (a date, a number, a tick) get a fixed width;
  // the title takes up to 40% and text-like columns share what is left.
  const fixedWidth = (type: string | undefined) =>
    type === 'date' ? '7.5em' : type === 'number' ? '6em' : type === 'checkbox' ? '4em' : undefined;
  const flexible = columns.filter((c) => !fixedWidth(c.prop?.type)).length;
  const titleWidth = columns.length ? (flexible ? '40%' : undefined) : '100%';

  return (
    <div className="dash-table-root">
      <div className="dash-table-scroll">
        <table className="dash-table">
          <colgroup>
            <col style={{ width: titleWidth }} />
            {columns.map((c) => (
              <col key={c.id} style={{ width: fixedWidth(c.prop?.type) }} />
            ))}
          </colgroup>
          <thead>
            <tr>
              <th title={t('Name')}>
                <span className="dash-cell">{t('Name')}</span>
              </th>
              {columns.map((c) => (
                <th key={c.id} title={c.header}>
                  <span className="dash-cell">{c.header}</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const title = row.title || t('Untitled');
              const open = () => onOpenRow(row.id);
              return (
                <tr
                  key={row.id}
                  className={interactive ? 'dash-table-row' : undefined}
                  tabIndex={interactive ? 0 : undefined}
                  aria-label={interactive ? title : undefined}
                  onClick={interactive ? open : undefined}
                  onKeyDown={
                    interactive
                      ? (e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            open();
                          }
                        }
                      : undefined
                  }
                >
                  <td title={title}>
                    <span className="dash-cell">{title}</span>
                  </td>
                  {columns.map((c) => {
                    const text = cellText(row.props?.[c.id], c.prop, people);
                    return (
                      <td key={c.id} title={text}>
                        <span className="dash-cell">{text}</span>
                      </td>
                    );
                  })}
                </tr>
              );
            })}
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
