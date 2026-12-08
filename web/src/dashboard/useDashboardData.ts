import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { today } from '../format';
import { onRefresh } from '../pwa';
import type { DashboardWidget, WidgetResult } from '../types';
import { WIDGETS, widgetProblem } from './widgetRegistry';

// Edits to a row's title or size do not change its numbers, so only the parts
// that decide the answer are part of the key.
function queryKey(w: DashboardWidget): string {
  return JSON.stringify([w.type, w.source, w.query]);
}

// Text widgets have no data, and a widget the editor has not finished
// configuring cannot be asked anything the server would accept.
function runnable(w: DashboardWidget): boolean {
  return WIDGETS[w.type]?.needsSource !== false && widgetProblem(w) === null;
}

const ROWS_DEBOUNCE_MS = 500;
// A widget being typed into changes its key on every keystroke; wait for a pause.
const KEY_DEBOUNCE_MS = 350;
const RECONCILE_MS = 60_000;

/** Fetches the results of a dashboard's widgets and keeps them current.
 *
 *  Each widget has its own request sequence number. A response is applied only
 *  if it is still the newest request for that widget, so a slow answer to an
 *  old query cannot overwrite the answer to the one the user just made. */
export function useDashboardData(
  pageId: string,
  widgets: DashboardWidget[],
): {
  results: Record<string, WidgetResult | undefined>;
  refresh: (ids?: string[]) => void;
} {
  const [results, setResults] = useState<Record<string, WidgetResult | undefined>>({});

  // Read by the listeners, which are set up once per page and must see the
  // widgets as they are now, not as they were when the effect ran.
  const widgetsRef = useRef(widgets);
  widgetsRef.current = widgets;

  const keysRef = useRef(new Map<string, string>());
  const seqRef = useRef(new Map<string, number>());
  const seqCounter = useRef(0);
  const aliveRef = useRef(true);
  const keyTimerRef = useRef<number | undefined>(undefined);
  const pendingKeysRef = useRef(new Set<string>());

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      window.clearTimeout(keyTimerRef.current);
    };
  }, []);

  const fetchIDs = useCallback(
    (ids: string[]) => {
      const byId = new Map(widgetsRef.current.map((w) => [w.id, w]));
      const subset: DashboardWidget[] = [];
      const seqs = new Map<string, number>();
      for (const id of ids) {
        const w = byId.get(id);
        if (!w || !runnable(w)) continue;
        subset.push(w);
        const seq = ++seqCounter.current;
        seqRef.current.set(id, seq);
        seqs.set(id, seq);
      }
      if (subset.length === 0) return;

      const apply = (id: string, value: WidgetResult) => {
        if (!aliveRef.current || seqRef.current.get(id) !== seqs.get(id)) return;
        setResults((prev) => ({ ...prev, [id]: value }));
      };
      const failed: WidgetResult = { kind: 'error', error: 'failed', count: 0 };

      api
        .queryDashboard(pageId, subset, today())
        .then((res) => {
          for (const w of subset) apply(w.id, res.results[w.id] ?? failed);
        })
        .catch(() => {
          for (const w of subset) apply(w.id, failed);
        });
    },
    [pageId],
  );

  const runnableIDs = useCallback(
    () => widgetsRef.current.filter(runnable).map((w) => w.id),
    [],
  );

  const refresh = useCallback(
    (ids?: string[]) => fetchIDs(ids ?? runnableIDs()),
    [fetchIDs, runnableIDs],
  );

  // A new page starts from nothing: keys and sequence numbers of the old page
  // must not make the new page's widgets look already fetched.
  useEffect(() => {
    window.clearTimeout(keyTimerRef.current);
    keyTimerRef.current = undefined;
    pendingKeysRef.current.clear();
    keysRef.current = new Map();
    seqRef.current = new Map();
    setResults({});
  }, [pageId]);

  // Refetch only the widgets whose query-relevant part changed. Removed widgets
  // drop their sequence number, so a response still in flight for them is
  // ignored. The first load is fetched at once; later changes (typing in a
  // filter, say) wait for a pause of KEY_DEBOUNCE_MS.
  useEffect(() => {
    const firstLoad = keysRef.current.size === 0;
    const changed: string[] = [];
    const present = new Set<string>();
    for (const w of widgets) {
      present.add(w.id);
      const key = queryKey(w);
      if (keysRef.current.get(w.id) === key) continue;
      keysRef.current.set(w.id, key);
      if (runnable(w)) {
        changed.push(w.id);
      } else {
        seqRef.current.delete(w.id);
        setResults((prev) => (prev[w.id] === undefined ? prev : { ...prev, [w.id]: undefined }));
      }
    }
    const gone: string[] = [];
    for (const id of keysRef.current.keys()) {
      if (!present.has(id)) gone.push(id);
    }
    for (const id of gone) {
      keysRef.current.delete(id);
      seqRef.current.delete(id);
    }
    if (gone.length > 0) {
      setResults((prev) => {
        const next = { ...prev };
        for (const id of gone) delete next[id];
        return next;
      });
    }
    if (firstLoad) {
      fetchIDs(changed);
      return;
    }
    if (changed.length === 0) return;
    for (const id of changed) pendingKeysRef.current.add(id);
    window.clearTimeout(keyTimerRef.current);
    keyTimerRef.current = window.setTimeout(() => {
      keyTimerRef.current = undefined;
      const list = [...pendingKeysRef.current];
      pendingKeysRef.current.clear();
      fetchIDs(list);
    }, KEY_DEBOUNCE_MS);
  }, [widgets, fetchIDs]);

  // Collection rows changed: refetch the widgets that read that collection,
  // once the burst of per-row events has settled.
  useEffect(() => {
    let timer: number | undefined;
    const pending = new Set<string>();
    const onRows = (e: Event) => {
      const collection = (e as CustomEvent<string>).detail;
      const ids = widgetsRef.current
        .filter((w) => w.source === collection && runnable(w))
        .map((w) => w.id);
      if (ids.length === 0) return;
      for (const id of ids) pending.add(id);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const list = [...pending];
        pending.clear();
        fetchIDs(list);
      }, ROWS_DEBOUNCE_MS);
    };
    // The SSE stream reconnected, so events may have been missed.
    const onLive = () => fetchIDs(runnableIDs());
    window.addEventListener('dworkspace:rows', onRows);
    window.addEventListener('dworkspace:live', onLive);
    const stopRefresh = onRefresh(onLive);
    // SSE can drop an event without saying so; this is the backstop.
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') fetchIDs(runnableIDs());
    }, RECONCILE_MS);
    return () => {
      window.clearTimeout(timer);
      window.clearInterval(interval);
      window.removeEventListener('dworkspace:rows', onRows);
      window.removeEventListener('dworkspace:live', onLive);
      stopRefresh();
    };
  }, [pageId, fetchIDs, runnableIDs]);

  return { results, refresh };
}
