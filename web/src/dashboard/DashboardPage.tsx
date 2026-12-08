import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ArrowLeft, ArrowRight, Check, ChevronDown, ChevronUp, Minus, Pencil, Plus, Settings2, Trash2 } from 'lucide-react';
import './dashboard.css';
import { api } from '../api';
import AnchoredMenu from '../components/AnchoredMenu';
import { loadMembers } from '../components/PropertyValue';
import { confirm } from '../dialog';
import { t } from '../i18n';
import { useMenuDismiss } from '../modal';
import { toast } from '../toast';
import type { DashboardConfig, DashboardWidget, Page, PageMeta, PropDef, WidgetResult, WidgetType } from '../types';
import ChartWidget from './widgets/ChartWidget';
import MetricWidget from './widgets/MetricWidget';
import TableWidget from './widgets/TableWidget';
import TextWidget from './widgets/TextWidget';
import { useDashboardData } from './useDashboardData';
import { dashboardIssueText } from './issues';
import { WIDGET_TYPES, WIDGETS, clampSize, newWidget, widgetProblem, widgetSources } from './widgetRegistry';
import WidgetEditor from './WidgetEditor';

const SAVE_DEBOUNCE_MS = 600;
const SCHEMA_DEBOUNCE_MS = 500;

function errorText(r: WidgetResult): string {
  switch (r.error) {
    case 'unavailable':
      return t('No access to this data, or it no longer exists.');
    case 'invalid':
      return dashboardIssueText(r.code, r.params, r.message ?? t('This widget is not set up correctly.'));
    case 'timeout':
      return t('Took too long. Try a narrower filter.');
    default:
      return t('Could not load.');
  }
}

function IconBtn({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button className="dash-icon-btn" title={label} aria-label={label} disabled={disabled} onClick={onClick}>
      {children}
    </button>
  );
}

export default function DashboardPage(props: {
  page: Page;
  canEdit: boolean;
  pagesById: Map<string, PageMeta>;
  onNavigate: (id: string | null) => void;
}) {
  const { page, canEdit, pagesById, onNavigate } = props;
  const pageId = page.id;

  const [config, setConfig] = useState<DashboardConfig | null>(null);
  const [widgets, setWidgets] = useState<DashboardWidget[]>([]);
  const [editing, setEditing] = useState(false);
  const [editingWidget, setEditingWidget] = useState<DashboardWidget | null>(null);
  const [schemas, setSchemas] = useState<Map<string, PropDef[]>>(() => new Map());
  // userId → display name, for person properties. loadMembers caches the list.
  const [people, setPeople] = useState<Map<string, string>>(() => new Map());
  const [loadError, setLoadError] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const addRef = useRef<HTMLSpanElement>(null);
  useMenuDismiss(addOpen, addRef, () => setAddOpen(false));

  const { results } = useDashboardData(pageId, widgets);

  // Refs for the listeners and the save queue, which must see the current
  // state rather than the state their effect was created with.
  const widgetsRef = useRef<DashboardWidget[]>([]);
  const editingRef = useRef(false);
  // Id of a widget that was added but not saved yet. It stays out of saves.
  const draftRef = useRef<string | null>(null);
  const dirtyRef = useRef(false);
  const timerRef = useRef<number | undefined>(undefined);
  const inflightRef = useRef(0);
  const chainRef = useRef<Promise<void>>(Promise.resolve());
  const pageRef = useRef(pageId);
  pageRef.current = pageId;
  const requestedSchemas = useRef(new Set<string>());

  // Replaces the list the grid shows. Local only: nothing is sent.
  const setLocal = (next: DashboardWidget[]) => {
    widgetsRef.current = next;
    setWidgets(next);
  };

  // Sends the latest widgets. Saves are chained so an older request can never
  // land after a newer one.
  const runSave = useCallback((): Promise<void> => {
    window.clearTimeout(timerRef.current);
    timerRef.current = undefined;
    if (!dirtyRef.current) return chainRef.current;
    dirtyRef.current = false;
    inflightRef.current++;
    const body = widgetsRef.current.filter((w) => w.id !== draftRef.current);
    const done = chainRef.current
      .then(() =>
        api.putDashboard(pageId, { widgets: body }).then(
          () => undefined,
          (e: unknown) => {
            toast((e as Error).message || t('Saving failed'));
          },
        ),
      )
      .finally(() => {
        inflightRef.current--;
      });
    chainRef.current = done;
    return done;
  }, [pageId]);

  const scheduleSave = useCallback(() => {
    dirtyRef.current = true;
    window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => void runSave(), SAVE_DEBOUNCE_MS);
  }, [runSave]);

  // A user edit: show it at once and save it shortly.
  const commit = (next: DashboardWidget[]) => {
    setLocal(next);
    scheduleSave();
  };

  const reloadConfig = useCallback(() => {
    api
      .getDashboard(pageId)
      .then((cfg) => {
        // Not while editing or while a save is pending: the reply would
        // overwrite what the user just did.
        if (pageRef.current !== pageId || editingRef.current) return;
        if (dirtyRef.current || inflightRef.current > 0) return;
        setConfig(cfg);
        widgetsRef.current = cfg.widgets;
        setWidgets(cfg.widgets);
      })
      .catch(() => {
        // Keep what is on screen.
      });
  }, [pageId]);

  // Initial load of the page's configuration.
  useEffect(() => {
    let alive = true;
    editingRef.current = false;
    draftRef.current = null;
    setEditing(false);
    setEditingWidget(null);
    setConfig(null);
    setLoadError(false);
    widgetsRef.current = [];
    setWidgets([]);
    api.getDashboard(pageId).then(
      (cfg) => {
        if (!alive) return;
        setConfig(cfg);
        widgetsRef.current = cfg.widgets;
        setWidgets(cfg.widgets);
      },
      () => {
        if (alive) setLoadError(true);
      },
    );
    return () => {
      alive = false;
    };
  }, [pageId]);

  // Leaving the page with a save pending sends it now rather than dropping it.
  useEffect(
    () => () => {
      if (dirtyRef.current) void runSave();
    },
    [runSave],
  );

  // Member names, once per mount.
  useEffect(() => {
    let alive = true;
    void loadMembers().then((list) => {
      if (!alive) return;
      const byId = new Map<string, string>();
      for (const m of list) byId.set(m.userId, m.name);
      setPeople(byId);
    });
    return () => {
      alive = false;
    };
  }, []);

  // Schemas for labels (chart group property, table columns), once per source.
  useEffect(() => {
    for (const src of widgetSources(widgets)) {
      if (requestedSchemas.current.has(src)) continue;
      requestedSchemas.current.add(src);
      api.getCollection(src).then(
        (c) => setSchemas((prev) => new Map(prev).set(src, c.schema ?? [])),
        () => {
          // Ignored; a later change to the widgets asks again.
          requestedSchemas.current.delete(src);
        },
      );
    }
  }, [widgets]);

  // Live updates: this dashboard's own row, and the collections it reads.
  useEffect(() => {
    const timers = new Map<string, number>();
    const reloadSchema = (src: string) => {
      api.getCollection(src).then(
        (c) => setSchemas((prev) => new Map(prev).set(src, c.schema ?? [])),
        () => {
          // Keep the old schema.
        },
      );
    };
    const onRows = (e: Event) => {
      const id = (e as CustomEvent<string>).detail;
      if (id === pageId) {
        if (!editingRef.current && !dirtyRef.current && inflightRef.current === 0) reloadConfig();
        return;
      }
      if (!widgetSources(widgetsRef.current).includes(id)) return;
      window.clearTimeout(timers.get(id));
      timers.set(
        id,
        window.setTimeout(() => {
          timers.delete(id);
          reloadSchema(id);
        }, SCHEMA_DEBOUNCE_MS),
      );
    };
    window.addEventListener('dworkspace:rows', onRows);
    return () => {
      window.removeEventListener('dworkspace:rows', onRows);
      for (const timer of timers.values()) window.clearTimeout(timer);
    };
  }, [pageId, reloadConfig]);

  // Entering or leaving edit mode. Leaving reloads the config once the last
  // save has landed, so the view shows what the server kept.
  const setEditMode = (on: boolean) => {
    editingRef.current = on;
    setEditing(on);
    if (!on) {
      setAddOpen(false);
      void runSave().then(() => reloadConfig());
    }
  };

  const move = (i: number, dir: -1 | 1) => {
    const cur = widgetsRef.current;
    const j = i + dir;
    if (j < 0 || j >= cur.length) return;
    const next = [...cur];
    [next[i], next[j]] = [next[j], next[i]];
    commit(next);
  };

  const resize = (id: string, dim: 'w' | 'h', delta: number) =>
    commit(
      widgetsRef.current.map((x) => {
        if (x.id !== id) return x;
        return dim === 'w' ? { ...x, w: clampSize(x.w + delta) } : { ...x, h: clampSize(x.h + delta) };
      }),
    );

  const remove = async (id: string) => {
    if (!(await confirm(t('Delete this widget?'), { danger: true, confirmText: t('Delete') }))) return;
    commit(widgetsRef.current.filter((x) => x.id !== id));
  };

  const addWidget = (type: WidgetType) => {
    const w = newWidget(type);
    draftRef.current = w.id;
    setLocal([...widgetsRef.current, w]);
    setAddOpen(false);
    setEditingWidget(w);
  };

  const closeEditor = () => {
    const w = editingWidget;
    setEditingWidget(null);
    if (w && draftRef.current === w.id) {
      draftRef.current = null;
      setLocal(widgetsRef.current.filter((x) => x.id !== w.id));
    }
  };

  const saveWidget = (w: DashboardWidget) => {
    const cur = widgetsRef.current;
    const next = cur.some((x) => x.id === w.id) ? cur.map((x) => (x.id === w.id ? w : x)) : [...cur, w];
    if (draftRef.current === w.id) draftRef.current = null;
    setEditingWidget(null);
    commit(next);
  };

  const renderBody = (w: DashboardWidget, r: WidgetResult | undefined): ReactNode => {
    if (editing && widgetProblem(w) !== null) {
      return <div className="dash-empty">{t('Configure this widget')}</div>;
    }
    if (r?.kind === 'error') return <div className="dash-error">{errorText(r)}</div>;
    switch (w.type) {
      case 'metric':
        return <MetricWidget result={r} widget={w} />;
      case 'bar':
      case 'line':
      case 'pie':
        return (
          <ChartWidget
            result={r}
            widget={w}
            prop={schemas.get(w.source ?? '')?.find((p) => p.id === w.query?.groupBy)}
            people={people}
          />
        );
      case 'table':
        return (
          <TableWidget
            result={r}
            widget={w}
            schema={schemas.get(w.source ?? '')}
            people={people}
            onOpenRow={(id) => onNavigate(id)}
          />
        );
      case 'text':
        return <TextWidget widget={w} />;
      default:
        return null;
    }
  };

  const renderWidget = (w: DashboardWidget, i: number) => {
    const spec = WIDGETS[w.type];
    return (
      <div
        key={w.id}
        className={'dash-widget' + (editing ? ' editing' : '')}
        style={{ gridColumn: 'span ' + w.w, gridRow: 'span ' + w.h }}
      >
        <div className="dash-widget-head">
          <span>{w.title || spec.label()}</span>
          {editing && (
            <div className="dash-widget-actions">
              <IconBtn label={t('Move earlier')} disabled={i === 0} onClick={() => move(i, -1)}>
                <ArrowLeft size={14} />
              </IconBtn>
              <IconBtn label={t('Move later')} disabled={i === widgets.length - 1} onClick={() => move(i, 1)}>
                <ArrowRight size={14} />
              </IconBtn>
              <IconBtn label={t('Narrower')} disabled={w.w <= 1} onClick={() => resize(w.id, 'w', -1)}>
                <Minus size={14} />
              </IconBtn>
              <IconBtn label={t('Wider')} disabled={w.w >= 12} onClick={() => resize(w.id, 'w', 1)}>
                <Plus size={14} />
              </IconBtn>
              <IconBtn label={t('Shorter')} disabled={w.h <= 1} onClick={() => resize(w.id, 'h', -1)}>
                <ChevronUp size={14} />
              </IconBtn>
              <IconBtn label={t('Taller')} disabled={w.h >= 12} onClick={() => resize(w.id, 'h', 1)}>
                <ChevronDown size={14} />
              </IconBtn>
              <IconBtn label={t('Configure widget')} onClick={() => setEditingWidget(w)}>
                <Settings2 size={14} />
              </IconBtn>
              <IconBtn label={t('Delete widget')} onClick={() => void remove(w.id)}>
                <Trash2 size={14} />
              </IconBtn>
            </div>
          )}
        </div>
        <div className="dash-widget-body">{renderBody(w, results[w.id])}</div>
      </div>
    );
  };

  let body: ReactNode = null;
  if (loadError) {
    body = <div className="dash-error">{t('Could not load.')}</div>;
  } else if (config !== null && widgets.length === 0) {
    body = (
      <div className="dash-empty">
        <div>
          <div>{t('This dashboard has no widgets yet.')}</div>
          {canEdit && !editing && (
            <button
              className="btn"
              style={{ marginTop: 8 }}
              onClick={() => {
                setEditMode(true);
                setAddOpen(true);
              }}
            >
              <Plus size={14} /> {t('Add widget')}
            </button>
          )}
        </div>
      </div>
    );
  } else if (config !== null) {
    body = <div className="dash-grid">{widgets.map((w, i) => renderWidget(w, i))}</div>;
  }

  return (
    <div className="dash">
      {canEdit && config !== null && (
        <div className="dash-toolbar">
          <button className={'btn' + (editing ? ' primary' : '')} onClick={() => setEditMode(!editing)}>
            {editing ? <Check size={14} /> : <Pencil size={14} />} {editing ? t('Done') : t('Edit dashboard')}
          </button>
          {editing && (
            <span ref={addRef} style={{ position: 'relative', display: 'inline-block' }}>
              <button className="btn" aria-expanded={addOpen} onClick={() => setAddOpen((o) => !o)}>
                <Plus size={14} /> {t('Add widget')}
              </button>
              {addOpen && (
                <AnchoredMenu className="menu add-menu">
                  {WIDGET_TYPES.map((type) => {
                    const spec = WIDGETS[type];
                    const Icon = spec.icon;
                    return (
                      <button key={type} onClick={() => addWidget(type)}>
                        <Icon size={16} /> {spec.label()}
                      </button>
                    );
                  })}
                </AnchoredMenu>
              )}
            </span>
          )}
        </div>
      )}
      {body}
      {editingWidget && (
        <WidgetEditor
          key={editingWidget.id}
          widget={editingWidget}
          workspaceId={page.workspaceId}
          pagesById={pagesById}
          onSave={saveWidget}
          onClose={closeEditor}
        />
      )}
    </div>
  );
}
