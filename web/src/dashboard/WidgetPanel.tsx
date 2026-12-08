import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Plus, Table2, Trash2, X } from 'lucide-react';
import { t } from '../i18n';
import { FilterSortControls, propTypeIcon } from '../components/CollectionView';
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
import { MultiPicker, Picker, Segmented, type PickerItem } from './Picker';
import { loadSchema } from './schemaCache';
import { WIDGET_TYPES, WIDGETS, widgetProblem } from './widgetRegistry';

const DEFAULT_QUERY: WidgetQuery = { aggregate: 'count' };
const NO_PROPS: PropDef[] = [];
const MAX_COLUMNS = 12;
const MAX_GROUPS = 10;
const MAX_GROUP_CONDITIONS = 20;
const MAX_LIMIT = 50;
// The server's defaults (dashboard_model.go): table rows and chart groups.
const DEFAULT_TABLE_LIMIT = 10;
const DEFAULT_GROUP_LIMIT = 20;
const GROUP_TYPES: PropDef['type'][] = ['select', 'multiselect', 'person', 'checkbox', 'text', 'url', 'date', 'number'];
// Properties whose value is computed or linked, so a table cannot sort by them.
const UNSORTABLE: PropDef['type'][] = ['formula', 'rollup', 'relation', 'backrelation', 'checklist', 'lastActivity'];
const NO_VALUE_OPS: FilterOp[] = ['is_empty', 'is_not_empty'];

const AGGREGATES: { op: AggregateOp; label: () => string }[] = [
  { op: 'count', label: () => t('Count rows') },
  { op: 'sum', label: () => t('Sum of…') },
  { op: 'avg', label: () => t('Average of…') },
  { op: 'min', label: () => t('Minimum of…') },
  { op: 'max', label: () => t('Maximum of…') },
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
  if (w.type === 'text') return { id: w.id, type: w.type, title: w.title, w: w.w, h: w.h, x: w.x, y: w.y, text: w.text ?? '' };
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

function toItems(props: PropDef[]): PickerItem[] {
  return props.map((p) => ({ value: p.id, label: p.name || p.id, icon: propTypeIcon(p.type) }));
}

function Section({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="dash-panel-section">
      <span className="dash-panel-label">{label}</span>
      {children}
    </div>
  );
}

// One condition: property, operator, value. Used by every condition inside a
// filter group.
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
      <Picker
        ariaLabel={t('Value')}
        placeholder={t('Choose a value')}
        clearLabel={t('Choose a value')}
        value={f.value}
        items={(prop.options ?? []).map((o) => ({ value: o.id, label: o.name }))}
        onChange={(v) => onChange({ value: v })}
      />
    );
  } else if (prop?.type === 'checkbox') {
    valueControl = (
      <Picker
        ariaLabel={t('Value')}
        placeholder={t('Choose a value')}
        clearLabel={t('Choose a value')}
        value={f.value}
        items={[
          { value: 'true', label: t('Checked') },
          { value: 'false', label: t('Unchecked') },
        ]}
        onChange={(v) => onChange({ value: v })}
      />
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
        <Picker
          ariaLabel={t('Property')}
          placeholder={t('Choose a property')}
          clearLabel={t('Choose a property')}
          searchPlaceholder={t('Search properties…')}
          value={f.property}
          items={toItems(schema)}
          onChange={(v) => onChange({ property: v, value: '' })}
        />
      </div>
      <div className="dash-editor-field">
        <Picker
          ariaLabel={t('Condition')}
          placeholder={t('Condition')}
          searchable={false}
          value={f.op ?? 'is'}
          items={FILTER_OPS.map((o) => ({ value: o.op, label: o.label() }))}
          onChange={(v) => onChange({ op: v as FilterOp })}
        />
      </div>
      {!NO_VALUE_OPS.includes(f.op ?? 'is') && <div className="dash-editor-field">{valueControl}</div>}
      <button className="dash-icon-btn" title={removeLabel} aria-label={removeLabel} onClick={onRemove}>
        <Trash2 size={14} />
      </button>
    </div>
  );
}

// The limit is typed as text (digits only). It commits every in-range value as
// it is typed and clamps to 1..50 when the field loses focus.
function LimitInput({
  limit,
  fallback,
  onCommit,
}: {
  limit: number | undefined;
  fallback: number;
  onCommit: (n: number | undefined) => void;
}) {
  const [text, setText] = useState(limit !== undefined ? String(limit) : '');
  return (
    <input
      className="dash-panel-input"
      type="text"
      inputMode="numeric"
      pattern="[0-9]*"
      aria-label={t('Limit')}
      placeholder={t('Default ({n})', { n: fallback })}
      value={text}
      onChange={(e) => {
        const digits = e.target.value.replace(/\D/g, '');
        setText(digits);
        if (digits === '') {
          onCommit(undefined);
          return;
        }
        const n = parseInt(digits, 10);
        if (n >= 1 && n <= MAX_LIMIT) onCommit(n);
      }}
      onBlur={() => {
        if (text === '') return;
        const n = Math.min(MAX_LIMIT, Math.max(1, parseInt(text, 10)));
        setText(String(n));
        if (n !== limit) onCommit(n);
      }}
    />
  );
}

export default function WidgetPanel(props: {
  widget: DashboardWidget;
  isNew: boolean;
  workspaceId: string;
  pagesById: Map<string, PageMeta>;
  onChange: (w: DashboardWidget) => void;
  onDone: () => void;
  onCancel: () => void;
}) {
  const { widget: w, isNew, workspaceId, pagesById, onChange, onDone, onCancel } = props;
  const headRef = useRef<HTMLHeadingElement>(null);
  const cancelRef = useRef(onCancel);
  cancelRef.current = onCancel;
  // The latest widget, for the schema effect (which runs after an await).
  const widgetRef = useRef(w);
  widgetRef.current = w;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  // The schema, tagged with the collection it belongs to, so a stale answer is
  // never applied to a newly chosen source.
  const [loaded, setLoaded] = useState<{ source: string; schema: PropDef[] } | null>(null);
  const source = w.source;

  useEffect(() => {
    headRef.current?.focus();
  }, []);

  // Esc is Cancel, unless a picker popover is open (it closes itself on Esc).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (document.querySelector('.dpick-pop')) return;
      cancelRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    if (!source) return;
    let alive = true;
    loadSchema(source).then(
      (schema) => {
        if (alive) setLoaded({ source, schema: schema ?? NO_PROPS });
      },
      () => {
        if (alive) setLoaded(null);
      },
    );
    return () => {
      alive = false;
    };
  }, [source]);

  // Runs once the new collection's schema is in: the old collection's
  // properties are judged against the new schema, never against the old one.
  useEffect(() => {
    if (!loaded || loaded.source !== source) return;
    const cur = widgetRef.current;
    const next = pruneTo(cur, loaded.schema);
    if (JSON.stringify(next) !== JSON.stringify(cur)) onChangeRef.current(forType(next));
  }, [loaded, source]);

  const schema = loaded && loaded.source === source ? loaded.schema : NO_PROPS;
  const q: WidgetQuery = w.query ?? DEFAULT_QUERY;
  const columns = q.columns ?? [];
  const filters = q.filters ?? [];
  const groups = q.filterGroups ?? [];

  // Every edit goes out at once; the canvas redraws from it.
  const emit = (next: DashboardWidget) => {
    let out = next;
    // A new chart starts by hiding its empty bucket.
    if (isNew && isChart(next.type) && next.query && next.query.hideEmpty === undefined) {
      out = { ...next, query: { ...next.query, hideEmpty: true } };
    }
    onChange(forType(out));
  };
  const patchQuery = (p: Partial<WidgetQuery>) => emit({ ...w, query: { ...q, ...p } });

  const changeType = (type: WidgetType) => {
    if (w.type === type) return;
    if (type === 'text') {
      emit({ id: w.id, type, title: w.title, w: w.w, h: w.h, x: w.x, y: w.y, text: '' });
      return;
    }
    if (w.type === 'text') {
      emit({ id: w.id, type, title: w.title, w: w.w, h: w.h, x: w.x, y: w.y, query: { ...DEFAULT_QUERY } });
      return;
    }
    emit({ ...w, type });
  };

  const changeSource = (src: string) => emit({ ...w, source: src || undefined });

  const collections = [...pagesById.values()].filter(
    (p) => p.type === 'collection' && !p.trashed && !p.isTemplate && p.workspaceId === workspaceId,
  );
  const sourceKnown = !source || collections.some((p) => p.id === source);
  const sourceItems: PickerItem[] = [
    ...collections.map((p) => ({ value: p.id, label: p.title || t('Untitled'), icon: <Table2 size={14} aria-hidden="true" /> })),
    ...(source && !sourceKnown
      ? [{ value: source, label: t('Unavailable collection'), icon: <Table2 size={14} aria-hidden="true" /> }]
      : []),
  ];

  const numberProps = schema.filter((p) => p.type === 'number');
  const groupProps = schema.filter((p) => GROUP_TYPES.includes(p.type));
  const sortOptions = schema.filter((p) => !UNSORTABLE.includes(p.type));
  const groupProp = schema.find((p) => p.id === q.groupBy);
  const tableSortProp = sortProp(q.sort);
  const showAggregate = w.type === 'metric' || isChart(w.type);

  const setGroups = (next: Filter[][]) => patchQuery({ filterGroups: next });
  const updateGroupFilter = (gi: number, fi: number, p: Partial<Filter>) =>
    setGroups(groups.map((g, j) => (j === gi ? g.map((f, k) => (k === fi ? { ...f, ...p } : f)) : g)));
  const removeGroupFilter = (gi: number, fi: number) =>
    setGroups(groups.map((g, j) => (j === gi ? g.filter((_, k) => k !== fi) : g)));
  const addGroupFilter = (gi: number) =>
    setGroups(groups.map((g, j) => (j === gi ? [...g, newFilter()] : g)));
  const addGroup = () => setGroups([...groups, [newFilter()]]);
  const removeGroup = (gi: number) => setGroups(groups.filter((_, j) => j !== gi));
  // A new condition starts blank; the problem line asks for its property.
  function newFilter(): Filter {
    return { property: schema[0]?.id ?? '', op: 'is', value: '' };
  }

  const hasBlankCondition =
    filters.some((f) => !f.property) || groups.some((g) => g.some((f) => !f.property));
  const filterProblem = hasBlankCondition ? 'Choose a property for every filter.' : null;
  const problem = widgetProblem(w) ?? filterProblem;
  const noConditions = filters.length === 0 && !groups.some((g) => g.length > 0);

  const aggregateItems: PickerItem[] = AGGREGATES.map((a) => ({ value: a.op, label: a.label() }));
  const sortItems: PickerItem[] = SORTS.filter((s) => s.value !== '').map((s) => ({ value: s.value, label: s.label() }));
  const tableSortItems = toItems(sortOptions);

  return (
    <aside className="dash-panel" role="dialog" aria-label={isNew ? t('New widget') : t('Edit widget')}>
      <div className="dash-panel-head">
        <h2 ref={headRef} tabIndex={-1} className="dash-panel-title">
          {isNew ? t('New widget') : t('Edit widget')}
        </h2>
        <button type="button" className="dash-icon-btn" title={t('Close')} aria-label={t('Close')} onClick={onCancel}>
          <X size={16} aria-hidden="true" />
        </button>
      </div>

      <div className="dash-panel-body">
        <Section label={t('Type')}>
          <div className="dash-type-grid" role="group" aria-label={t('Type')}>
            {WIDGET_TYPES.map((type) => {
              const spec = WIDGETS[type];
              const Icon = spec.icon;
              const on = type === w.type;
              return (
                <button
                  key={type}
                  type="button"
                  className={'dash-type' + (on ? ' on' : '')}
                  aria-pressed={on}
                  onClick={() => changeType(type)}
                >
                  <Icon size={18} aria-hidden="true" />
                  <span>{spec.label()}</span>
                </button>
              );
            })}
          </div>
        </Section>

        <div className="dash-panel-section">
          <label className="dash-panel-label" htmlFor="dash-panel-title">{t('Title')}</label>
          <input
            id="dash-panel-title"
            className="dash-panel-input"
            type="text"
            maxLength={200}
            value={w.title}
            placeholder={WIDGETS[w.type].label()}
            onChange={(e) => emit({ ...w, title: e.target.value })}
          />
        </div>

        {w.type === 'text' ? (
          <div className="dash-panel-section">
            <label className="dash-panel-label" htmlFor="dash-panel-text">{t('Text')}</label>
            <textarea
              id="dash-panel-text"
              className="dash-panel-textarea"
              maxLength={10000}
              value={w.text ?? ''}
              onChange={(e) => emit({ ...w, text: e.target.value })}
            />
          </div>
        ) : (
          <>
            <Section label={t('Data from')}>
              <Picker
                value={source ?? ''}
                items={sourceItems}
                onChange={changeSource}
                placeholder={t('Choose a collection')}
                ariaLabel={t('Data from')}
                searchPlaceholder={t('Search collections…')}
              />
            </Section>

            {showAggregate && (
              <Section label={t('Show')}>
                <Picker
                  value={q.aggregate}
                  items={aggregateItems}
                  onChange={(v) => patchQuery({ aggregate: v as AggregateOp })}
                  placeholder={t('Count rows')}
                  ariaLabel={t('Show')}
                />
                {q.aggregate !== 'count' && (
                  <Picker
                    value={q.property ?? ''}
                    items={toItems(numberProps)}
                    onChange={(v) => patchQuery({ property: v || undefined })}
                    placeholder={t('Choose a number property')}
                    ariaLabel={t('Number property')}
                  />
                )}
              </Section>
            )}

            {isChart(w.type) && (
              <Section label={t('Group by')}>
                <Picker
                  value={q.groupBy ?? ''}
                  items={toItems(groupProps)}
                  onChange={(v) => {
                    const next = schema.find((p) => p.id === v);
                    patchQuery({ groupBy: v || undefined, bucket: next?.type === 'date' ? q.bucket : undefined });
                  }}
                  placeholder={t('Choose a property')}
                  ariaLabel={t('Group by')}
                />
                {groupProp?.type === 'date' && (
                  <Segmented
                    value={q.bucket ?? ''}
                    options={BUCKETS.map((b) => ({ value: b.value, label: b.label() }))}
                    onChange={(v) => patchQuery({ bucket: v as DateBucket })}
                    ariaLabel={t('Group dates by')}
                  />
                )}
              </Section>
            )}

            {w.type === 'table' && (
              <Section label={t('Columns')}>
                <MultiPicker
                  values={columns}
                  items={toItems(schema)}
                  onChange={(vals) => patchQuery({ columns: vals })}
                  addLabel={t('Add column')}
                  ariaLabel={t('Columns')}
                  max={MAX_COLUMNS}
                />
              </Section>
            )}

            <Section label={t('Filter')}>
              <FilterSortControls
                modes={['filter']}
                schema={schema}
                view={{ id: 'widget', name: '', type: 'table', filters }}
                onChange={(p) => {
                  if (p.filters) patchQuery({ filters: p.filters });
                }}
              />
              {noConditions && (
                <p className="dash-panel-hint">
                  {w.type === 'table' ? t('All rows are listed.') : t('All rows are counted.')}
                </p>
              )}
            </Section>

            <details className="dash-panel-more">
              <summary>{t('More options')}</summary>

              {isChart(w.type) && (
                <>
                  <Section label={t('Sort')}>
                    <Picker
                      value={q.sort ?? ''}
                      items={sortItems}
                      clearLabel={t('Default')}
                      placeholder={t('Default')}
                      onChange={(v) => patchQuery({ sort: v || undefined })}
                      ariaLabel={t('Sort')}
                    />
                  </Section>
                  <label className="dash-panel-check">
                    <input
                      type="checkbox"
                      checked={q.hideEmpty === true}
                      onChange={(e) => patchQuery({ hideEmpty: e.target.checked })}
                    />
                    {t('Hide empty values')}
                  </label>
                </>
              )}

              {w.type === 'table' && (
                <>
                  <Section label={t('Sort')}>
                    <Picker
                      value={tableSortProp ?? ''}
                      items={tableSortItems}
                      clearLabel={t('Default order')}
                      placeholder={t('Default order')}
                      onChange={(v) => patchQuery({ sort: v ? `${v}:${sortDir(q.sort)}` : undefined })}
                      ariaLabel={t('Sort')}
                    />
                  </Section>
                  {tableSortProp !== undefined && (
                    <Section label={t('Direction')}>
                      <Segmented
                        value={sortDir(q.sort)}
                        options={[
                          { value: 'asc', label: t('Ascending') },
                          { value: 'desc', label: t('Descending') },
                        ]}
                        onChange={(v) => patchQuery({ sort: `${tableSortProp}:${v}` })}
                        ariaLabel={t('Direction')}
                      />
                    </Section>
                  )}
                </>
              )}

              <Section label={t('Limit')}>
                <LimitInput
                  key={w.id}
                  limit={q.limit}
                  fallback={w.type === 'table' ? DEFAULT_TABLE_LIMIT : DEFAULT_GROUP_LIMIT}
                  onCommit={(n) => patchQuery({ limit: n })}
                />
              </Section>

              <div className="dash-panel-section">
                <span className="dash-panel-label">{t('Any of these groups')}</span>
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
            </details>
          </>
        )}
      </div>

      {problem !== null && <p className="dash-panel-problem">{PROBLEMS[problem]?.() ?? problem}</p>}
      <div className="dash-panel-foot">
        <button type="button" className="btn" onClick={onCancel}>{t('Cancel')}</button>
        <button type="button" className="btn primary" disabled={problem !== null} onClick={() => onDone()}>
          {t('Done')}
        </button>
      </div>
    </aside>
  );
}
