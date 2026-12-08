import type React from 'react';
import { FileText, LayoutDashboard, Table2 } from 'lucide-react';
import { t } from './i18n';
import type { PageType } from './types';

// What the UI needs to know about each page type. The server keeps the
// per-type side tables; this is only the look and the feel.
export interface PageTypeSpec {
  icon: (size: number) => React.ReactNode; // fallback icon when the page has none
  label: () => string;
  commentable: boolean;
  wide: boolean; // the wide page frame (collections and dashboards)
}

export const PAGE_TYPES: Record<PageType, PageTypeSpec> = {
  doc: {
    icon: (size) => <FileText size={size} />,
    label: () => t('Page'),
    commentable: true,
    wide: false,
  },
  collection: {
    icon: (size) => <Table2 size={size} />,
    label: () => t('Collection'),
    commentable: false,
    wide: true,
  },
  dashboard: {
    icon: (size) => <LayoutDashboard size={size} />,
    label: () => t('Dashboard'),
    commentable: false,
    wide: true,
  },
};

// Unknown or missing types fall back to a doc, the same as the server does.
export function pageTypeSpec(type: string | undefined): PageTypeSpec {
  return (type && Object.prototype.hasOwnProperty.call(PAGE_TYPES, type)
    ? PAGE_TYPES[type as PageType]
    : PAGE_TYPES.doc);
}

export function pageTypeIcon(type: string | undefined, size: number): React.ReactNode {
  return pageTypeSpec(type).icon(size);
}
