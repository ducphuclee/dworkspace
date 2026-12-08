// What each widget type is, and what a new one starts as. Pure: the icons are
// the only imports with a runtime cost, and nothing touches the DOM at load.
import { ChartColumn, ChartLine, ChartPie, Hash, Table, Type } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { DashboardWidget, WidgetType } from '../types';
import { t } from '../i18n';

export type ResultKind = 'value' | 'groups' | 'rows' | 'none';

export interface WidgetSpec {
  type: WidgetType;
  label: () => string;
  icon: LucideIcon;
  resultKind: ResultKind;
  needsSource: boolean;
  defaultSize: { w: number; h: number };
}

export const WIDGET_TYPES: WidgetType[] = ['metric', 'bar', 'line', 'pie', 'table', 'text'];

export const WIDGETS: Record<WidgetType, WidgetSpec> = {
  metric: {
    type: 'metric',
    label: () => t('Metric'),
    icon: Hash,
    resultKind: 'value',
    needsSource: true,
    defaultSize: { w: 3, h: 2 },
  },
  bar: {
    type: 'bar',
    label: () => t('Bar chart'),
    icon: ChartColumn,
    resultKind: 'groups',
    needsSource: true,
    defaultSize: { w: 6, h: 4 },
  },
  line: {
    type: 'line',
    label: () => t('Line chart'),
    icon: ChartLine,
    resultKind: 'groups',
    needsSource: true,
    defaultSize: { w: 6, h: 4 },
  },
  pie: {
    type: 'pie',
    label: () => t('Pie chart'),
    icon: ChartPie,
    resultKind: 'groups',
    needsSource: true,
    defaultSize: { w: 4, h: 4 },
  },
  table: {
    type: 'table',
    label: () => t('Table'),
    icon: Table,
    resultKind: 'rows',
    needsSource: true,
    defaultSize: { w: 6, h: 4 },
  },
  text: {
    type: 'text',
    label: () => t('Text'),
    icon: Type,
    resultKind: 'none',
    needsSource: false,
    defaultSize: { w: 4, h: 2 },
  },
};

const ID_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';

/** 'w' plus eight random [a-z0-9] characters. Unique enough within one dashboard. */
export function newWidgetId(): string {
  let id = 'w';
  for (let i = 0; i < 8; i++) id += ID_CHARS[Math.floor(Math.random() * ID_CHARS.length)];
  return id;
}

export function newWidget(type: WidgetType): DashboardWidget {
  const spec = WIDGETS[type];
  const base: DashboardWidget = {
    id: newWidgetId(),
    type,
    title: '',
    w: spec.defaultSize.w,
    h: spec.defaultSize.h,
  };
  if (type === 'text') return { ...base, text: '' };
  return { ...base, query: { aggregate: 'count' } };
}

/** Distinct, non-empty source collection ids, in first-seen order. */
export function widgetSources(widgets: DashboardWidget[]): string[] {
  const seen = new Set<string>();
  for (const w of widgets) {
    if (w.source) seen.add(w.source);
  }
  return [...seen];
}

/** English problem description (the caller wraps it in t()), or null when the
 *  widget can run. Mirrors the server rules that need no schema. */
export function widgetProblem(w: DashboardWidget): string | null {
  const spec = WIDGETS[w.type];
  if (!spec) return 'Unknown widget type.';
  if (spec.needsSource && !w.source) return 'Choose a collection.';
  const q = w.query;
  if ((w.type === 'bar' || w.type === 'line' || w.type === 'pie') && !q?.groupBy) {
    return 'Choose a property to group by.';
  }
  if (q && q.aggregate && q.aggregate !== 'count' && !q.property) {
    return 'Choose a number property to aggregate.';
  }
  return null;
}

/** Clamp to a whole number of columns or rows, 1..12. */
export function clampSize(n: number): number {
  if (!Number.isFinite(n)) return 1;
  return Math.min(12, Math.max(1, Math.round(n)));
}
