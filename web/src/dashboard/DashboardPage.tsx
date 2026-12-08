import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  CSSProperties,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
} from 'react';
import { Check, Copy, MoreHorizontal, Pencil, Plus, Trash2 } from 'lucide-react';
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
import { ROW_GAP, ROW_UNIT, moveItem, packRows, rowHeightPx } from './layout';
import { loadSchema } from './schemaCache';
import { WIDGETS, clampSize, newWidget, newWidgetId, widgetProblem, widgetSources } from './widgetRegistry';
import WidgetPanel from './WidgetPanel';

const SAVE_DEBOUNCE_MS = 600;
const SCHEMA_DEBOUNCE_MS = 500;
const DRAG_START_PX = 4;
// Stands for the add tile in the packing, and as the drop target "the end".
const ADD_ID = '__add';
const NARROW_QUERY = '(max-width: 719px)';

// The widget the panel edits. snapshot is what it was when the panel opened;
// null means the widget is new and not saved yet.
interface Panel {
  id: string;
  snapshot: DashboardWidget | null;
}

// Where a dragged widget would land: before or after the widget with this id
// (ADD_ID: at the end).
interface Over {
  id: string;
  side: 'before' | 'after';
}

interface DragView {
  id: string;
  over: Over | null;
}

interface Suggestion {
  id: string;
  name: string;
  group: PropDef | null;
}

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

// The list as it is saved: the panel's widget is its snapshot, or left out
// when it is new.
function persistable(list: DashboardWidget[], p: Panel | null): DashboardWidget[] {
  if (!p) return list;
  const snap = p.snapshot;
  return list.flatMap((w) => (w.id !== p.id ? [w] : snap ? [snap] : []));
}

function startWidget(type: WidgetType): DashboardWidget {
  const w = newWidget(type);
  if (type === 'bar' || type === 'line' || type === 'pie') {
    return { ...w, query: { aggregate: 'count', hideEmpty: true } };
  }
  return w;
}

function sameList(a: DashboardWidget[], b: DashboardWidget[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

function sameOver(a: Over | null, b: Over | null): boolean {
  return a === b || (a !== null && b !== null && a.id === b.id && a.side === b.side);
}

// Index in the list that moveItem should insert before.
function insertIndex(list: DashboardWidget[], over: Over): number {
  if (over.id === ADD_ID) return list.length;
  const j = list.findIndex((x) => x.id === over.id);
  if (j < 0) return -1;
  return over.side === 'before' ? j : j + 1;
}

function findDrop(x: number, y: number, dragId: string): Over | null {
  const el = document.elementFromPoint(x, y);
  if (!el) return null;
  if (el.closest('.dash-add-tile')) return { id: ADD_ID, side: 'before' };
  const host = el.closest<HTMLElement>('[data-widget-id]');
  const hid = host?.dataset.widgetId;
  if (!host || !hid || hid === dragId) return null;
  const r = host.getBoundingClientRect();
  return { id: hid, side: x < r.left + r.width / 2 ? 'before' : 'after' };
}

interface PointerHandlers {
  move: (e: PointerEvent) => void;
  up: () => void;
  cancel: () => void;
}

// Follows the pointer on the window until it is released (up), Esc or a
// pointercancel (cancel). Returns a function that stops following.
function trackPointer(h: PointerHandlers): () => void {
  const stop = () => {
    window.removeEventListener('pointermove', h.move);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onCancel);
    window.removeEventListener('keydown', onKey);
  };
  const onUp = () => {
    stop();
    h.up();
  };
  const onCancel = () => {
    stop();
    h.cancel();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      stop();
      h.cancel();
    }
  };
  window.addEventListener('pointermove', h.move);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onCancel);
  window.addEventListener('keydown', onKey);
  return stop;
}

function WidgetMenu(props: { onEdit: () => void; onDuplicate: () => void; onDelete: () => void }) {
  const { onEdit, onDuplicate, onDelete } = props;
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useMenuDismiss(open, ref, () => setOpen(false));
  return (
    <span className="dash-anchor" ref={ref}>
      <button
        className="dash-widget-menu"
        title={t('Widget options')}
        aria-label={t('Widget options')}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <MoreHorizontal size={14} />
      </button>
      {open && (
        <AnchoredMenu className="menu dash-menu">
          <button
            onClick={() => {
              setOpen(false);
              onEdit();
            }}
          >
            <Pencil size={14} /> {t('Edit')}
          </button>
          <button
            onClick={() => {
              setOpen(false);
              onDuplicate();
            }}
          >
            <Copy size={14} /> {t('Duplicate')}
          </button>
          <button
            className="danger"
            onClick={() => {
              setOpen(false);
              onDelete();
            }}
          >
            <Trash2 size={14} /> {t('Delete')}
          </button>
        </AnchoredMenu>
      )}
    </span>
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
  const [panel, setPanelState] = useState<Panel | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // The widget being configured is brought into view: a new one is created at
  // the end of the grid, often below the fold, behind nothing but the panel.
  useEffect(() => {
    if (!selectedId) return;
    const id = window.requestAnimationFrame(() => {
      document
        .querySelector<HTMLElement>(`[data-widget-id="${CSS.escape(selectedId)}"]`)
        ?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
    return () => window.cancelAnimationFrame(id);
  }, [selectedId]);
  const [drag, setDrag] = useState<DragView | null>(null);
  const [sizingId, setSizingId] = useState<string | null>(null);
  const [schemas, setSchemas] = useState<Map<string, PropDef[]>>(() => new Map());
  // userId → display name, for person properties. loadMembers caches the list.
  const [people, setPeople] = useState<Map<string, string>>(() => new Map());
  const [loadError, setLoadError] = useState(false);
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);

  const { results } = useDashboardData(pageId, widgets);

  // Refs for the listeners and the save queue, which must see the current
  // state rather than the state their effect was created with.
  const rootRef = useRef<HTMLDivElement>(null);
  const widgetsRef = useRef<DashboardWidget[]>([]);
  const editingRef = useRef(false);
  const panelRef = useRef<Panel | null>(null);
  // Set once a drag or resize has moved something, so the click that ends it
  // does not also open the panel.
  const movedRef = useRef(false);
  const focusIdRef = useRef<string | null>(null);
  const stopTrackRef = useRef<(() => void) | null>(null);
  const dirtyRef = useRef(false);
  const timerRef = useRef<number | undefined>(undefined);
  const inflightRef = useRef(0);
  const chainRef = useRef<Promise<void>>(Promise.resolve());
  const pageRef = useRef(pageId);
  pageRef.current = pageId;
  const requestedSchemas = useRef(new Set<string>());

  const collectionCandidates = useMemo(
    () =>
      [...pagesById.values()]
        .filter(
          (p) => p.type === 'collection' && !p.trashed && !p.isTemplate && p.workspaceId === page.workspaceId,
        )
        .slice(0, 2),
    [pagesById, page.workspaceId],
  );

  // Replaces the list the grid shows. Local only: nothing is sent.
  const setLocal = (next: DashboardWidget[]) => {
    widgetsRef.current = next;
    setWidgets(next);
  };

  const setPanel = (p: Panel | null) => {
    panelRef.current = p;
    setPanelState(p);
  };

  // Sends the latest widgets (the panel's widget as its snapshot). Saves are
  // chained so an older request can never land after a newer one.
  const runSave = useCallback((): Promise<void> => {
    window.clearTimeout(timerRef.current);
    timerRef.current = undefined;
    if (!dirtyRef.current) return chainRef.current;
    dirtyRef.current = false;
    inflightRef.current++;
    const body = persistable(widgetsRef.current, panelRef.current);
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

  // A user edit on the canvas: show it at once and save it shortly.
  const commit = (next: DashboardWidget[]) => {
    setLocal(next);
    scheduleSave();
  };

  // commit, unless nothing moved; focuses the widget once the grid has re-rendered.
  const applyList = (next: DashboardWidget[], focusId: string) => {
    if (sameList(widgetsRef.current, next)) return;
    focusIdRef.current = focusId;
    commit(next);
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
    setEditing(false);
    setPanel(null);
    setSelectedId(null);
    setDrag(null);
    setSizingId(null);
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

  // Stops a drag or resize that is still following the pointer.
  useEffect(
    () => () => {
      stopTrackRef.current?.();
    },
    [],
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

  // Group-by suggestions for the empty state: the first two collections.
  const emptyShown = config !== null && widgets.length === 0 && !loadError;
  useEffect(() => {
    if (!emptyShown || !canEdit) return;
    let alive = true;
    void Promise.all(
      collectionCandidates.map((c) =>
        loadSchema(c.id).then(
          (schema): Suggestion => ({
            id: c.id,
            name: c.title || t('Untitled'),
            group: schema.find((p) => p.type === 'select') ?? null,
          }),
          () => null,
        ),
      ),
    ).then((list) => {
      if (alive) setSuggestions(list.filter((s): s is Suggestion => s !== null));
    });
    return () => {
      alive = false;
    };
  }, [emptyShown, canEdit, collectionCandidates]);

  // Focus a widget after a keyboard or pointer move re-rendered the grid.
  useEffect(() => {
    const id = focusIdRef.current;
    if (id === null) return;
    focusIdRef.current = null;
    rootRef.current?.querySelector<HTMLElement>(`[data-widget-id="${id}"]`)?.focus();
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

  // ---- Panel -------------------------------------------------------------

  const changeLive = (w: DashboardWidget) => {
    setLocal(widgetsRef.current.map((x) => (x.id === w.id ? w : x)));
  };

  // Done: the live list is saved now, and the panel closes.
  const finishPanel = () => {
    if (!panelRef.current) return;
    setPanel(null);
    setSelectedId(null);
    dirtyRef.current = true;
    void runSave();
  };

  // Cancel: the widget goes back to its snapshot (a new one is removed).
  // Nothing is sent: the server still has the snapshot.
  const cancelPanel = () => {
    const p = panelRef.current;
    if (!p) return;
    const restored = persistable(widgetsRef.current, p);
    setPanel(null);
    setSelectedId(null);
    setLocal(restored);
  };

  // Closes the panel as Done when its draft is complete, else as Cancel.
  const closePanel = () => {
    const p = panelRef.current;
    if (!p) return;
    const live = widgetsRef.current.find((x) => x.id === p.id);
    if (live && widgetProblem(live) === null) finishPanel();
    else cancelPanel();
  };

  const openPanel = (id: string) => {
    if (panelRef.current?.id === id) return;
    closePanel();
    const w = widgetsRef.current.find((x) => x.id === id);
    if (!w) return;
    setPanel({ id, snapshot: w });
    setSelectedId(id);
  };

  // ---- Edit mode ---------------------------------------------------------

  const enterEdit = () => {
    editingRef.current = true;
    setEditing(true);
  };

  const stopTrack = () => {
    stopTrackRef.current?.();
    stopTrackRef.current = null;
  };

  const track = (h: PointerHandlers) => {
    stopTrack();
    stopTrackRef.current = trackPointer(h);
  };

  const leaveEdit = () => {
    stopTrack();
    setDrag(null);
    setSizingId(null);
    closePanel();
    editingRef.current = false;
    setEditing(false);
    // Leaving edit mode reloads the config once the last save has landed, so
    // the view shows what the server kept.
    void runSave().then(() => reloadConfig());
  };

  const removeWidget = async (id: string) => {
    if (!(await confirm(t('Delete this widget?'), { danger: true, confirmText: t('Delete') }))) return;
    if (panelRef.current?.id === id) {
      setPanel(null);
      setSelectedId(null);
    }
    commit(widgetsRef.current.filter((x) => x.id !== id));
  };

  const duplicateWidget = (id: string) => {
    const cur = widgetsRef.current;
    const i = cur.findIndex((x) => x.id === id);
    if (i < 0) return;
    const src = cur[i];
    const copy: DashboardWidget = {
      ...src,
      id: newWidgetId(),
      title: src.title ? `${src.title} ${t('(copy)')}` : src.title,
    };
    commit([...cur.slice(0, i + 1), copy, ...cur.slice(i + 1)]);
  };

  // A new widget opens in the panel; it is saved when the panel is Done.
  const addWidget = (type: WidgetType) => {
    closePanel();
    enterEdit();
    const w = startWidget(type);
    setLocal([...widgetsRef.current, w]);
    setPanel({ id: w.id, snapshot: null });
    setSelectedId(w.id);
  };

  // One click from the empty state: appended and saved at once.
  const addFromSuggestion = (w: DashboardWidget) => {
    enterEdit();
    commit([...widgetsRef.current, w]);
  };

  // ---- Pointer: drag to move, corner to resize ---------------------------

  const isNarrow = () => window.matchMedia(NARROW_QUERY).matches;

  const startDrag = (e: ReactPointerEvent<HTMLDivElement>, id: string) => {
    const x0 = e.clientX;
    const y0 = e.clientY;
    const st: { started: boolean; over: Over | null } = { started: false, over: null };
    track({
      move: (ev) => {
        if (!st.started) {
          if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < DRAG_START_PX) return;
          st.started = true;
          movedRef.current = true;
          setDrag({ id, over: null });
        }
        const over = findDrop(ev.clientX, ev.clientY, id);
        if (sameOver(over, st.over)) return;
        st.over = over;
        setDrag({ id, over });
      },
      up: () => {
        setDrag(null);
        if (!st.started || st.over === null) return;
        const list = widgetsRef.current;
        const from = list.findIndex((x) => x.id === id);
        const to = insertIndex(list, st.over);
        if (from < 0 || to < 0) return;
        applyList(moveItem(list, from, to), id);
      },
      cancel: () => setDrag(null),
    });
  };

  const startResize = (e: ReactPointerEvent<HTMLDivElement>, id: string) => {
    const start = widgetsRef.current.find((x) => x.id === id);
    const row = e.currentTarget.closest('.dash-row');
    const rowW = row ? row.getBoundingClientRect().width : 0;
    if (!start || rowW <= 0) return;
    const colPx = rowW / 12;
    const x0 = e.clientX;
    const y0 = e.clientY;
    const w0 = start.w;
    const h0 = start.h;
    track({
      move: (ev) => {
        const nw = clampSize(Math.round(w0 + (ev.clientX - x0) / colPx));
        const nh = clampSize(Math.round(h0 + (ev.clientY - y0) / (ROW_UNIT + ROW_GAP)));
        const cur = widgetsRef.current.find((x) => x.id === id);
        if (!cur || (cur.w === nw && cur.h === nh)) return;
        movedRef.current = true;
        setLocal(widgetsRef.current.map((x) => (x.id === id ? { ...x, w: nw, h: nh } : x)));
      },
      up: () => {
        setSizingId(null);
        const cur = widgetsRef.current.find((x) => x.id === id);
        if (cur && (cur.w !== w0 || cur.h !== h0)) commit(widgetsRef.current);
      },
      cancel: () => {
        setSizingId(null);
        setLocal(widgetsRef.current.map((x) => (x.id === id ? { ...x, w: w0, h: h0 } : x)));
      },
    });
    setSizingId(id);
  };

  const onWidgetPointerDown = (e: ReactPointerEvent<HTMLDivElement>, w: DashboardWidget) => {
    if (!editing || e.button !== 0 || isNarrow()) return;
    movedRef.current = false;
    const target = e.target as Element;
    if (target.closest('.dash-resize')) {
      e.preventDefault();
      startResize(e, w.id);
      return;
    }
    if (target.closest('button')) return;
    if (target.closest('.dash-widget-head')) startDrag(e, w.id);
  };

  // Click without movement on a widget in edit mode opens its panel.
  const onWidgetClick = (e: ReactMouseEvent<HTMLDivElement>, id: string) => {
    if (!editing || movedRef.current) return;
    if ((e.target as Element).closest('button, .dash-resize')) return;
    openPanel(id);
  };

  // ---- Keyboard ----------------------------------------------------------

  const onWidgetKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>, w: DashboardWidget) => {
    if (!editing || e.target !== e.currentTarget) return;
    const list = widgetsRef.current;
    const i = list.findIndex((x) => x.id === w.id);
    if (i < 0) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      openPanel(w.id);
      return;
    }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      void removeWidget(w.id);
      return;
    }
    if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault();
      // Before the element two places right, or the one to the left.
      applyList(moveItem(list, i, e.key === 'ArrowLeft' ? i - 1 : i + 2), w.id);
      return;
    }
    const dw = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
    const dh = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0;
    if (e.shiftKey && (dw !== 0 || dh !== 0)) {
      e.preventDefault();
      applyList(
        list.map((x) => (x.id !== w.id ? x : { ...x, w: clampSize(x.w + dw), h: clampSize(x.h + dh) })),
        w.id,
      );
    }
  };

  // ---- Rendering ---------------------------------------------------------

  const renderBody = (w: DashboardWidget, r: WidgetResult | undefined): ReactNode => {
    if (editing && widgetProblem(w) !== null) {
      return (
        <div className="dash-setup">
          <span>{t('Finish setting up this widget')}</span>
          <button className="btn-sm" onClick={() => openPanel(w.id)}>
            {t('Set up')}
          </button>
        </div>
      );
    }
    if (r?.kind === 'error') return <div className="dash-error">{errorText(r)}</div>;
    switch (w.type) {
      case 'metric':
        return (
          <MetricWidget result={r} widget={w} schema={schemas.get(w.source ?? '')} people={people} />
        );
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
            // In edit mode a click means "select", not "leave the dashboard".
            interactive={!editing}
            onOpenRow={onNavigate}
          />
        );
      case 'text':
        return <TextWidget widget={w} />;
      default:
        return null;
    }
  };

  // A widget in a stack (a cell of several) takes its share of the column by
  // height instead of a grid span.
  const renderWidget = (w: DashboardWidget, span: number | null) => {
    const spec = WIDGETS[w.type];
    const label = w.title || spec.label();
    const dropSide = drag?.over && drag.over.id === w.id ? drag.over.side : null;
    const cls = [
      'dash-widget',
      'dash-widget--' + w.type,
      editing && 'editing',
      selectedId === w.id && 'selected',
      drag?.id === w.id && 'dragging',
      dropSide === 'before' && 'drop-before',
      dropSide === 'after' && 'drop-after',
    ]
      .filter(Boolean)
      .join(' ');
    const place = span === null ? { flex: `${w.h} 1 0` } : { gridColumn: 'span ' + span };
    return (
      <div
        key={w.id}
        data-widget-id={w.id}
        className={cls}
        role="group"
        aria-label={label}
        tabIndex={editing ? 0 : undefined}
        style={{ ...place, ['--dash-h' as string]: rowHeightPx(w.h) + 'px' } as CSSProperties}
        onPointerDown={(e) => onWidgetPointerDown(e, w)}
        onClick={(e) => onWidgetClick(e, w.id)}
        onKeyDown={(e) => onWidgetKeyDown(e, w)}
      >
        <div className="dash-widget-head">
          <span className="dash-widget-title">{label}</span>
          {editing && (
            <WidgetMenu
              onEdit={() => openPanel(w.id)}
              onDuplicate={() => duplicateWidget(w.id)}
              onDelete={() => void removeWidget(w.id)}
            />
          )}
        </div>
        <div className="dash-widget-body">{renderBody(w, results[w.id])}</div>
        {editing && <div className="dash-resize" aria-hidden="true" />}
        {sizingId === w.id && <div className="dash-size-badge">{t('{w} × {h}', { w: w.w, h: w.h })}</div>}
      </div>
    );
  };

  // The add tile appends a metric widget and opens it in the panel, where its
  // type can be changed.
  const renderAddTile = (span: number) => (
    <span key={ADD_ID} className="dash-anchor" style={{ gridColumn: 'span ' + span }}>
      <button
        className={'dash-add-tile' + (drag?.over?.id === ADD_ID ? ' drop-before' : '')}
        onClick={() => addWidget('metric')}
      >
        <Plus size={14} /> {t('Add widget')}
      </button>
    </span>
  );

  const renderGrid = () => {
    let rows = packRows(widgets);
    if (editing) {
      // The add tile joins the last row when it fits; alone, it is a row of 1.
      const lastH = rows[rows.length - 1]?.h ?? 2;
      rows = packRows([...widgets, { id: ADD_ID, w: 3, h: lastH, solo: true }]);
      const last = rows[rows.length - 1];
      if (last && last.items.length === 1 && last.items[0].id === ADD_ID) {
        rows = [...rows.slice(0, -1), { cells: last.cells, items: last.items, h: 1 }];
      }
    }
    return (
      <div className="dash-grid">
        {rows.map((row) => (
          <div key={row.items.map((it) => it.id).join('|')} className="dash-row" style={{ height: rowHeightPx(row.h) }}>
            {row.cells.map((cell) => {
              const first = cell.items[0];
              if (cell.items.length === 1) {
                if (first.id === ADD_ID) return renderAddTile(cell.span);
                const w = widgets[first.index];
                return w ? renderWidget(w, cell.span) : null;
              }
              return (
                <div key={first.id} className="dash-stack" style={{ gridColumn: 'span ' + cell.span }}>
                  {cell.items.map((item) => {
                    const w = widgets[item.index];
                    return w ? renderWidget(w, null) : null;
                  })}
                </div>
              );
            })}
          </div>
        ))}
      </div>
    );
  };

  const renderEmpty = () => (
    <div className="dash-empty-state">
      <p>{t('Show numbers from your collections here.')}</p>
      {canEdit && (
        <>
          {collectionCandidates.length === 0 && (
            <p className="dash-empty-hint">
              {t('Create a collection first, then add widgets that count and chart its rows.')}
            </p>
          )}
          {suggestions.length > 0 && (
            <div className="dash-suggestions">
              {suggestions.map((s) => {
                const group = s.group;
                return (
                  <Fragment key={s.id}>
                    <button
                      className="btn-sm"
                      onClick={() => addFromSuggestion({ ...newWidget('metric'), source: s.id })}
                    >
                      {t('Count {name}', { name: s.name })}
                    </button>
                    {group && (
                      <button
                        className="btn-sm"
                        onClick={() =>
                          addFromSuggestion({
                            ...newWidget('bar'),
                            source: s.id,
                            query: { aggregate: 'count', groupBy: group.id, hideEmpty: true },
                          })
                        }
                      >
                        {t('{name} by {prop}', { name: s.name, prop: group.name })}
                      </button>
                    )}
                  </Fragment>
                );
              })}
            </div>
          )}
          <span className="dash-anchor">
            <button className="btn" onClick={() => addWidget('metric')}>
              <Plus size={14} /> {t('Add widget')}
            </button>
          </span>
        </>
      )}
    </div>
  );

  let body: ReactNode = null;
  if (loadError) {
    body = <div className="dash-error">{t('Could not load.')}</div>;
  } else if (config !== null && widgets.length === 0) {
    body = renderEmpty();
  } else if (config !== null) {
    body = renderGrid();
  }

  const panelWidget = panel ? widgets.find((x) => x.id === panel.id) : undefined;

  return (
    <div
      ref={rootRef}
      className={'dash' + (editing ? ' is-editing' : '') + (panel ? ' has-panel' : '')}
    >
      {canEdit && config !== null && (
        <div className="dash-toolbar">
          {editing ? (
            <>
              <span className="dash-editing-label">{t('Editing')}</span>
              <span className="dash-editing-hint">
                {t('Drag a widget by its title to move it, drag its corner to resize.')}
              </span>
              <button className="btn-sm primary" onClick={leaveEdit}>
                <Check size={14} /> {t('Done')}
              </button>
            </>
          ) : (
            <button className="btn-sm" onClick={enterEdit}>
              <Pencil size={14} /> {t('Edit')}
            </button>
          )}
        </div>
      )}
      {body}
      {panel && panelWidget && (
        <WidgetPanel
          key={panel.id}
          widget={panelWidget}
          isNew={panel.snapshot === null}
          workspaceId={page.workspaceId}
          pagesById={pagesById}
          onChange={changeLive}
          onDone={finishPanel}
          onCancel={cancelPanel}
        />
      )}
    </div>
  );
}
