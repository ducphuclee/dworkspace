import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import Portal from '../components/Portal';
import { api } from '../api';
import { useExclusiveModal } from '../modal';
import { t } from '../i18n';
import type {
  AggregateOp,
  DashboardWidget,
  DateBucket,
  Filter,
  FilterOp,
  PageMeta,
  PropDef,
  WidgetQuery,
  WidgetType,
} from '../types';
import { WIDGET_TYPES, WIDGETS, clampSize, widgetProblem } from './widgetRegistry';

const DEFAULT_QUERY: WidgetQuery = { aggregate: 'count' };
const MAX_COLUMNS = 12;
const MAX_FILTERS = 20;
const GROUP_TYPES: PropDef['type'][] = ['select', 'multiselect', 'person', 'checkbox', 'text', 'url', 'date', 'number'];
const NO_VALUE_OPS: FilterOp[] = ['is_empty', 'is_not_empty'];

const AGGREGATES: { op: AggregateOp; label: () => string }[] = [
  { op: 'count', label: () => t('Count') },
  { op: 'sum', label: () => t('Sum') },
  { op: 'avg', label: () => t('Average') },
  { op: 'min', label: () => t('Minimum') },
  { op: 'max', label: () => t('Maximum') },
];

const FILTER_OPS: { op: FilterOp; label: () => string }[] = [
  { op: 'is', label: () => t('is') },
  { op: 'is_not', label: () => t('is not') },
  { op: 'contains', label: () => t('contains') },
  { op: 'gt', label: () => t('greater than') },
  { op: 'lt', label: () => t('less than') },
  { op: 'is_empty', label: () => t('is empty') },
  { op: 'is_not_empty', label: () => t('is not empty') },
];

const SORTS: { value: string; label: () => string }[] = [
  { value: '', label: () => t('Default') },
  { value: 'value_desc', label: () => t('Largest first') },
  { value: 'value_asc', label: () => t('Smallest first') },
  { value: 'key_asc', label: () => t('A → Z') },
  { value: 'key_desc', label: () => t('Z → A') },
];

const BUCKETS: { value: DateBucket; label: () => string }[] = [
  { value: '', label: () => t('Day') },
  { value: 'month', label: () => t('Month') },
  { value: 'year', label: () => t('Year') },
];

// The server's English problems, translated here. widgetProblem and the
// filter check below return these strings; the map is the one place they
// are spelled out for translation.
const PROBLEMS: Record<string, () => string> = {
  'Unknown widget type.': () => t('Unknown widget type.'),
  'Choose a collection.': () => t('Choose a collection.'),
  'Choose a property to group by.': () => t('Choose a property to group by.'),
  'Choose a number property to aggregate.': () => t('Choose a number property to aggregate.'),
  'Choose a property for every filter.': () => t('Choose a property for every filter.'),
};

function isChart(type: WidgetType): boolean {
  return type === 'bar' || type === 'line' || type === 'pie';
}

// Keeps only the settings the widget's type reads. The server refuses a
// group-by on a metric or a sort on a table, so a leftover one from a
// previous type must not travel with the save.
function forType(w: DashboardWidget): DashboardWidget {
  if (w.type === 'text') return { id: w.id, type: w.type, title: w.title, w: w.w, h: w.h, text: w.text ?? '' };
  const q = w.query ?? DEFAULT_QUERY;
  const chart = isChart(w.type);
  return {
    ...w,
    text: undefined,
    query: {
      ...q,
      groupBy: chart ? q.groupBy : undefined,
      bucket: chart ? q.bucket : undefined,
      sort: chart ? q.sort : undefined,
      columns: w.type === 'table' ? q.columns : undefined,
    },
  };
}

// Drops the settings that the collection just loaded does not have.
function pruneTo(w: DashboardWidget, props: PropDef[]): DashboardWidget {
  const q = w.query;
  if (!q) return w;
  const has = (id: string | undefined) => !!id && props.some((p) => p.id === id);
  const groupBy = has(q.groupBy) ? q.groupBy : undefined;
  const groupProp = props.find((p) => p.id === groupBy);
  return {
    ...w,
    query: {
      ...q,
      property: has(q.property) ? q.property : undefined,
      groupBy,
      bucket: groupProp?.type === 'date' ? q.bucket : undefined,
      columns: q.columns?.filter((c) => has(c)),
      filters: q.filters?.filter((f) => has(f.property)),
      filterGroups: q.filterGroups
        ?.map((g) => g.filter((f) => has(f.property)))
        .filter((g) => g.length > 0),
    },
  };
}

function Field({ id, label, wide, children }: { id: string; label: string; wide?: boolean; children: ReactNode }) {
  return (
    <div className="dash-editor-field" style={wide ? { flexBasis: '100%' } : undefined}>
      <label htmlFor={id}>{label}</label>
      {children}
    </div>
  );
}

export default function WidgetEditor(props: {
  widget: DashboardWidget;
  workspaceId: string;
  pagesById: Map<string, PageMeta>;
  onSave: (w: DashboardWidget) => void;
  onClose: () => void;
}) {
  const [w, setW] = useState<DashboardWidget>(props.widget);
  const [schema, setSchema] = useState<PropDef[]>([]);
  // Which collection the schema above belongs to, so a stale answer is never
  // applied to a newly chosen source.
  const [schemaSource, setSchemaSource] = useState<string | undefined>(undefined);
  useExclusiveModal(props.onClose);

  const source = w.source;
  useEffect(() => {
    if (!source) {
      setSchema([]);
      setSchemaSource(undefined);
      return;
    }
    let alive = true;
    api.getCollection(source).then(
      (c) => {
        if (!alive) return;
        setSchema(c.schema ?? []);
        setSchemaSource(source);
      },
      () => {
        if (!alive) return;
        setSchema([]);
        setSchemaSource(undefined);
      },
    );
    return () => {
      alive = false;
    };
  }, [source]);

  // Runs once the new collection's schema is in: the old collection's
  // properties are judged against the new schema, never against the old one.
  useEffect(() => {
    if (!source || schemaSource !== source) return;
    setW((prev) => pruneTo(prev, schema));
  }, [schema, schemaSource, source]);

  const q: WidgetQuery = w.query ?? DEFAULT_QUERY;
  const patch = (p: Partial<DashboardWidget>) => setW((prev) => ({ ...prev, ...p }));
  const patchQuery = (p: Partial<WidgetQuery>) =>
    setW((prev) => ({ ...prev, query: { ...(prev.query ?? DEFAULT_QUERY), ...p } }));

  const changeType = (type: WidgetType) =>
    setW((prev) => {
      if (prev.type === type) return prev;
      if (type === 'text') return { id: prev.id, type, title: prev.title, w: prev.w, h: prev.h, text: '' };
      if (prev.type === 'text') {
        return { id: prev.id, type, title: prev.title, w: prev.w, h: prev.h, query: { ...DEFAULT_QUERY } };
      }
      return { ...prev, type };
    });

  const changeSource = (src: string) => patch({ source: src || undefined });

  const collections = [...props.pagesById.values()].filter(
    (p) => p.type === 'collection' && !p.trashed && !p.isTemplate && p.workspaceId === props.workspaceId,
  );
  const sourceKnown = !w.source || collections.some((p) => p.id === w.source);
  const groupProp = schema.find((p) => p.id === q.groupBy);
  const numberProps = schema.filter((p) => p.type === 'number');
  const groupProps = schema.filter((p) => GROUP_TYPES.includes(p.type));
  const columns = q.columns ?? [];
  const filters = q.filters ?? [];

  const setFilters = (next: Filter[]) => patchQuery({ filters: next });
  const updateFilter = (i: number, p: Partial<Filter>) =>
    setFilters(filters.map((f, j) => (j === i ? { ...f, ...p } : f)));
  const addFilter = () => setFilters([...filters, { property: schema[0]?.id ?? '', op: 'is', value: '' }]);
  const removeFilter = (i: number) => setFilters(filters.filter((_, j) => j !== i));

  const toggleColumn = (id: string) => {
    const on = columns.includes(id);
    if (!on && columns.length >= MAX_COLUMNS) return;
    patchQuery({ columns: on ? columns.filter((c) => c !== id) : [...columns, id] });
  };

  const filterProblem = filters.some((f) => !f.property) ? 'Choose a property for every filter.' : null;
  const problem = widgetProblem(w) ?? filterProblem;

  const save = () => props.onSave(forType(w));

  return (
    <Portal>
      <div className="modal-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) props.onClose(); }}>
        <div className="dialog" role="dialog" aria-modal="true" aria-label={t('Edit widget')}>
          <h2>{t('Edit widget')}</h2>
          <div className="dash-editor">
            <Field id="dash-widget-title" label={t('Title')} wide>
              <input
                id="dash-widget-title"
                type="text"
                maxLength={200}
                value={w.title}
                placeholder={WIDGETS[w.type].label()}
                onChange={(e) => patch({ title: e.target.value })}
              />
            </Field>

            <Field id="dash-widget-type" label={t('Type')}>
              <select id="dash-widget-type" value={w.type} onChange={(e) => changeType(e.target.value as WidgetType)}>
                {WIDGET_TYPES.map((type) => (
                  <option key={type} value={type}>{WIDGETS[type].label()}</option>
                ))}
              </select>
            </Field>

            {w.type === 'text' ? (
              <Field id="dash-widget-text" label={t('Text')} wide>
                <textarea
                  id="dash-widget-text"
                  maxLength={10000}
                  value={w.text ?? ''}
                  onChange={(e) => patch({ text: e.target.value })}
                />
              </Field>
            ) : (
              <>
                <Field id="dash-widget-source" label={t('Collection')} wide>
                  <select id="dash-widget-source" value={w.source ?? ''} onChange={(e) => changeSource(e.target.value)}>
                    <option value="">{t('Choose a collection')}</option>
                    {!sourceKnown && <option value={w.source ?? ''}>{t('Unavailable collection')}</option>}
                    {collections.map((p) => (
                      <option key={p.id} value={p.id}>{p.title || t('Untitled')}</option>
                    ))}
                  </select>
                </Field>

                <Field id="dash-widget-aggregate" label={t('Aggregate')}>
                  <select
                    id="dash-widget-aggregate"
                    value={q.aggregate}
                    onChange={(e) => patchQuery({ aggregate: e.target.value as AggregateOp })}
                  >
                    {AGGREGATES.map((a) => (
                      <option key={a.op} value={a.op}>{a.label()}</option>
                    ))}
                  </select>
                </Field>

                {q.aggregate !== 'count' && (
                  <Field id="dash-widget-property" label={t('Property')}>
                    <select
                      id="dash-widget-property"
                      value={q.property ?? ''}
                      onChange={(e) => patchQuery({ property: e.target.value || undefined })}
                    >
                      <option value="">{t('Choose a property')}</option>
                      {numberProps.map((p) => (
                        <option key={p.id} value={p.id}>{p.name || p.id}</option>
                      ))}
                    </select>
                  </Field>
                )}

                {isChart(w.type) && (
                  <Field id="dash-widget-group" label={t('Group by')}>
                    <select
                      id="dash-widget-group"
                      value={q.groupBy ?? ''}
                      onChange={(e) => {
                        const next = schema.find((p) => p.id === e.target.value);
                        patchQuery({
                          groupBy: e.target.value || undefined,
                          bucket: next?.type === 'date' ? q.bucket : undefined,
                        });
                      }}
                    >
                      <option value="">{t('Choose a property')}</option>
                      {groupProps.map((p) => (
                        <option key={p.id} value={p.id}>{p.name || p.id}</option>
                      ))}
                    </select>
                  </Field>
                )}

                {isChart(w.type) && groupProp?.type === 'date' && (
                  <Field id="dash-widget-bucket" label={t('Group dates by')}>
                    <select
                      id="dash-widget-bucket"
                      value={q.bucket ?? ''}
                      onChange={(e) => patchQuery({ bucket: e.target.value as DateBucket })}
                    >
                      {BUCKETS.map((b) => (
                        <option key={b.value} value={b.value}>{b.label()}</option>
                      ))}
                    </select>
                  </Field>
                )}

                {isChart(w.type) && (
                  <Field id="dash-widget-sort" label={t('Sort')}>
                    <select
                      id="dash-widget-sort"
                      value={q.sort ?? ''}
                      onChange={(e) => patchQuery({ sort: e.target.value || undefined })}
                    >
                      {SORTS.map((s) => (
                        <option key={s.value} value={s.value}>{s.label()}</option>
                      ))}
                    </select>
                  </Field>
                )}

                {(isChart(w.type) || w.type === 'table') && (
                  <Field id="dash-widget-limit" label={t('Limit')}>
                    <input
                      id="dash-widget-limit"
                      type="number"
                      min={1}
                      max={50}
                      placeholder={t('Default')}
                      value={q.limit ?? ''}
                      onChange={(e) => {
                        const n = parseInt(e.target.value, 10);
                        patchQuery({ limit: Number.isFinite(n) ? Math.min(50, Math.max(1, n)) : undefined });
                      }}
                    />
                  </Field>
                )}

                {w.type === 'table' && (
                  <div className="dash-editor-field">
                    <span>{t('Columns')}</span>
                    {schema.map((p) => {
                      const on = columns.includes(p.id);
                      return (
                        <label key={p.id} className="dash-editor-check">
                          <input
                            type="checkbox"
                            checked={on}
                            disabled={!on && columns.length >= MAX_COLUMNS}
                            onChange={() => toggleColumn(p.id)}
                          />
                          {p.name || p.id}
                        </label>
                      );
                    })}
                  </div>
                )}

                <div className="dash-editor-field">
                  <span>{t('Filters')}</span>
                  {filters.map((f, i) => (
                    <div className="dash-editor-row" key={i}>
                      <div className="dash-editor-field">
                        <select
                          aria-label={t('Property')}
                          value={f.property}
                          onChange={(e) => updateFilter(i, { property: e.target.value })}
                        >
                          <option value="">{t('Choose a property')}</option>
                          {schema.map((p) => (
                            <option key={p.id} value={p.id}>{p.name || p.id}</option>
                          ))}
                        </select>
                      </div>
                      <div className="dash-editor-field">
                        <select
                          aria-label={t('Condition')}
                          value={f.op ?? 'is'}
                          onChange={(e) => updateFilter(i, { op: e.target.value as FilterOp })}
                        >
                          {FILTER_OPS.map((o) => (
                            <option key={o.op} value={o.op}>{o.label()}</option>
                          ))}
                        </select>
                      </div>
                      {!NO_VALUE_OPS.includes(f.op ?? 'is') && (
                        <div className="dash-editor-field">
                          <input
                            type="text"
                            aria-label={t('Value')}
                            value={f.value}
                            onChange={(e) => updateFilter(i, { value: e.target.value })}
                          />
                        </div>
                      )}
                      <button
                        className="dash-icon-btn"
                        title={t('Remove filter')}
                        aria-label={t('Remove filter')}
                        onClick={() => removeFilter(i)}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  ))}
                  <div>
                    <button
                      className="btn btn-sm"
                      disabled={schema.length === 0 || filters.length >= MAX_FILTERS}
                      onClick={addFilter}
                    >
                      <Plus size={14} /> {t('Add filter')}
                    </button>
                  </div>
                </div>
              </>
            )}

            <div className="dash-editor-row">
              <Field id="dash-widget-width" label={t('Width (columns)')}>
                <input
                  id="dash-widget-width"
                  type="number"
                  min={1}
                  max={12}
                  value={w.w}
                  onChange={(e) => patch({ w: clampSize(Number(e.target.value)) })}
                />
              </Field>
              <Field id="dash-widget-height" label={t('Height (rows)')}>
                <input
                  id="dash-widget-height"
                  type="number"
                  min={1}
                  max={12}
                  value={w.h}
                  onChange={(e) => patch({ h: clampSize(Number(e.target.value)) })}
                />
              </Field>
            </div>
          </div>
          {problem !== null && <p className="dialog-error">{PROBLEMS[problem]?.() ?? problem}</p>}
          <div className="dialog-buttons">
            <button className="btn" onClick={props.onClose}>{t('Cancel')}</button>
            <button className="btn primary" disabled={problem !== null} onClick={save}>{t('Save')}</button>
          </div>
        </div>
      </div>
    </Portal>
  );
}
