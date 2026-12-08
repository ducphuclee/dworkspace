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
const MAX_GROUPS = 10;
const MAX_GROUP_CONDITIONS = 20;
const GROUP_TYPES: PropDef['type'][] = ['select', 'multiselect', 'person', 'checkbox', 'text', 'url', 'date', 'number'];
// Properties whose value is computed or linked, so a table cannot sort by them.
const UNSORTABLE: PropDef['type'][] = ['formula', 'rollup', 'relation', 'backrelation', 'checklist', 'lastActivity'];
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

// A table sort is "<property id>:<asc|desc>". Charts keep their own values
// (SORTS), which have no colon, so the two never read as each other.
function sortProp(sort: string | undefined): string | undefined {
  if (!sort || !sort.includes(':')) return undefined;
  return sort.slice(0, sort.lastIndexOf(':'));
}

function sortDir(sort: string | undefined): 'asc' | 'desc' {
  return sort?.endsWith(':desc') ? 'desc' : 'asc';
}

// Keeps only the settings the widget's type reads. The server refuses a
// group-by on a metric or a sort the type does not take, so a leftover one from
// a previous type must not travel with the save. Groups with no conditions are
// dropped here, so an emptied group never reaches the server.
function forType(w: DashboardWidget): DashboardWidget {
  if (w.type === 'text') return { id: w.id, type: w.type, title: w.title, w: w.w, h: w.h, text: w.text ?? '' };
  const q = w.query ?? DEFAULT_QUERY;
  const chart = isChart(w.type);
  const table = w.type === 'table';
  const groups = (q.filterGroups ?? []).filter((g) => g.length > 0);
  return {
    ...w,
    text: undefined,
    query: {
      ...q,
      groupBy: chart ? q.groupBy : undefined,
      bucket: chart ? q.bucket : undefined,
      sort: chart
        ? SORTS.some((s) => s.value === q.sort)
          ? q.sort
          : undefined
        : table && sortProp(q.sort) !== undefined
          ? q.sort
          : undefined,
      columns: table ? q.columns : undefined,
      filterGroups: groups.length > 0 ? groups : undefined,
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
  const sp = sortProp(q.sort);
  return {
    ...w,
    query: {
      ...q,
      property: has(q.property) ? q.property : undefined,
      groupBy,
      bucket: groupProp?.type === 'date' ? q.bucket : undefined,
      sort: sp !== undefined && !has(sp) ? undefined : q.sort,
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

// One condition: property, operator, value. Used by the flat filters and by
// every condition inside a filter group.
function FilterRow({
  f,
  schema,
  removeLabel,
  onChange,
  onRemove,
}: {
  f: Filter;
  schema: PropDef[];
  removeLabel: string;
  onChange: (p: Partial<Filter>) => void;
  onRemove: () => void;
}) {
  const prop = schema.find((p) => p.id === f.property);
  // A select or checkbox property gets a choice of its values; the other
  // types keep a free text box.
  let valueControl: ReactNode;
  if (prop?.type === 'select' || prop?.type === 'multiselect') {
    valueControl = (
      <select aria-label={t('Value')} value={f.value} onChange={(e) => onChange({ value: e.target.value })}>
        <option value="">{t('Choose a value')}</option>
        {(prop.options ?? []).map((o) => (
          <option key={o.id} value={o.id}>{o.name}</option>
        ))}
      </select>
    );
  } else if (prop?.type === 'checkbox') {
    valueControl = (
      <select aria-label={t('Value')} value={f.value} onChange={(e) => onChange({ value: e.target.value })}>
        <option value="">{t('Choose a value')}</option>
        <option value="true">{t('Checked')}</option>
        <option value="false">{t('Unchecked')}</option>
      </select>
    );
  } else {
    valueControl = (
      <input type="text" aria-label={t('Value')} value={f.value} onChange={(e) => onChange({ value: e.target.value })} />
    );
  }
  // A value from the old property means nothing for the new one, so choosing
  // a property clears the value.
  return (
    <div className="dash-editor-row">
      <div className="dash-editor-field">
        <select aria-label={t('Property')} value={f.property} onChange={(e) => onChange({ property: e.target.value, value: '' })}>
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
          onChange={(e) => onChange({ op: e.target.value as FilterOp })}
        >
          {FILTER_OPS.map((o) => (
            <option key={o.op} value={o.op}>{o.label()}</option>
          ))}
        </select>
      </div>
      {!NO_VALUE_OPS.includes(f.op ?? 'is') && <div className="dash-editor-field">{valueControl}</div>}
      <button className="dash-icon-btn" title={removeLabel} aria-label={removeLabel} onClick={onRemove}>
        <Trash2 size={14} />
      </button>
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
  const groups = q.filterGroups ?? [];
  const sortOptions = schema.filter((p) => !UNSORTABLE.includes(p.type));
  const tableSortProp = sortProp(q.sort);

  const setFilters = (next: Filter[]) => patchQuery({ filters: next });
  const updateFilter = (i: number, p: Partial<Filter>) =>
    setFilters(filters.map((f, j) => (j === i ? { ...f, ...p } : f)));
  const newFilter = (): Filter => ({ property: schema[0]?.id ?? '', op: 'is', value: '' });
  const addFilter = () => setFilters([...filters, newFilter()]);
  const removeFilter = (i: number) => setFilters(filters.filter((_, j) => j !== i));

  const setGroups = (next: Filter[][]) => patchQuery({ filterGroups: next });
  const updateGroupFilter = (gi: number, fi: number, p: Partial<Filter>) =>
    setGroups(groups.map((g, j) => (j === gi ? g.map((f, k) => (k === fi ? { ...f, ...p } : f)) : g)));
  const removeGroupFilter = (gi: number, fi: number) =>
    setGroups(groups.map((g, j) => (j === gi ? g.filter((_, k) => k !== fi) : g)));
  const addGroupFilter = (gi: number) =>
    setGroups(groups.map((g, j) => (j === gi ? [...g, newFilter()] : g)));
  const addGroup = () => setGroups([...groups, [newFilter()]]);
  const removeGroup = (gi: number) => setGroups(groups.filter((_, j) => j !== gi));

  const toggleColumn = (id: string) => {
    const on = columns.includes(id);
    if (!on && columns.length >= MAX_COLUMNS) return;
    patchQuery({ columns: on ? columns.filter((c) => c !== id) : [...columns, id] });
  };

  const hasBlankCondition =
    filters.some((f) => !f.property) || groups.some((g) => g.some((f) => !f.property));
  const filterProblem = hasBlankCondition ? 'Choose a property for every filter.' : null;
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

                {w.type === 'table' && (
                  <Field id="dash-widget-table-sort" label={t('Sort')}>
                    <select
                      id="dash-widget-table-sort"
                      value={tableSortProp ?? ''}
                      onChange={(e) =>
                        patchQuery({
                          sort: e.target.value ? `${e.target.value}:${sortDir(q.sort)}` : undefined,
                        })
                      }
                    >
                      <option value="">{t('Default')}</option>
                      {sortOptions.map((p) => (
                        <option key={p.id} value={p.id}>{p.name || p.id}</option>
                      ))}
                    </select>
                  </Field>
                )}

                {w.type === 'table' && tableSortProp !== undefined && (
                  <Field id="dash-widget-table-sort-dir" label={t('Direction')}>
                    <select
                      id="dash-widget-table-sort-dir"
                      value={sortDir(q.sort)}
                      onChange={(e) => patchQuery({ sort: `${tableSortProp}:${e.target.value}` })}
                    >
                      <option value="asc">{t('Ascending')}</option>
                      <option value="desc">{t('Descending')}</option>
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
                    <FilterRow
                      key={i}
                      f={f}
                      schema={schema}
                      removeLabel={t('Remove filter')}
                      onChange={(p) => updateFilter(i, p)}
                      onRemove={() => removeFilter(i)}
                    />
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

                <div className="dash-editor-field">
                  <span>{t('Any of these groups')}</span>
                  <p className="dash-editor-hint">
                    {t('A row must match every filter above and at least one of these groups.')}
                  </p>
                  {groups.map((g, gi) => (
                    <div className="dash-editor-group" key={gi}>
                      <div className="dash-editor-group-head">
                        <span>{t('Group {n}', { n: gi + 1 })}</span>
                        <button
                          className="dash-icon-btn"
                          title={t('Remove group')}
                          aria-label={t('Remove group')}
                          onClick={() => removeGroup(gi)}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                      {g.map((f, fi) => (
                        <FilterRow
                          key={fi}
                          f={f}
                          schema={schema}
                          removeLabel={t('Remove condition')}
                          onChange={(p) => updateGroupFilter(gi, fi, p)}
                          onRemove={() => removeGroupFilter(gi, fi)}
                        />
                      ))}
                      <div>
                        <button
                          className="btn btn-sm"
                          disabled={schema.length === 0 || g.length >= MAX_GROUP_CONDITIONS}
                          onClick={() => addGroupFilter(gi)}
                        >
                          <Plus size={14} /> {t('Add condition')}
                        </button>
                      </div>
                    </div>
                  ))}
                  <div>
                    <button
                      className="btn btn-sm"
                      disabled={schema.length === 0 || groups.length >= MAX_GROUPS}
                      onClick={addGroup}
                    >
                      <Plus size={14} /> {t('Add group')}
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
