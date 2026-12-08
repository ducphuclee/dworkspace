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
import {
  COLS,
  ROW_GAP,
  ROW_UNIT,
  cellAt,
  gridRows,
  moveBox,
  readingOrder,
  resizeBox,
  resolveLayout,
  rowHeightPx,
} from './layout';
import type { Box } from './layout';
import { loadSchema } from './schemaCache';
import { WIDGETS, newWidget, newWidgetId, widgetProblem, widgetSources } from './widgetRegistry';
import WidgetPanel from './WidgetPanel';

const SAVE_DEBOUNCE_MS = 600;
const SCHEMA_DEBOUNCE_MS = 500;
const DRAG_START_PX = 4;
const NARROW_QUERY = '(max-width: 719px)';

// The widget the panel edits. snapshot is what it was when the panel opened;
// null means the widget is new and not saved yet.
interface Panel {
  id: string;
  snapshot: DashboardWidget | null;
}

// A pointer gesture in progress. The layout it shows is a preview: nothing is
// saved until the pointer is released. move: the grabbed widget floats at its
// on-screen rect plus the pointer travel (dx, dy).
type Gesture =
  | {
      kind: 'move';
      id: string;
      boxes: Box[];
      left: number;
      top: number;
      width: number;
      height: number;
      dx: number;
      dy: number;
    }
  | { kind: 'resize'; id: string; boxes: Box[] };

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

// Writes each box's position and size onto the widget with its id. Widgets
// without a box are kept as they are.
function applyBoxes(list: DashboardWidget[], boxes: Box[]): DashboardWidget[] {
  const byId = new Map(boxes.map((b) => [b.id, b] as const));
  return list.map((w) => {
    const b = byId.get(w.id);
    return b ? { ...w, x: b.x, y: b.y, w: b.w, h: b.h } : w;
  });
}

// True when a widget's stored position or size differs from its box (a legacy
// widget with no position always differs, so its first edit saves one).
function geometryChanged(list: DashboardWidget[], boxes: Box[]): boolean {
  const byId = new Map(boxes.map((b) => [b.id, b] as const));
  return list.some((w) => {
    const b = byId.get(w.id);
    return !b || w.x !== b.x || w.y !== b.y || w.w !== b.w || w.h !== b.h;
  });
}

// The list with every widget placed by the layout and written back. Used when
// the list changes shape (delete, add, duplicate).
function settled(list: DashboardWidget[]): DashboardWidget[] {
  return applyBoxes(list, resolveLayout(list));
}

function placeOn(b: Box): CSSProperties {
  return { gridColumn: `${b.x + 1} / span ${b.w}`, gridRow: `${b.y + 1} / span ${b.h}` };
}

function floatingStyle(g: Extract<Gesture, { kind: 'move' }>): CSSProperties {
  return {
    position: 'fixed',
    left: g.left,
    top: g.top,
    width: g.width,
    height: g.height,
    transform: `translate(${g.dx}px, ${g.dy}px)`,
    zIndex: 50,
    pointerEvents: 'none',
  };
}

interface PointerHandlers {
  move: (e: PointerEvent) => void;
  up: () => void;
  cancel: () => void;
  // Runs whenever following stops, including on unmount.
  halt?: () => void;
}

interface Pt {
  x: number;
  y: number;
}

// Distance from a scroller edge that starts auto-scroll, and the most it
// scrolls per frame.
const EDGE_PX = 48;
const EDGE_MAX_STEP = 18;

// Pixels to scroll for a pointer at y inside [top, bottom]: negative toward the
// top edge, positive toward the bottom, 0 away from both.
function edgeStep(y: number, top: number, bottom: number): number {
  const up = top + EDGE_PX - y;
  if (up > 0) return -EDGE_MAX_STEP * Math.min(1, up / EDGE_PX);
  const down = y - (bottom - EDGE_PX);
  if (down > 0) return EDGE_MAX_STEP * Math.min(1, down / EDGE_PX);
  return 0;
}

// Auto-scroll for a drag or resize. While the pointer is in an edge zone of the
// grid's scroller (.page-body, else the window) the scroller moves, and after
// each step `refresh` runs so the preview is recomputed under the still pointer.
// kick() starts the loop on a pointer move; the loop ends by itself when the
// pointer leaves the zone or the scroller reaches its end.
function edgeScroll(grid: HTMLElement, pointer: () => Pt | null, refresh: () => void) {
  const scroller = grid.closest<HTMLElement>('.page-body');
  const bounds = () => (scroller ? scroller.getBoundingClientRect() : { top: 0, bottom: window.innerHeight });
  const offset = () => (scroller ? scroller.scrollTop : window.scrollY);
  const scrollBy = (d: number) => {
    if (scroller) scroller.scrollTop += d;
    else window.scrollBy(0, d);
  };
  const stepFor = (p: Pt) => {
    const b = bounds();
    return edgeStep(p.y, b.top, b.bottom);
  };
  let frame: number | null = null;
  const step = () => {
    frame = null;
    const p = pointer();
    if (p === null) return;
    const d = stepFor(p);
    if (d === 0) return;
    const before = offset();
    scrollBy(d);
    if (offset() === before) return;
    refresh();
    frame = window.requestAnimationFrame(step);
  };
  const stop = () => {
    if (frame !== null) window.cancelAnimationFrame(frame);
    frame = null;
  };
  return {
    kick() {
      if (frame !== null) return;
      const p = pointer();
      if (p !== null && stepFor(p) !== 0) frame = window.requestAnimationFrame(step);
    },
    stop,
  };
}

// Follows the pointer on the window until it is released (up), Esc or a
// pointercancel (cancel). Returns a function that stops following.
function trackPointer(h: PointerHandlers): () => void {
  const stop = () => {
    window.removeEventListener('pointermove', h.move);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onCancel);
    window.removeEventListener('keydown', onKey);
    h.halt?.();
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
  const [gesture, setGesture] = useState<Gesture | null>(null);
  // Announced to screen readers after a keyboard or pointer move or resize.
  const [liveText, setLiveText] = useState('');
  const [schemas, setSchemas] = useState<Map<string, PropDef[]>>(() => new Map());
  // userId → display name, for person properties. loadMembers caches the list.
  const [people, setPeople] = useState<Map<string, string>>(() => new Map());
  const [loadError, setLoadError] = useState(false);
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);

  const { results } = useDashboardData(pageId, widgets);
  // What the grid shows: the saved positions, with unplaced widgets placed and
  // overlaps settled.
  const boxes = useMemo(() => resolveLayout(widgets), [widgets]);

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

  // Saves a layout from the canvas (positions and sizes), unless nothing moved.
  // Focuses the widget once the grid has re-rendered. Returns whether it saved.
  const commitBoxes = (next: Box[], focusId: string): boolean => {
    const cur = widgetsRef.current;
    if (!geometryChanged(cur, next)) return false;
    focusIdRef.current = focusId;
    commit(applyBoxes(cur, next));
    return true;
  };

  const announce = (text: string) => setLiveText(text);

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
    setGesture(null);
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
    setGesture(null);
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
    // The rest is compacted: the gap the widget left closes.
    commit(settled(widgetsRef.current.filter((x) => x.id !== id)));
  };

  const duplicateWidget = (id: string) => {
    const cur = widgetsRef.current;
    const i = cur.findIndex((x) => x.id === id);
    if (i < 0) return;
    const src = cur[i];
    // No position, so the layout places the copy below what comes before it.
    const copy: DashboardWidget = {
      ...src,
      id: newWidgetId(),
      title: src.title ? `${src.title} ${t('(copy)')}` : src.title,
      x: undefined,
      y: undefined,
    };
    commit(settled([...cur.slice(0, i + 1), copy, ...cur.slice(i + 1)]));
  };

  // A new widget opens in the panel; it is saved when the panel is Done.
  const addWidget = (type: WidgetType) => {
    closePanel();
    enterEdit();
    const w = startWidget(type);
    setLocal(settled([...widgetsRef.current, w]));
    setPanel({ id: w.id, snapshot: null });
    setSelectedId(w.id);
  };

  // One click from the empty state: appended and saved at once.
  const addFromSuggestion = (w: DashboardWidget) => {
    enterEdit();
    commit(settled([...widgetsRef.current, w]));
  };

  // ---- Pointer: drag to move, corner to resize ---------------------------

  const isNarrow = () => window.matchMedia(NARROW_QUERY).matches;

  // Drag by the head. The grid's rect is re-read on every move (the page may
  // scroll mid-gesture); the grabbed widget keeps its grab offset under the
  // pointer, and the cell under its top-left corner is the target.
  const startDrag = (e: ReactPointerEvent<HTMLDivElement>, id: string) => {
    const card = e.currentTarget;
    const grid = card.closest<HTMLElement>('.dash-grid');
    const base = resolveLayout(widgetsRef.current);
    if (!grid || !base.some((b) => b.id === id)) return;
    const rect = card.getBoundingClientRect();
    (e.target as Element).closest('.dash-widget-head')?.setPointerCapture(e.pointerId);
    const x0 = e.clientX;
    const y0 = e.clientY;
    const grabX = x0 - rect.left;
    const grabY = y0 - rect.top;
    let started = false;
    let last: Box[] | null = null;
    let pt: Pt | null = null;
    // The preview for the last pointer position, against the grid as it is now.
    const preview = () => {
      if (!started || pt === null) return;
      const gridRect = grid.getBoundingClientRect();
      const cell = cellAt(pt.x - grabX - gridRect.left, pt.y - grabY - gridRect.top, gridRect.width);
      last = moveBox(base, id, cell.col, cell.row);
      setGesture({
        kind: 'move',
        id,
        boxes: last,
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
        dx: pt.x - x0,
        dy: pt.y - y0,
      });
    };
    const edge = edgeScroll(grid, () => pt, preview);
    track({
      move: (ev) => {
        if (!started) {
          if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < DRAG_START_PX) return;
          started = true;
          movedRef.current = true;
        }
        pt = { x: ev.clientX, y: ev.clientY };
        preview();
        edge.kick();
      },
      up: () => {
        setGesture(null);
        if (!started || last === null) return;
        const placed = last;
        if (!commitBoxes(placed, id)) return;
        const b = placed.find((x) => x.id === id);
        if (b) announce(t('Moved to column {x}, row {y}', { x: b.x + 1, y: b.y + 1 }));
      },
      cancel: () => setGesture(null),
      halt: edge.stop,
    });
  };

  // Resize from the corner. Width and height follow the pointer in cell steps;
  // the preview is resizeBox, and the badge shows the stored size. The grid is
  // re-read on every move; height is measured from the grid's top, so a page
  // scroll during the gesture changes the size as the corner moves.
  const startResize = (e: ReactPointerEvent<HTMLDivElement>, id: string) => {
    const grid = e.currentTarget.closest<HTMLElement>('.dash-grid');
    const base = resolveLayout(widgetsRef.current);
    const start = base.find((b) => b.id === id);
    const gridW = grid ? grid.getBoundingClientRect().width : 0;
    if (!grid || !start || gridW <= 0) return;
    const x0 = e.clientX;
    const y0 = e.clientY;
    const gridTop0 = grid.getBoundingClientRect().top;
    let last: Box[] | null = null;
    let pt: Pt | null = null;
    const preview = () => {
      if (pt === null) return;
      const gridRect = grid.getBoundingClientRect();
      if (gridRect.width <= 0) return;
      const colW = (gridRect.width - ROW_GAP * (COLS - 1)) / COLS;
      const nw = Math.round(start.w + (pt.x - x0) / (colW + ROW_GAP));
      const dy = pt.y - gridRect.top - (y0 - gridTop0);
      const nh = Math.round(start.h + dy / (ROW_UNIT + ROW_GAP));
      last = resizeBox(base, id, nw, nh);
      setGesture({ kind: 'resize', id, boxes: last });
    };
    const edge = edgeScroll(grid, () => pt, preview);
    track({
      move: (ev) => {
        pt = { x: ev.clientX, y: ev.clientY };
        preview();
        edge.kick();
      },
      up: () => {
        setGesture(null);
        if (last === null) return;
        const placed = last;
        if (!commitBoxes(placed, id)) return;
        const b = placed.find((x) => x.id === id);
        if (b) announce(t('Size {w} × {h}', { w: b.w, h: b.h }));
      },
      cancel: () => setGesture(null),
      halt: edge.stop,
    });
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

  // Alt+arrows move one cell; Alt+Shift+arrows resize one cell (Left/Right
  // width, Up/Down height).
  const onWidgetKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>, w: DashboardWidget) => {
    if (!editing || e.target !== e.currentTarget) return;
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
    const dx = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
    const dy = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0;
    if (!e.altKey || (dx === 0 && dy === 0)) return;
    e.preventDefault();
    const cur = resolveLayout(widgetsRef.current);
    const b = cur.find((x) => x.id === w.id);
    if (!b) return;
    if (e.shiftKey) {
      const next = resizeBox(cur, w.id, b.w + dx, b.h + dy);
      commitBoxes(next, w.id);
      const nb = next.find((x) => x.id === w.id);
      if (nb) announce(t('Size {w} × {h}', { w: nb.w, h: nb.h }));
      return;
    }
    const next = moveBox(cur, w.id, b.x + dx, Math.max(0, b.y + dy));
    commitBoxes(next, w.id);
    const nb = next.find((x) => x.id === w.id);
    if (nb) announce(t('Moved to column {x}, row {y}', { x: nb.x + 1, y: nb.y + 1 }));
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
          <MetricWidget
            result={r}
            widget={w}
            schema={schemas.get(w.source ?? '')}
            people={people}
            compact={w.h === 1}
          />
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

  // A widget is placed by its box. While it is being moved it floats under the
  // pointer; while it is being resized, its badge shows the stored size.
  const renderWidget = (w: DashboardWidget, box: Box, floating: CSSProperties | null) => {
    const spec = WIDGETS[w.type];
    const label = w.title || spec.label();
    const resizing = gesture?.kind === 'resize' && gesture.id === w.id;
    const cls = [
      'dash-widget',
      'dash-widget--' + w.type,
      w.type === 'metric' && w.h === 1 && 'dash-widget--compact',
      editing && 'editing',
      selectedId === w.id && 'selected',
      floating !== null && 'dragging',
    ]
      .filter(Boolean)
      .join(' ');
    const place = floating ?? placeOn(box);
    return (
      <div
        key={w.id}
        data-widget-id={w.id}
        className={cls}
        role="group"
        aria-label={label}
        tabIndex={editing ? 0 : undefined}
        style={{ ...place, ['--dash-h' as string]: rowHeightPx(box.h) + 'px' } as CSSProperties}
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
        {resizing && <div className="dash-size-badge">{t('{w} × {h}', { w: box.w, h: box.h })}</div>}
      </div>
    );
  };

  const renderGrid = () => {
    const shown = gesture ? gesture.boxes : boxes;
    const byId = new Map(widgets.map((w) => [w.id, w] as const));
    const ghost = gesture ? shown.find((b) => b.id === gesture.id) : undefined;
    return (
      <div className="dash-grid">
        {readingOrder(shown).map((b) => {
          const w = byId.get(b.id);
          if (!w) return null;
          const floating = gesture && gesture.kind === 'move' && gesture.id === b.id ? floatingStyle(gesture) : null;
          return renderWidget(w, b, floating);
        })}
        {ghost && <div className="dash-ghost" style={placeOn(ghost)} aria-hidden="true" />}
        {/* The add tile appends a metric widget and opens it in the panel, where
            its type can be changed. */}
        {editing && (
          <span className="dash-anchor" style={{ gridColumn: '1 / span 12', gridRow: `${gridRows(shown) + 1} / span 1` }}>
            <button className="dash-add-tile" onClick={() => addWidget('metric')}>
              <Plus size={14} /> {t('Add widget')}
            </button>
          </span>
        )}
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
      <div className="dash-live" aria-live="polite" role="status">
        {liveText}
      </div>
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
