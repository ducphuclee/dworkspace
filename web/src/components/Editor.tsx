import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  useCreateBlockNote,
  SuggestionMenuController,
  getDefaultReactSlashMenuItems,
  FormattingToolbarController,
  useBlockNoteEditor,
  useComponentsContext,
} from '@blocknote/react';
import { filterSuggestionItems, insertOrUpdateBlockForSlashMenu } from '@blocknote/core';
import { de as coreDe, en as coreEn, es as coreEs, zh as coreZh, zhTW as coreZhTW } from '@blocknote/core/locales';
import { BlockNoteView } from '@blocknote/mantine';
import { api, ApiError, materializeQuery } from '../api';
import { toast } from '../toast';
import type { Backlink, CollectionConfig, Comment, CommentAnchor, Page, PageMeta, PageType, PropOption, Revision, User } from '../types';
import { formatRelative } from '../format';
import { DworkspaceProvider } from '../collab';
import { getLocale, plural, t } from '../i18n';
import PropertyValue from './PropertyValue';
import { dworkspaceSchema } from '../pageLink';
import IconPicker from './IconPicker';
import { PageIcon } from '../pageIcon';
import { pageTypeSpec } from '../pageTypes';
import DashboardPage from '../dashboard/DashboardPage';
import { BlockContext, EmbedDepthContext } from '../blockContext';
import { revealBlock } from '../revealBlock';
import { AutomaticSubpages } from '../blocks';
import { exitsDown, exitsStart, focusedKey, focusItem, focusKey, navItem, nothingBefore, useNavRegion } from '../nav';
import { imeComposing, useShortcut } from '../keys';
import { readPageScroll, writePageScroll } from '../pageUiState';
import CollectionView from './CollectionView';
import { HistoryModal } from './PageHistory';
import ProposalReviewModal, { PROPOSALS_CHANGED } from './ProposalReviewModal';
import CommentsPanel, {
  COMMENTS_CHANGED,
  commentsPanelOpen,
  initials,
  setCommentsPanelOpen,
} from './CommentsPanel';
import NoteTrail from './NoteTrail';
import NotificationBell from './NotificationBell';
import { FilePreview, isPreviewable } from './FilePreview';
import StructurePanel, { structurePanelOpen, setStructurePanelOpen } from './StructurePanel';
import { AgentPresence } from './AgentBadge';
import { usePeers, setPeers, clearPeers } from '../presence';
import { tagColorClass, TAG_PALETTE } from '../tags';
import { collectTags, suggestTags } from '../tagSuggest';
import { modalOpen, useMenuDismiss } from '../modal';
import { Menu, Star, Lock, LockOpen, Globe, MessageSquare, History, MoreHorizontal, Printer, FileCode, FileText, Upload, AlignLeft, Check, Image as ImageIcon , Smile, PanelRight, Link2, Trash2, FilePlus2, Columns2, Workflow, Rss, GitCompare, Clock3} from 'lucide-react';
import { blockTypeFor, carriesExternalFiles } from '../dropFiles';
import { InlineCommentToolbar, inlineCommentsExtension, useInlineComments, type InlineCommentsLive } from './InlineComments';

const blockNoteDictionaries: Record<string, typeof coreEn> = {
  en: coreEn, de: consistentGroups(coreDe), es: consistentGroups(coreEs),
  'zh-Hans': consistentGroups(coreZh), 'zh-Hant': consistentGroups(coreZhTW),
};

function consistentGroups(dict: typeof coreEn): typeof coreEn {
  type Item = { group: string };
  const english = coreEn.slash_menu as unknown as Record<string, Item>;
  const local: Record<string, Item> = { ...(dict.slash_menu as unknown as Record<string, Item>) };
  const names = new Map<string, string>();
  for (const [key, item] of Object.entries(english)) {
    if (!local[key]) continue;
    if (!names.has(item.group)) names.set(item.group, local[key].group);
    local[key] = { ...local[key], group: names.get(item.group)! };
  }
  return { ...dict, slash_menu: local as unknown as typeof dict.slash_menu };
}

// Flattens one BlockNote block's inline content down to plain text, for the
// short "commenting on: …" preview — the comment itself only ever stores a
// block id, so this is the one place that id gets turned back into something
// a person recognizes.
function blockPlainText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(blockPlainText).filter(Boolean).join('');
  if (value && typeof value === 'object') {
    const v = value as Record<string, unknown>;
    if (typeof v.text === 'string') return v.text;
    return blockPlainText(v.content) || '';
  }
  return '';
}

/** The "@" of comments: adds one button to BlockNote's selection toolbar so a
 *  person can attach a comment to the exact block their cursor is in, instead
 *  of every comment landing on the page as a whole. Defined once at module
 *  scope — a fresh component identity on every render would remount (and so
 *  flicker) the whole toolbar. */
function CommentFormattingToolbar({ onAddSectionComment }: { onAddSectionComment?: (blockId: string, snippet: string) => void }) {
  const editor = useBlockNoteEditor();
  const components = useComponentsContext();
  if (!components || !onAddSectionComment) return null;
  return (
      <components.FormattingToolbar.Button
        mainTooltip={t('Comment on this section')}
        label={t('Comment')}
        icon={<MessageSquare size={16} />}
        onClick={() => {
          const pos = editor.getTextCursorPosition();
          const snippet = blockPlainText(pos.block.content).trim().slice(0, 140);
          onAddSectionComment(pos.block.id, snippet);
        }}
      />
  );
}

export interface EditorProps {
  pageId: string;
  pagesById: Map<string, PageMeta>;
  user: User;
  theme: 'light' | 'dark';
  canEdit: boolean;
  favorite: boolean;
  tagColors: Record<string, string>;
  onSetTagColor: (tag: string, color: string) => void;
  onMenu: () => void;
  onToggleFavorite: (id: string) => void;
  onMetaChange: (id: string, patch: Partial<PageMeta>) => void;
  onMissing: (id: string) => void;
  onNavigate: (id: string | null) => void;
  // An embedded page opens beside what you are reading, not instead of it —
  // see the embed block in blocks.tsx.
  onOpenInNewTab: (id: string) => void;
  onCreatePage: (parentId: string | null, type?: PageType) => void;
  // Deleting was reachable from the sidebar tree only. A database ROW — and any
  // page filed under one — never appears there as a tree item, so nothing in the
  // interface could throw it away: the row menu offers ＋ alone, the board card's
  // ⋯ only moves between columns, and this menu had no entry. The page menu is
  // the one menu every page has, so it is the honest place for it.
  onTrash: (id: string) => void;
  onPagesChanged: () => void;
  initialProposalId?: string;
  onOpenGraph: (id: string) => void;
  // Following this page — told when something new links to it (see
  // NotificationBell / subscriptions.go).
  subscribed: boolean;
  onToggleSubscribe: (id: string) => void;
}

export default function Editor(props: EditorProps) {
  const [page, setPage] = useState<Page | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  // The panel is a reading preference, not a property of the page: it stays
  // put while you move through the workspace, like the comment column's.
  const [structureOpen, setStructureOpen] = useState(structurePanelOpen);
  // Comments now live in a panel beside the document rather than at its foot —
  // his colleagues work in them all day and reported the old shape as awkward:
  // at the very bottom, and two lines to write in.
  const [commentsOpen, setCommentsOpen] = useState(commentsPanelOpen);
  // Set by the formatting toolbar's "Comment" button — the next comment sent
  // attaches to this block instead of the page as a whole. Cleared once sent,
  // dismissed by hand, or when the panel closes (a comment box left open with
  // a stale target from three edits ago would be a trap, not a convenience).
  const [pendingComment, setPendingComment] = useState<{ blockId: string; snippet: string } | null>(null);
  // Set by clicking a comment marker dot in the document — tells the panel
  // which comment(s) to scroll to and highlight once it opens. `at` makes
  // clicking the SAME dot twice in a row (panel already open, already
  // scrolled there) still re-trigger the highlight instead of being a no-op
  // React state update.
  const [openCommentTarget, setOpenCommentTarget] = useState<{ blockId: string; at: number } | null>(null);
  const [inlinePending, setInlinePending] = useState<{ anchor: CommentAnchor; blockId: string } | null>(null);
  const [comments, setComments] = useState<Comment[]>([]);
  const [activeComment, setActiveComment] = useState<string | null>(null);
  const [commentDraft, setCommentDraft] = useState('');
  const [anchorStatuses, setAnchorStatuses] = useState<Record<string, boolean>>({});
  useEffect(() => {
    let alive = true;
    setComments([]);
    setInlinePending(null);
    setActiveComment(null);
    setCommentDraft('');
    setAnchorStatuses({});
    const load = () => void api.listComments(props.pageId).then((items) => { if (alive) setComments(items); }).catch(() => {});
    load();
    window.addEventListener(COMMENTS_CHANGED, load);
    window.addEventListener('focus', load);
    return () => { alive = false; window.removeEventListener(COMMENTS_CHANGED, load); window.removeEventListener('focus', load); };
  }, [props.pageId]);

  // Both panels occupy the same strip on the right, so opening one closes the
  // other. Sharing the width would leave two columns too narrow to be either.
  const showStructure = (on: boolean) => {
    setStructureOpen(on);
    setStructurePanelOpen(on);
    if (on) {
      arrive();
      setCommentsOpen(false);
      setCommentsPanelOpen(false);
    }
  };
  const showComments = (on: boolean) => {
    setCommentsOpen(on);
    setCommentsPanelOpen(on);
    if (on) {
      arrive();
      setStructureOpen(false);
      setStructurePanelOpen(false);
    } else {
      setPendingComment(null);
      setInlinePending(null);
    }
  };
  const toggleStructure = () => showStructure(!structureOpen);
  const addSectionComment = (blockId: string, snippet: string) => {
    setInlinePending(null);
    setPendingComment({ blockId, snippet });
    showComments(true);
    // Confirms which block got picked — without this, selecting text and
    // clicking "Comment on this section" changes nothing visible about the
    // section itself, only the pill text in a panel that just slid open.
    revealBlock(blockId);
  };
  const openCommentAt = (blockId: string) => {
    showComments(true);
    setOpenCommentTarget({ blockId, at: Date.now() });
  };

  // Same rule as the other single letters (see App.tsx): only while nothing is
  // being typed. A collection has no comment panel, so there it stays a letter.
  useShortcut({
    id: 'comments.toggle',
    keys: ['c'],
    when: () => !!page && pageTypeSpec(page.type).commentable,
    label: () => t('Comments'),
    group: () => t('Page'),
    run: () => {
      if (modalOpen()) return false;
      showComments(!commentsOpen);
    },
  });

  // A panel the reader just opened slides in. One that is simply still open
  // when the next page loads does not, or every click in the tree would set
  // it moving again, so the flag lives here, above the page that remounts.
  const [arriving, setArriving] = useState(false);
  const arriveTimer = useRef(0);
  const arrive = () => {
    setArriving(true);
    window.clearTimeout(arriveTimer.current);
    arriveTimer.current = window.setTimeout(() => setArriving(false), 400);
  };
  useEffect(() => () => window.clearTimeout(arriveTimer.current), []);

  // Where the window leaves the document too little room beside a panel (a
  // sidebar, the notes column and a panel side by side), the panel floats over
  // the text instead: squeezed, the title had come out one letter per line.
  // 340 to 460 mirrors --panel-w in styles.css; 440 is the narrowest column
  // that still reads as text.
  const [pageEl, setPageEl] = useState<HTMLDivElement | null>(null);
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    if (!pageEl) return;
    const ro = new ResizeObserver(([entry]) => {
      const panel = Math.min(460, Math.max(340, window.innerWidth * 0.26));
      setNarrow(entry.contentRect.width - panel < 440);
    });
    ro.observe(pageEl);
    return () => ro.disconnect();
  }, [pageEl]);

  useEffect(() => {
    let alive = true;
    setPage(null);
    setError(null);
    api
      .getPage(props.pageId)
      .then((p) => {
        if (alive) setPage(p);
      })
      .catch((e: Error) => {
        if (alive) setError(e.message);
      });
    return () => {
      alive = false;
    };
  }, [props.pageId, nonce]);

  if (error) {
    return (
      <div className="editor-error">
        <p>{t('This page could not be loaded.')}</p>
        <button className="btn" onClick={() => props.onMissing(props.pageId)}>
          {t('Back to workspace')}
        </button>
      </div>
    );
  }
  // Navigating used to blank the whole column: this returned an empty box, and
  // App keys the editor on the page id, so the old page is unmounted the moment
  // a new one is clicked and there is nothing left to look at until the fetch
  // lands. Even at 150ms that reads as a flicker rather than as loading.
  //
  // The icon and title are not guessed — the page being opened is already in
  // the sidebar's data, which is how the tree drew the row that was clicked.
  // Drawing them at once means the heading never disappears and only the body,
  // the part that genuinely has to be fetched, is replaced.
  if (!page) {
    const known = props.pagesById.get(props.pageId);
    return (
      <div className="editor-page editor-page-loading">
        {/* An empty topbar, for its height alone. Without it the title sits
            where the topbar would be and then drops by its full height the
            moment the page lands — a jump, which is worse than the flicker
            this is here to remove. The real class rather than a copy of its
            height, so it keeps following --topbar-h. */}
        <div className="topbar" />
        {/* The real page's own three wrappers, in their own order: the icon row
            sits OUTSIDE .page-head so it can dock, the title is in .page-head,
            and the blocks are in .editor-inner. Borrowing the classes rather
            than approximating their metrics is what keeps the title landing on
            the same pixel when the fetch returns — measured, because a first
            attempt that put everything in .editor-inner moved it by 16px. */}
        <div className="page-body">
          <div className="page-icon-row">
            {known?.icon && <PageIcon icon={known.icon} size={28} />}
          </div>
          <div className="page-head">
            {known ? (
              <div className="skeleton-title">{known.title || t('Untitled')}</div>
            ) : (
              // Reached by a deep link to a page no loaded scope has seen, where
              // there is genuinely nothing to show but the shape of one.
              <div className="sk-bar sk-bar-title" />
            )}
          </div>
          <div className="editor-inner editor-inner-skeleton">
            <div className="sk-bar" />
            <div className="sk-bar" />
            <div className="sk-bar sk-bar-short" />
          </div>
        </div>
      </div>
    );
  }

  // A database carries no comments — its ROWS do, and each of those is a page
  // with its own panel. Suppressing the panel alone was not enough: the button
  // stayed, which is a promise the page cannot keep, and the column it holds
  // open stayed with it, so the table rendered 340px narrow beside nothing.
  const canComment = pageTypeSpec(page.type).commentable;

  // The content renders INSIDE PageHeader's .page-body scroller so cover,
  // title and content scroll away together (only the topbar stays fixed).
  return (
    <div
      ref={setPageEl}
      className={
        'editor-page' +
        (structureOpen || (commentsOpen && canComment) ? ' with-structure' : '') +
        (narrow ? ' is-narrow' : '') +
        (arriving ? ' panel-arriving' : '')
      }
    >
      <PageHeader
        page={page}
        {...props}
        structureOpen={structureOpen}
        onToggleStructure={toggleStructure}
        commentsOpen={commentsOpen}
        onToggleComments={showComments}
        onLocalMeta={(patch) => setPage((p) => (p ? { ...p, ...patch } : p))}
        onReload={() => setNonce((n) => n + 1)}
      >
        {page.type === 'collection' ? (
          <CollectionView
            key={page.id}
            collectionId={page.id}
            pages={props.pagesById}
            tagColors={props.tagColors}
            onNavigate={props.onNavigate}
            onOpenInNewTab={props.onOpenInNewTab}
            onPagesChanged={props.onPagesChanged}
          />
        ) : page.type === 'dashboard' ? (
          <DashboardPage key={page.id} page={page} canEdit={props.canEdit} pagesById={props.pagesById} onNavigate={props.onNavigate} />
        ) : (
          <CollabEditor
            key={page.id}
            structureOpen={structureOpen}
            page={page}
            user={props.user}
            theme={props.theme}
            canEdit={props.canEdit}
            pagesById={props.pagesById}
            tagColors={props.tagColors}
            onNavigate={props.onNavigate}
            onOpenInNewTab={props.onOpenInNewTab}
            onCreatePage={props.onCreatePage}
            onPagesChanged={props.onPagesChanged}
            onReset={() => setNonce((n) => n + 1)}
            onAddSectionComment={canComment ? addSectionComment : undefined}
            onOpenCommentAt={canComment ? openCommentAt : undefined}
            comments={comments}
            onCommentSelection={(anchor, blockId) => { setPendingComment(null); setInlinePending({ anchor, blockId }); setActiveComment(null); showComments(true); }}
            onCommentOpen={(id) => { setActiveComment(id); showComments(true); }}
            onAnchorStatuses={(statuses) => setAnchorStatuses((previous) => JSON.stringify(previous) === JSON.stringify(statuses) ? previous : statuses)}
          />
        )}
      </PageHeader>
      {commentsOpen && canComment && (
        <CommentsPanel
          pageId={page.id}
          pendingBlockId={inlinePending?.blockId ?? pendingComment?.blockId}
          pendingSnippet={inlinePending?.anchor.quote ?? pendingComment?.snippet}
          pendingAnchor={inlinePending?.anchor}
          draft={commentDraft}
          onDraftChange={setCommentDraft}
          narrow={narrow}
          activeComment={activeComment}
          anchorStatuses={anchorStatuses}
          onClearPending={() => { setPendingComment(null); setInlinePending(null); }}
          highlightTarget={openCommentTarget}
          workspaceId={page.workspaceId}
          myUserId={props.user.id}
          open
          onClose={() => showComments(false)}
        />
      )}
      {structureOpen && (
        <StructurePanel
          pageId={page.id}
          isCollection={page.type === 'collection'}
          pagesById={props.pagesById}
          onNavigate={props.onNavigate}
          onClose={toggleStructure}
        />
      )}
    </div>
  );
}

// ---- shared header (breadcrumbs, title, icon) ----

const COVER_GRADIENTS = [
  // Light → dark (left → right): the page icon docks at the LEFT edge, so the
  // pale end sits behind it and keeps emoji/dark icons readable.
  'gradient:linear-gradient(120deg,#4fa872,#2f7d4f)',
  'gradient:linear-gradient(120deg,#6aa9e0,#3b6fb5)',
  'gradient:linear-gradient(120deg,#e0c56a,#b58a3b)',
  'gradient:linear-gradient(120deg,#b07de0,#7d4fb0)',
  'gradient:linear-gradient(120deg,#e0846a,#c4554d)',
  'gradient:linear-gradient(120deg,#6ad0d0,#3ba0a8)',
  // W96: more choice — soft two- and three-tone blends (aurora, sunset, sea),
  // still light to dark so the page emoji on the left docks legibly. On the
  // server side validCover lets any pure gradient through.
  'gradient:linear-gradient(120deg,#ffd3a5,#fd6585)',
  'gradient:linear-gradient(120deg,#a8edea,#5b86e5)',
  'gradient:linear-gradient(120deg,#f6d365,#fda085)',
  'gradient:linear-gradient(120deg,#d4fc79,#4a934a)',
  'gradient:linear-gradient(120deg,#e0c3fc,#8e63c9)',
  'gradient:linear-gradient(120deg,#f5efe6,#b8a389)',
  'gradient:linear-gradient(120deg,#fbc2eb,#a18cd1)',
  'gradient:linear-gradient(120deg,#fddb92,#d1858c)',
  'gradient:linear-gradient(120deg,#9be2d5,#2c7a7b)',
  'gradient:linear-gradient(120deg,#c9d6ff,#5c6bc0)',
  'gradient:linear-gradient(135deg,#ffecd2,#fcb69f 55%,#e0846a)',
  'gradient:linear-gradient(135deg,#a1c4fd,#c2e9fb 45%,#6aa9e0)',
  // Saturated, and on purpose: everything above is a soft blend, so a page that
  // wants to shout had nothing to reach for. The site's own beam colours.
  'gradient:linear-gradient(120deg,#ff2d60,#ff8a2d 25%,#ffd12d 45%,#22c55e 62%,#3b82f6 80%,#9333ea)',
  'gradient:linear-gradient(120deg,#22c55e,#3b82f6 55%,#9333ea)',
  'gradient:linear-gradient(120deg,#ffd12d,#ff8a2d 45%,#ff2d60)',
  'gradient:linear-gradient(120deg,#22d3ee,#3b82f6 50%,#9333ea)',
];

function coverStyle(cover: string): React.CSSProperties {
  if (cover.startsWith('gradient:')) return { background: cover.slice('gradient:'.length) };
  return { backgroundImage: `url(${cover})`, backgroundSize: 'cover', backgroundPosition: 'center' };
}

// A function, not a constant: a constant would resolve t() once at import time
// and keep whatever language happened to be active then.
const tagColorLabel = (c: string): string =>
  ({
    gray: t('Gray'),
    brown: t('Brown'),
    orange: t('Orange'),
    yellow: t('Yellow'),
    green: t('Green'),
    blue: t('Blue'),
    purple: t('Purple'),
    pink: t('Pink'),
    red: t('Red'),
  })[c] ?? c;

// A tag chip with a Notion-style colour picker: click the label to choose a
// colour (or "Default" = automatic), the × removes the tag.
function TagChip({
  tag,
  colors,
  canEdit,
  onRemove,
  onSetColor,
}: {
  tag: string;
  colors: Record<string, string>;
  canEdit: boolean;
  onRemove: () => void;
  onSetColor: (color: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLSpanElement>(null);
  useMenuDismiss(open, wrapRef, () => setOpen(false));
  const current = colors[tag.toLowerCase()] || '';
  return (
    <span className={'page-tag ' + tagColorClass(tag, colors)} ref={wrapRef}>
      <button
        className="page-tag-label"
        onClick={() => canEdit && setOpen((o) => !o)}
        title={canEdit ? t('Change colour') : undefined}
      >
        #{tag}
      </button>
      {canEdit && (
        <button
          className="page-tag-x"
          title={t('Remove tag')}
          aria-label={t('Remove tag {tag}', { tag })}
          onClick={onRemove}
        >
          ×
        </button>
      )}
      {open && (
        <div className="menu tag-color-menu">
          <div className="menu-label">{t('Colour')}</div>
          <button
            className="tag-color-opt"
            onClick={() => {
              onSetColor('');
              setOpen(false);
            }}
          >
            <span className="tag-swatch tag-gray" />
            <span className="tag-color-name">{t('Default')}</span>
            {!current && <Check size={14} />}
          </button>
          {TAG_PALETTE.map((c) => (
            <button
              key={c}
              className="tag-color-opt"
              onClick={() => {
                onSetColor(c);
                setOpen(false);
              }}
            >
              <span className={'tag-swatch tag-' + c} />
              <span className="tag-color-name">{tagColorLabel(c)}</span>
              {current === c && <Check size={14} />}
            </button>
          ))}
        </div>
      )}
    </span>
  );
}

// The DOM event App sends when the server names a page whose header changed
// elsewhere (server/events.go pageChanged). Its detail is the page id.
export const PAGE_CHANGED = 'dworkspace:page';

// The header fields a page saves through saveMeta, and so the ones a save says
// it expects (server/page_meta_guard.go).
type MetaKey = 'title' | 'icon' | 'cover' | 'tags' | 'description';
type MetaFields = { title: string; icon: string; cover: string; tags: string[]; description: string };
const META_KEYS: MetaKey[] = ['title', 'icon', 'cover', 'tags', 'description'];
const metaOf = (p: Pick<PageMeta, MetaKey>): MetaFields => ({
  title: p.title,
  icon: p.icon,
  cover: p.cover,
  tags: p.tags ?? [],
  description: p.description ?? '',
});

// RowProperties renders a database row's typed properties as a Notion-style
// panel under the title (label · value), so a row's page shows its Status,
// Priority, etc. as real fields — not as text dumped into the body. Shown only
// when the page is a child of a collection. Reuses the same PropertyValue cells
// (and inline option editing) as the table/board.
function RowProperties({
  pageId,
  parentId,
  initialProps,
  canEdit,
  onNavigate,
}: {
  pageId: string;
  parentId: string;
  initialProps: Record<string, unknown>;
  canEdit: boolean;
  onNavigate: (id: string | null) => void;
}) {
  const [config, setConfig] = useState<CollectionConfig | null>(null);
  const [props, setProps] = useState<Record<string, unknown>>(initialProps ?? {});

  useEffect(() => {
    setProps(initialProps ?? {});
  }, [pageId, initialProps]);

  useEffect(() => {
    let alive = true;
    api
      .getCollection(parentId)
      .then((c) => alive && setConfig(c))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [parentId]);

  if (!config || config.schema.length === 0) return null;

  const setProp = async (propId: string, value: unknown) => {
    setProps((p) => ({ ...p, [propId]: value }));
    try {
      await api.updatePage(pageId, { propsPatch: { [propId]: value } });
    } catch {
      toast(t('Property not saved'));
    }
  };
  const setOptions = async (propId: string, options: PropOption[]) => {
    const next: CollectionConfig = {
      ...config,
      schema: config.schema.map((p) => (p.id === propId ? { ...p, options } : p)),
    };
    setConfig(next);
    try {
      // The schema alone: this copy of the views is as old as the open page.
      await api.putCollection(parentId, { schema: next.schema });
    } catch {
      toast(t('Options not saved'));
    }
  };

  return (
    <div className="row-props">
      {config.schema.map((p) => (
        <div key={p.id} className="row-prop">
          <div className="row-prop-label" title={p.name}>
            {p.name}
          </div>
          <div className="row-prop-value">
            <PropertyValue
              def={p}
              value={props[p.id]}
              onChange={canEdit ? (v) => setProp(p.id, v) : undefined}
              onOptionsChange={canEdit ? (o) => setOptions(p.id, o) : undefined}
              readOnly={!canEdit}
              onNavigate={(id) => onNavigate(id)}
            />
          </div>
        </div>
      ))}
    </div>
  );
}

type ProfileTab = 'related' | 'history';

// EntityProfile: what a Feature/Metric row scatters across the tree, the
// version history modal and a strip at the foot of the body, gathered into
// one place instead — the painpoint being "information about one entity
// lives in three UI locations, none of them where you land first". Nothing
// here is new DATA: backlinks and revisions both already existed (see
// Backlinks and HistoryModal); this is a second, purpose-built view onto the
// same two endpoints, shown right where RowProperties already answers "what
// IS this" — so "who points at it" and "how did it get here" sit beside it
// rather than below the fold or behind a menu.
function EntityProfile({ pageId, onNavigate }: { pageId: string; onNavigate: (id: string | null) => void }) {
  const [tab, setTab] = useState<ProfileTab>('related');
  const [related, setRelated] = useState<Backlink[] | null>(null);
  const [revisions, setRevisions] = useState<Revision[] | null>(null);

  useEffect(() => {
    setRelated(null);
    setRevisions(null);
    let alive = true;
    api.backlinks(pageId).then((l) => alive && setRelated(l)).catch(() => alive && setRelated([]));
    api.listRevisions(pageId).then((l) => alive && setRevisions(l)).catch(() => alive && setRevisions([]));
    return () => {
      alive = false;
    };
  }, [pageId]);

  return (
    <div className="entity-profile">
      <div className="entity-profile-tabs" role="tablist">
        <button className={tab === 'related' ? 'active' : ''} onClick={() => setTab('related')} role="tab" aria-selected={tab === 'related'}>
          <Link2 size={14} /> {t('Related documents')}
          {related && related.length > 0 && <span className="entity-profile-count">{related.length}</span>}
        </button>
        <button className={tab === 'history' ? 'active' : ''} onClick={() => setTab('history')} role="tab" aria-selected={tab === 'history'}>
          <Clock3 size={14} /> {t('Change history')}
        </button>
      </div>
      <div className="entity-profile-body">
        {tab === 'related' ? (
          related === null ? (
            <div className="entity-profile-empty">{t('Loading…')}</div>
          ) : related.length === 0 ? (
            <div className="entity-profile-empty">{t('Nothing links here yet.')}</div>
          ) : (
            related.map((l) => (
              <button key={l.id} className="entity-profile-row" onClick={() => onNavigate(l.id)}>
                <PageIcon icon={l.icon} size={15} fallback={<FileText size={15} />} />
                <span className="entity-profile-row-title">{l.title || t('Untitled')}</span>
              </button>
            ))
          )
        ) : revisions === null ? (
          <div className="entity-profile-empty">{t('Loading…')}</div>
        ) : revisions.length === 0 ? (
          <div className="entity-profile-empty">{t('No changes recorded yet.')}</div>
        ) : (
          revisions.map((r) => (
            <div key={r.id} className="entity-profile-row entity-profile-revision">
              <Clock3 size={14} className="entity-profile-row-icon" />
              <span className="entity-profile-row-title">{r.title || t('Untitled')}</span>
              <span className="entity-profile-row-meta">{r.authorName} · {formatRelative(r.createdAt)}</span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

function PageHeader({
  page,
  pageId,
  favorite,
  user,
  canEdit,
  tagColors,
  onSetTagColor,
  onMenu,
  onToggleFavorite,
  onMetaChange,
  onNavigate,
  onTrash,
  onLocalMeta,
  onReload,
  onPagesChanged,
  pagesById,
  structureOpen,
  onToggleStructure,
  commentsOpen,
  onToggleComments,
  children,
  initialProposalId,
  onOpenGraph,
  subscribed,
  onToggleSubscribe,
}: EditorProps & {
  page: Page;
  onLocalMeta: (patch: Partial<PageMeta>) => void;
  onReload: () => void;
  structureOpen: boolean;
  onToggleStructure: () => void;
  commentsOpen: boolean;
  onToggleComments: (open: boolean) => void;
  children?: React.ReactNode;
}) {
  const [title, setTitle] = useState(page.title);
  const [tags, setTags] = useState<string[]>(page.tags ?? []);
  const [tagDraft, setTagDraft] = useState('');
  const [tagSuggestOpen, setTagSuggestOpen] = useState(false);
  const [tagSel, setTagSel] = useState(0);
  const [description, setDescription] = useState(page.description ?? '');
  const [showDesc, setShowDesc] = useState(!!page.description);
  const importInput = useRef<HTMLInputElement>(null);
  const [icon, setIcon] = useState(page.icon);
  const [cover, setCover] = useState(page.cover);
  const [visibility, setVisibility] = useState(page.visibility);
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const [shareOpen, setShareOpen] = useState(false);
  // The server's shared flag survives navigation; the local states do not, so
  // they are reset here. shareOff masks a just-revoked link the list still
  // reports until it reloads.
  const [shareOff, setShareOff] = useState(false);
  const [shareExpiry, setShareExpiry] = useState(0); // days; 0 = never
  const [sharePassword, setSharePassword] = useState('');
  // What the link on screen was made with. A changed expiry or password then
  // offers a new link instead of quietly replacing the one just copied.
  const [madeWith, setMadeWith] = useState<{ days: number; password: string } | null>(null);
  const [shareBusy, setShareBusy] = useState(false);
  useEffect(() => {
    setShareUrl(null);
    setShareOff(false);
    setShareOpen(false);
    setShareExpiry(0);
    setSharePassword('');
    setMadeWith(null);
  }, [pageId]);
  const isShared = shareUrl != null || (!!page.shared && !shareOff);
  const shareSettingsChanged =
    madeWith != null && (madeWith.days !== shareExpiry || madeWith.password !== sharePassword);
  const [overflowOpen, setOverflowOpen] = useState(false);
  // Dropdowns must close on an outside click / Escape, not just mouse-leave.
  const shareWrapRef = useRef<HTMLDivElement>(null);
  const overflowWrapRef = useRef<HTMLDivElement>(null);
  useMenuDismiss(shareOpen, shareWrapRef, () => setShareOpen(false));
  useMenuDismiss(overflowOpen, overflowWrapRef, () => setOverflowOpen(false));
  const [historyOpen, setHistoryOpen] = useState(false);
  const [proposalsOpen, setProposalsOpen] = useState(!!initialProposalId);
  const [pendingProposals, setPendingProposals] = useState(0);
  const [openComments, setOpenComments] = useState(0);
  // Same idea as the comment count below: a page with a proposal sitting in
  // review used to look identical to one with none — nothing short of opening
  // "Proposed revisions" blind ever told you otherwise. This is what fixes that.
  useEffect(() => {
    let alive = true;
    const count = () =>
      api
        .listProposals(pageId, 'pending')
        .then((items) => alive && setPendingProposals(items.length))
        .catch(() => {});
    void count();
    window.addEventListener(PROPOSALS_CHANGED, count);
    return () => {
      alive = false;
      window.removeEventListener(PROPOSALS_CHANGED, count);
    };
  }, [pageId]);
  // Same rule as in Editor, and it has to be asked here too: this is where the
  // button, the menu entries and the count live.
  const canComment = pageTypeSpec(page.type).commentable;
  const peers = usePeers(pageId);
  // The counter in the header should be right before anybody has scrolled
  // down — you should SEE that comments exist without going to look.
  useEffect(() => {
    if (!canComment) return;
    let alive = true;
    const count = () =>
      api
        .listComments(pageId)
        .then((l) => alive && setOpenComments(l.filter((c) => !c.resolvedAt).length))
        .catch(() => {});
    void count();
    // The panel says when it changed something. An event rather than a prop:
    // the count has to be right whether the panel is open or not, so the header
    // owns its own fetch and the panel only nudges it.
    window.addEventListener(COMMENTS_CHANGED, count);
    return () => {
      alive = false;
      window.removeEventListener(COMMENTS_CHANGED, count);
    };
  }, [pageId, canComment]);
  const [iconPickerOpen, setIconPickerOpen] = useState(false);
  const [coverMenuOpen, setCoverMenuOpen] = useState(false);
  const coverInput = useRef<HTMLInputElement>(null);
  const saveTimer = useRef<number | undefined>(undefined);
  const pendingMeta = useRef<{ title?: string; icon?: string; cover?: string; tags?: string[]; description?: string }>({});
  // What the server holds for the header, as far as this page knows. Every save
  // names these as the values it edits, so a save made from a copy that is no
  // longer current is refused instead of overwriting the newer value.
  const serverMeta = useRef<MetaFields>(metaOf(page));
  // Fields whose save is on its way: a refresh must not put the old value back
  // over what is being written.
  const inFlight = useRef<Set<MetaKey>>(new Set());
  const bodyRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLTextAreaElement>(null);

  // The document as one region of two items, its title and its text — rendered
  // by two sibling components that share no state, which is exactly why this
  // belongs to nav.ts: it moves focus by document order and needs neither of
  // them to know about the other.
  //
  // whileTyping, because both items ARE text surfaces and the arrows would
  // otherwise never fire here. canLeave is what makes that survivable: the
  // keystroke goes back to the browser unless the caret sits at the very edge
  // it is trying to cross.
  useNavRegion({
    id: 'content',
    ref: bodyRef,
    scope: 'editor',
    prev: 'sidebar.tree',
    whileTyping: true,
    canLeave: (el, dir) => {
      if (el === titleRef.current) {
        const ta = titleRef.current;
        const s = { start: ta.selectionStart, end: ta.selectionEnd, length: ta.value.length };
        if (dir === 'down') return exitsDown(s);
        // ← at the start of the title is how you get back to the sidebar,
        // without a mode or an Escape that would fight the editor's menus.
        if (dir === 'left') return exitsStart(s);
        return false;
      }
      if (el.dataset.navKey === 'body') {
        const surface = el.querySelector('[contenteditable="true"]');
        // Up and left leave by the same edge, the top of the text. Asking the
        // selection rather than the block model keeps this true inside tables,
        // columns and nested lists.
        return !!surface && (dir === 'up' || dir === 'left') && nothingBefore(surface);
      }
      return false;
    },
  });

  // Grow the title to fit its text (any length wraps to as many lines as needed,
  // like Notion) — on every edit and whenever the page (and thus title) changes.
  useLayoutEffect(() => {
    const el = titleRef.current;
    if (!el) return;
    const fit = () => {
      el.style.height = 'auto';
      el.style.height = el.scrollHeight + 'px';
    };
    fit();
    // scrollHeight depends on the WIDTH. When the column gets narrower — the
    // window shrinks, the sidebar collapses — the title wraps onto more lines
    // without the text changing at all. Without measuring again the old height
    // stayed and the last line disappeared behind the buttons below it.
    //
    // What is observed is the PARENT, not the field itself: fit() changes the
    // height of the field, and changing an element inside its own callback
    // creates a loop — which the browser quietly switches off. That is exactly
    // what the first version failed on.
    const box = el.parentElement;
    if (!box) return;
    const ro = new ResizeObserver(fit);
    ro.observe(box);
    return () => ro.disconnect();
  }, [title]);

  useEffect(() => {
    setTitle(page.title);
    setIcon(page.icon);
    setCover(page.cover);
    setVisibility(page.visibility);
  }, [page.title, page.icon, page.cover, page.visibility]);

  // Toggle a `scrolled` class on the page body (with hysteresis so it never
  // flaps) — CSS uses it to shrink the docked page icon once the collapsed
  // cover strip is pinned.
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    let scrolled = false;
    let saveRaf = 0;
    let lastGesture = 0;
    let lastTop = el.scrollTop;
    const markGesture = () => { lastGesture = Date.now(); };
    const maySave = () => Date.now() - lastGesture < 2000;
    const onScroll = () => {
      const s = el.scrollTop;
      lastTop = s;
      if (!scrolled && s > 110) {
        scrolled = true;
        el.classList.add('scrolled');
      } else if (scrolled && s < 90) {
        scrolled = false;
        el.classList.remove('scrolled');
      }
      if (maySave()) {
        cancelAnimationFrame(saveRaf);
        saveRaf = requestAnimationFrame(() => { if (maySave()) writePageScroll(pageId, el.scrollTop); });
      }
    };
    onScroll();
    el.addEventListener('scroll', onScroll, { passive: true });
    el.addEventListener('wheel', markGesture, { passive: true });
    el.addEventListener('touchmove', markGesture, { passive: true });
    el.addEventListener('pointerdown', markGesture);
    el.addEventListener('keydown', markGesture);
    return () => {
      cancelAnimationFrame(saveRaf);
      if (maySave()) writePageScroll(pageId, lastTop);
      el.removeEventListener('scroll', onScroll);
      el.removeEventListener('wheel', markGesture);
      el.removeEventListener('touchmove', markGesture);
      el.removeEventListener('pointerdown', markGesture);
      el.removeEventListener('keydown', markGesture);
    };
  }, [pageId]);

  useLayoutEffect(() => {
    const el = bodyRef.current;
    const saved = el && readPageScroll(pageId);
    if (!el || !saved) return;
    let tries = 60;
    let raf = 0;
    const restore = () => {
      el.scrollTop = saved.top;
      if (el.scrollTop < saved.top - 2 && --tries > 0) raf = requestAnimationFrame(restore);
    };
    raf = requestAnimationFrame(restore);
    return () => cancelAnimationFrame(raf);
  }, [pageId]);

  const togglePrivate = () => {
    const next = visibility === 'private' ? 'workspace' : 'private';
    setVisibility(next);
    api.updatePage(pageId, { visibility: next }).catch(() => toast(t('Visibility not saved')));
  };

  // One request at a time: two in flight can answer out of order and leave the
  // address of a link the second one already replaced in the field.
  const createShare = async () => {
    if (shareBusy) return;
    setShareBusy(true);
    try {
      const res = await api.sharePage(pageId, shareExpiry, sharePassword);
      // Absolute URL on the external domain when configured; else current origin.
      setShareUrl(res.url.startsWith('http') ? res.url : location.origin + res.url);
      setMadeWith({ days: shareExpiry, password: sharePassword });
      setShareOff(false);
      onPagesChanged();
    } catch {
      toast(t('Sharing failed'));
    } finally {
      setShareBusy(false);
    }
  };

  // The globe only opens the menu. It used to publish an unshared page on the
  // spot, so looking at a page's sharing state shared it, and checking whether
  // Stop sharing had worked published the page again under a fresh link (#68).
  // A link exists only after Create link or New link. The expiry and the
  // password apply to the next link and never re-mint one by themselves: that
  // replaced the address somebody had just copied.
  const openShare = () => setShareOpen((o) => !o);

  // Over plain http there is no clipboard API at all; the field selects itself
  // on focus for that case.
  const copyShare = (url: string) => {
    const clip = navigator.clipboard;
    if (!clip) return;
    clip.writeText(url).then(() => toast(t('Copied')), () => {});
  };

  const stopShare = async () => {
    if (shareBusy) return;
    setShareBusy(true);
    try {
      await api.unsharePage(pageId);
      setShareUrl(null);
      setMadeWith(null);
      setShareOff(true);
      setShareOpen(false);
      onPagesChanged();
    } catch {
      // A refused revoke used to look like a successful one: the menu closed and
      // the marker went away while the link kept working.
      toast(t('Could not stop sharing'));
    } finally {
      setShareBusy(false);
    }
  };

  const saveMeta = (patch: { title?: string; icon?: string; cover?: string; tags?: string[]; description?: string }) => {
    onMetaChange(pageId, patch);
    onLocalMeta(patch);
    // Accumulate across fields so a title edit followed quickly by a cover
    // change doesn't cancel the title write — a single shared timer flushes
    // the merged patch.
    Object.assign(pendingMeta.current, patch);
    window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => {
      const merged = pendingMeta.current;
      pendingMeta.current = {};
      const keys = (Object.keys(merged) as MetaKey[]).filter((k) => META_KEYS.includes(k));
      const expect: Partial<MetaFields> = {};
      const before: Partial<MetaFields> = {};
      for (const k of keys) {
        (expect as Record<string, unknown>)[k] = serverMeta.current[k];
        (before as Record<string, unknown>)[k] = serverMeta.current[k];
        // Counted as stored from now on: a second save typed while this one
        // is on its way edits what this one writes, not what was there before.
        (serverMeta.current as Record<string, unknown>)[k] = merged[k];
        inFlight.current.add(k);
      }
      const settle = () => keys.forEach((k) => inFlight.current.delete(k));
      api
        .updatePage(pageId, { ...merged, expect })
        .then((saved) => {
          settle();
          // The stored form (tags normalised, a long description cut), unless
          // a newer save has moved on meanwhile.
          const stored = metaOf(saved);
          for (const k of keys) {
            if (serverMeta.current[k] === merged[k]) (serverMeta.current as Record<string, unknown>)[k] = stored[k];
          }
        })
        .catch((e: unknown) => {
          settle();
          for (const k of keys) {
            if (serverMeta.current[k] === merged[k]) (serverMeta.current as Record<string, unknown>)[k] = before[k];
          }
          if (e instanceof ApiError && e.status === 409 && e.code === 'stale_meta') {
            // Somebody else (an agent, another tab) wrote one of these fields
            // since this page loaded. Saving anyway is what used to lose their
            // value; show theirs instead, and say that this edit was not kept.
            for (const k of keys) delete (pendingMeta.current as Record<string, unknown>)[k];
            toast(t('This page was changed elsewhere, so your edit was not saved. The current version is shown.'));
            void refreshMeta(keys);
            return;
          }
          Object.assign(pendingMeta.current, merged); // keep for a later retry
          toast(t('Title/icon not saved'));
        });
    }, 500);
  };

  // Fetch the header again after a change made elsewhere and show it — except
  // for fields this page is busy saving, whose newer value is on its way.
  // `force` names fields to take from the server even so (after a refusal).
  const refreshMeta = async (force: MetaKey[] = []) => {
    let fresh: Page;
    try {
      fresh = await api.getPage(pageId);
    } catch {
      return;
    }
    const busy = new Set<string>([...Object.keys(pendingMeta.current), ...inFlight.current]);
    for (const k of force) busy.delete(k);
    const stored = metaOf(fresh);
    const patch: Partial<PageMeta> = { props: fresh.props, visibility: fresh.visibility, updatedAt: fresh.updatedAt };
    for (const k of META_KEYS) {
      if (busy.has(k)) continue;
      (serverMeta.current as Record<string, unknown>)[k] = stored[k];
      (patch as Record<string, unknown>)[k] = stored[k];
    }
    if (patch.description !== undefined) {
      setDescription(patch.description);
      if (patch.description) setShowDesc(true);
    }
    if (patch.tags !== undefined) setTags(patch.tags);
    // Title, icon, cover and visibility follow the page through the effect
    // below; the row's properties follow it in RowProperties.
    onLocalMeta(patch);
  };
  const refreshRef = useRef(refreshMeta);
  refreshRef.current = refreshMeta;
  useEffect(() => {
    let timer: number | undefined;
    const onChanged = (e: Event) => {
      if ((e as CustomEvent<string>).detail !== pageId) return;
      // Several writes in a row (an agent setting three things) arrive as
      // several events; one fetch after the last is enough.
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void refreshRef.current(), 150);
    };
    window.addEventListener(PAGE_CHANGED, onChanged);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener(PAGE_CHANGED, onChanged);
    };
  }, [pageId]);

  // Tags: client-side clean (strip '#', dedupe) is cosmetic — the server
  // re-normalizes authoritatively on save.
  const commitTags = (next: string[]) => {
    const clean: string[] = [];
    const seen = new Set<string>();
    for (let t of next) {
      t = t.trim().replace(/^#/, '').replace(/\s+/g, '-');
      if (!t) continue;
      const k = t.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      clean.push(t);
    }
    setTags(clean);
    saveMeta({ tags: clean });
  };
  const addTag = (value?: string) => {
    const v = value ?? tagDraft;
    if (v.trim()) {
      commitTags([...tags, v]);
      setTagDraft('');
      setTagSuggestOpen(false);
      setTagSel(0);
    }
  };
  const removeTag = (t: string) => commitTags(tags.filter((x) => x !== t));

  // Every tag already in use is in the page metadata — no extra request needed
  // for this.
  const allTags = useMemo(() => collectTags(pagesById.values()), [pagesById]);
  const tagHits = useMemo(
    () => (tagSuggestOpen ? suggestTags(allTags, tagDraft, tags) : []),
    [tagSuggestOpen, allTags, tagDraft, tags],
  );

  const changeDescription = (v: string) => {
    setDescription(v);
    saveMeta({ description: v });
  };
  const removeDescription = () => {
    setShowDesc(false);
    changeDescription('');
  };

  const onImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      if (file.name.toLowerCase().endsWith('.zip')) {
        const r = await api.importZip(file);
        toast(
          t('Imported {pages}', { pages: plural(r.created, '{n} page', '{n} pages') }) +
            (r.skipped ? ', ' + t('{n} skipped', { n: r.skipped }) : ''),
        );
        onPagesChanged();
      } else {
        const text = await file.text();
        const r = await api.importMarkdown(null, '', text);
        toast(t('Page imported'));
        onPagesChanged();
        onNavigate(r.id);
      }
    } catch (err) {
      toast((err as Error).message || t('Import failed'));
    }
  };

  const setCoverValue = (value: string) => {
    setCover(value);
    setCoverMenuOpen(false);
    saveMeta({ cover: value });
  };

  const onCoverFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const url = await api.upload(file);
    setCoverValue(url);
  };

  const breadcrumbs = useMemo(() => {
    const chain: PageMeta[] = [];
    // Database rows are excluded from the tree map, so seed the chain from the
    // loaded page itself when it isn't in pagesById — otherwise a row would show
    // no breadcrumb at all.
    let cur: PageMeta | undefined = pagesById.get(pageId) ?? page;
    let guard = 0;
    while (cur && guard++ < 30) {
      chain.unshift(cur);
      cur = cur.parentId ? pagesById.get(cur.parentId) : undefined;
    }
    return chain;
  }, [pagesById, pageId, page]);

  return (
    <>
      <header className="topbar">
        <button className="menu-btn topbar-menu" title={t('Menu')} onClick={onMenu}>
          <Menu size={18} />
        </button>
        <nav className="breadcrumbs">
          {breadcrumbs.map((b, i) => (
            <span key={b.id} className="crumb-wrap">
              {i > 0 && <span className="crumb-sep">/</span>}
              <button className="crumb" onClick={() => onNavigate(b.id)}>
                {(() => {
                  const ic = b.id === pageId ? icon : b.icon;
                  const tt = (b.id === pageId ? title : b.title) || 'Untitled';
                  return (
                    <>
                      {ic && (
                        <>
                          <PageIcon icon={ic} size={13} />{' '}
                        </>
                      )}
                      {tt}
                    </>
                  );
                })()}
              </button>
            </span>
          ))}
        </nav>
        <div className="topbar-right">
          {/* Which agent says it is working here. Beside the human presence,
              because it answers the same question. */}
          <AgentPresence pageId={pageId} />
          {/* Who else is on the page right now. Presence was already being SENT
              (awareness) but shown nowhere — two people worked in the same
              document without either of them noticing. */}
          {peers.length > 0 && (
            <div className="presence" title={t('Also here: {names}').replace('{names}', peers.map((p) => p.name).join(', '))}>
              {peers.slice(0, 3).map((p, i) => (
                <span key={i} className="presence-dot" style={{ background: p.avatar ? 'transparent' : p.color }}>
                  {p.avatar ? <img src={p.avatar} alt="" /> : initials(p.name)}
                </span>
              ))}
              {peers.length > 3 && <span className="presence-dot more">+{peers.length - 3}</span>}
            </div>
          )}
          {/* One icon, marked active when the panel is open — the same shape
              the structure button has. The struck-through variant read as
              "comments are off" rather than "the panel is closed", which is a
              different and alarming thing to say about a page. */}
          {canComment && (
          <button
            className={'icon-btn topbar-wide-only' + (commentsOpen ? ' is-on' : '')}
            title={commentsOpen ? t('Hide comments') : t('Show comments')}
            onClick={() => onToggleComments(!commentsOpen)}
          >
            <MessageSquare size={17} />
            {openComments > 0 && <span className="badge-count">{openComments}</span>}
          </button>
          )}
          {pendingProposals > 0 && (
          <button
            className="icon-btn"
            title={plural(pendingProposals, '{n} proposed change awaiting review', '{n} proposed changes awaiting review', { n: pendingProposals })}
            onClick={() => setProposalsOpen(true)}
          >
            <GitCompare size={17} />
            <span className="badge-count">{pendingProposals}</span>
          </button>
          )}
          <NotificationBell onNavigate={onNavigate} />
          <button
            className={'icon-btn' + (structureOpen ? ' is-on' : '')}
            title={structureOpen ? t('Hide structure') : t('Show structure')}
            onClick={onToggleStructure}
          >
            <PanelRight size={17} />
          </button>
          <button
            className={'icon-btn' + (favorite ? ' active-star' : '')}
            title={favorite ? t('Remove from favorites') : t('Add to favorites')}
            onClick={() => onToggleFavorite(pageId)}
          >
            <Star size={17} fill={favorite ? 'currentColor' : 'none'} />
          </button>
          <button
            className={'icon-btn topbar-wide-only' + (visibility === 'private' ? ' active-star' : '')}
            title={visibility === 'private' ? t('Private (only you): click to share with the workspace') : t('Visible to the workspace: click to make it private')}
            onClick={togglePrivate}
          >
            {visibility === 'private' ? <Lock size={17} /> : <LockOpen size={17} />}
          </button>
          <div className="share-wrap" ref={shareWrapRef}>
            <button className={'icon-btn topbar-wide-only' + (isShared ? ' shared-active' : '')} title={isShared ? t('Shared') : t('Share to web (read-only link)')} onClick={openShare}>
              <Globe size={17} />
            </button>
            {shareOpen && (
              <div className="menu share-menu">
                {shareUrl ? (
                  <>
                    <div className="share-hint">{t('Anyone with this link can view this page (read-only).')}</div>
                    <input className="share-input" readOnly value={shareUrl} onFocus={(e) => e.currentTarget.select()} />
                  </>
                ) : isShared ? (
                  <div className="share-hint">
                    {t('This page is shared publicly. Its address was only shown when the link was made.')}
                  </div>
                ) : (
                  <div className="share-hint">{t('This page is not public. A link lets anyone who has it read the page.')}</div>
                )}
                {canEdit ? (
                  <>
                    <label className="share-expiry">
                      {t('Expires:')}
                      <select
                        className="prop-select"
                        value={shareExpiry}
                        onChange={(e) => setShareExpiry(Number(e.target.value))}
                      >
                        <option value={0}>{t('Never')}</option>
                        <option value={1}>{t('In 1 day')}</option>
                        <option value={7}>{t('In 7 days')}</option>
                        <option value={30}>{t('In 30 days')}</option>
                      </select>
                    </label>
                    {/* new-password: a browser must not fill the account's own
                        password in here. */}
                    <input
                      className="share-input"
                      type="password"
                      autoComplete="new-password"
                      placeholder={t('Password (optional)')}
                      value={sharePassword}
                      onChange={(e) => setSharePassword(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !imeComposing(e) && (!shareUrl || shareSettingsChanged)) {
                          e.preventDefault();
                          void createShare();
                        }
                      }}
                    />
                    {isShared && (!shareUrl || shareSettingsChanged) && (
                      <div className="share-hint">{t('A new link stops the old one from working.')}</div>
                    )}
                    <div className="share-actions">
                      {!isShared && (
                        <button className="btn-sm" disabled={shareBusy} onClick={() => void createShare()}>
                          {t('Create link')}
                        </button>
                      )}
                      {shareUrl && (
                        <button className="btn-sm" onClick={() => copyShare(shareUrl)}>
                          {t('Copy')}
                        </button>
                      )}
                      {isShared && (!shareUrl || shareSettingsChanged) && (
                        <button className="btn-sm" disabled={shareBusy} onClick={() => void createShare()}>
                          {t('New link')}
                        </button>
                      )}
                      {isShared && (
                        <button className="btn-sm danger" disabled={shareBusy} onClick={() => void stopShare()}>
                          {t('Stop sharing')}
                        </button>
                      )}
                    </div>
                  </>
                ) : (
                  <div className="share-hint">{t('Only people who can edit this page can share it or stop sharing it.')}</div>
                )}
              </div>
            )}
          </div>
          <div className="share-wrap" ref={overflowWrapRef}>
            <button
              className="icon-btn"
              title={t('More')}
              aria-label={t('More actions')}
              onClick={() => setOverflowOpen((o) => !o)}
            >
              <MoreHorizontal size={17} />
            </button>
            <input
              ref={importInput}
              type="file"
              accept=".md,.markdown,.zip"
              style={{ display: 'none' }}
              onChange={(e) => void onImportFile(e)}
            />
            {overflowOpen && (
              <div className="menu overflow-menu">
                {canEdit && !showDesc && !description && (
                  <button
                    className="menu-item"
                    onClick={() => {
                      setOverflowOpen(false);
                      setShowDesc(true);
                    }}
                  >
                    <AlignLeft size={15} /> {t('Add a description')}
                  </button>
                )}
                {canEdit && (showDesc || description) && (
                  <button
                    className="menu-item"
                    onClick={() => {
                      setOverflowOpen(false);
                      removeDescription();
                    }}
                  >
                    <AlignLeft size={15} /> {t('Remove description')}
                  </button>
                )}
                {canComment && (
                <button
                  className="menu-item"
                  onClick={() => {
                    setOverflowOpen(false);
                    // Always OPENS them — an entry that toggles would be a
                    // no-op half the time somebody reaches for it.
                    onToggleComments(true);
                  }}
                >
                  <MessageSquare size={15} /> {t('To the comments')}
                </button>
                )}
                <button
                  className="menu-item"
                  onClick={() => {
                    setOverflowOpen(false);
                    setHistoryOpen(true);
                  }}
                >
                  <History size={15} /> {t('Version history')}
                </button>
                <button
                  className="menu-item"
                  onClick={() => {
                    setOverflowOpen(false);
                    setProposalsOpen(true);
                  }}
                >
                  <FileText size={15} /> {t('Proposed revisions')}
                </button>
                <button
                  className="menu-item"
                  onClick={() => {
                    setOverflowOpen(false);
                    onOpenGraph(pageId);
                  }}
                >
                  <Workflow size={15} /> {t('See related graph')}
                </button>
                <button
                  className="menu-item"
                  onClick={() => {
                    setOverflowOpen(false);
                    onToggleSubscribe(pageId);
                  }}
                >
                  <Rss size={15} /> {subscribed ? t('Following — click to unfollow') : t('Follow this page')}
                </button>
                {/* On a phone the topbar keeps only the star, the panel and this
                    menu — six icons side by side made the head of the page look
                    busier than its content. The three that step aside come back
                    here, so nothing becomes unreachable. */}
                <div className="menu-sep narrow-only" />
                {canComment && (
                <button
                  className="menu-item narrow-only"
                  onClick={() => {
                    setOverflowOpen(false);
                    onToggleComments(!commentsOpen);
                  }}
                >
                  <MessageSquare size={15} />{' '}
                  {commentsOpen ? t('Hide comments') : t('Show comments')}
                </button>
                )}
                <button
                  className="menu-item narrow-only"
                  onClick={() => {
                    setOverflowOpen(false);
                    togglePrivate();
                  }}
                >
                  {visibility === 'private' ? <Lock size={15} /> : <LockOpen size={15} />}{' '}
                  {visibility === 'private' ? t('Make it visible to the workspace') : t('Make it private')}
                </button>
                <button
                  className="menu-item narrow-only"
                  onClick={() => {
                    setOverflowOpen(false);
                    openShare();
                  }}
                >
                  <Globe size={15} /> {t('Share to web (read-only link)')}
                </button>
                {canEdit && (
                  <button
                    className="menu-item"
                    onClick={() => {
                      importInput.current?.click();
                      setOverflowOpen(false);
                    }}
                  >
                    <Upload size={15} /> {t('Import (.md / .zip)')}
                  </button>
                )}
                <div className="menu-sep" />
                <div className="menu-label">{t('Export')}</div>
                <button
                  className="menu-item"
                  onClick={() => {
                    api.download(`/api/export/${pageId}`);
                    setOverflowOpen(false);
                  }}
                >
                  <FileText size={15} /> {t('Markdown (.md)')}
                </button>
                <button
                  className="menu-item"
                  onClick={() => {
                    api.download(`/api/export/${pageId}?format=html`);
                    setOverflowOpen(false);
                  }}
                >
                  <FileCode size={15} /> {t('Web page (.html)')}
                </button>
                <button
                  className="menu-item"
                  onClick={() => {
                    setOverflowOpen(false);
                    if (page.type !== 'doc') {
                      setTimeout(() => window.print(), 50);
                    } else {
                      // A clean standalone print/PDF view — works on mobile too,
                      // where window.print() is a no-op (share → save as PDF).
                      window.open(`/api/export/${pageId}?format=html&print=1`, '_blank');
                    }
                  }}
                >
                  <Printer size={15} /> {t('Print / as PDF')}
                </button>
                {canEdit && (
                  <button
                    className="menu-item danger"
                    onClick={() => {
                      setOverflowOpen(false);
                      onTrash(pageId);
                    }}
                  >
                    <Trash2 size={15} /> {t('Move to trash')}
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </header>
      {/* Everything below the topbar scrolls as ONE page (Notion-style): the
          cover, icon, title, tags and the content leave the screen together —
          only the slim topbar stays. Crucial on mobile, where a static header
          left just a tiny scrolling window. */}
      <div className={'page-body' + (cover ? ' has-cover' : '')} ref={bodyRef} data-page-id={pageId}>
      {cover && (
        <div className="page-cover" style={coverStyle(cover)}>
          <div className="page-cover-actions">
            <input
              ref={coverInput}
              type="file"
              accept="image/*"
              style={{ display: 'none' }}
              onChange={onCoverFile}
            />
            <button className="cover-btn" onClick={() => setCoverMenuOpen((o) => !o)}>
              {t('Change cover')}
            </button>
            <button className="cover-btn" onClick={() => setCoverValue('')}>
              {t('Remove')}
            </button>
            {coverMenuOpen && (
              <CoverMenu
                onGradient={setCoverValue}
                onUpload={() => coverInput.current?.click()}
                onClose={() => setCoverMenuOpen(false)}
              />
            )}
          </div>
        </div>
      )}
      {/* The icon row lives OUTSIDE .page-head so it can dock (sticky) on the
          collapsed cover strip while scrolling — the big emoji stays fully
          visible instead of sliding half-hidden under the banner. */}
      <div className={'page-icon-row' + (pageTypeSpec(page.type).wide ? ' page-icon-row--db' : '')}>
        {icon && (
          <button className="page-icon icon-trigger" onClick={() => setIconPickerOpen((o) => !o)}>
            <PageIcon icon={icon} size={54} />
          </button>
        )}
        {iconPickerOpen && (
          <IconPicker
            pageId={pageId}
            onPick={(e) => {
              setIcon(e);
              setIconPickerOpen(false);
              saveMeta({ icon: e });
            }}
            onRemove={() => {
              setIcon('');
              setIconPickerOpen(false);
              saveMeta({ icon: '' });
            }}
            onClose={() => setIconPickerOpen(false)}
          />
        )}
        {historyOpen && (
          <HistoryModal
            pageId={pageId}
            onClose={() => setHistoryOpen(false)}
            onRestored={onPagesChanged}
          />
        )}
        {proposalsOpen && (
          <ProposalReviewModal
            pageId={pageId}
            initialProposalId={initialProposalId}
            canonicalContent={page.content}
            canonicalTitle={page.title}
            canEdit={canEdit}
            onClose={() => setProposalsOpen(false)}
            onPublished={() => {
              onPagesChanged();
              onReload();
            }}
          />
        )}
      </div>
      <div className={'page-head' + (cover ? ' with-cover' : '') + (pageTypeSpec(page.type).wide ? ' page-head--db' : '')}>
        <textarea
          ref={titleRef}
          {...navItem('title', { keepTabOrder: true })}
          className="page-title"
          value={title}
          placeholder={t('Untitled')}
          rows={1}
          onChange={(e) => {
            setTitle(e.target.value);
            saveMeta({ title: e.target.value });
          }}
          onKeyDown={(e) => {
            // A title is a single line of text: Enter never inserts a newline
            // (it jumps into the body instead of breaking the title).
            if (e.key === 'Enter' && !imeComposing(e)) {
              e.preventDefault();
              // The region knows how to focus its own items, including the one
              // that wraps a ProseMirror rather than being an input.
              focusKey('content', 'body');
            }
          }}
        />
        {/* A permanently visible add row BELOW the title (rather than buttons
            hidden behind hover — unreachable on touch devices as soon as there
            was a cover). Shows only what is still missing: emoji, cover,
            description. */}
        {canEdit && (!icon || !cover || (!showDesc && !description)) && (
          <div className="head-adders">
            <input
              ref={coverInput}
              type="file"
              accept="image/*"
              style={{ display: 'none' }}
              onChange={onCoverFile}
            />
            {!icon && (
              <button className="add-btn" onClick={() => setIconPickerOpen((o) => !o)}>
                <Smile size={14} /> {t('Emoji')}
              </button>
            )}
            {!cover && (
              <button className="add-btn cover-trigger" onClick={() => setCoverMenuOpen((o) => !o)}>
                <ImageIcon size={14} /> {t('Cover')}
              </button>
            )}
            {!showDesc && !description && (
              <button className="add-btn" onClick={() => setShowDesc(true)}>
                <AlignLeft size={14} /> {t('Description')}
              </button>
            )}
            {/* Cover menu only here while NO cover exists — with one, the
                "Change cover" button top right renders it (W32c: two instances
                on the same state eat each other's clicks). */}
            {!cover && coverMenuOpen && (
              <CoverMenu
                onGradient={setCoverValue}
                onUpload={() => coverInput.current?.click()}
                onClose={() => setCoverMenuOpen(false)}
              />
            )}
          </div>
        )}
        {(showDesc || description) && (
          <div className="page-description">
            {canEdit ? (
              <textarea
                value={description}
                placeholder={t('Add a description…')}
                rows={1}
                autoFocus={showDesc && !description}
                onChange={(e) => {
                  changeDescription(e.target.value);
                  e.target.style.height = 'auto';
                  e.target.style.height = e.target.scrollHeight + 'px';
                }}
                onBlur={(e) => {
                  if (!e.target.value.trim()) setShowDesc(false);
                }}
                ref={(el) => {
                  if (el) {
                    el.style.height = 'auto';
                    el.style.height = el.scrollHeight + 'px';
                  }
                }}
              />
            ) : (
              <div>{description}</div>
            )}
          </div>
        )}
        {(canEdit || tags.length > 0) && (
          <div className="page-tags">
            {tags.map((t) => (
              <TagChip
                key={t}
                tag={t}
                colors={tagColors}
                canEdit={canEdit}
                onRemove={() => removeTag(t)}
                onSetColor={(c) => onSetTagColor(t, c)}
              />
            ))}
            {canEdit && (
              <span className="tag-input-wrap">
                <input
                  className="page-tag-input"
                  value={tagDraft}
                  placeholder={tags.length ? t('+ Tag') : t('+ Add a tag')}
                  onChange={(e) => {
                    setTagDraft(e.target.value);
                    setTagSuggestOpen(true);
                    setTagSel(0);
                  }}
                  onFocus={() => setTagSuggestOpen(true)}
                  onKeyDown={(e) => {
                    if (imeComposing(e)) return;
                    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                      if (!tagHits.length) return;
                      e.preventDefault();
                      const d = e.key === 'ArrowDown' ? 1 : -1;
                      setTagSel((i) => (i + d + tagHits.length) % tagHits.length);
                    } else if (e.key === 'Enter' || e.key === ',' || e.key === 'Tab') {
                      // A highlighted suggestion beats the raw text — otherwise
                      // Enter creates a duplicate after all.
                      const pick = tagSuggestOpen ? tagHits[tagSel] : undefined;
                      if (!pick && !tagDraft.trim()) return; // Tab darf normal weiterspringen
                      e.preventDefault();
                      addTag(pick?.tag);
                    } else if (e.key === 'Escape') {
                      setTagSuggestOpen(false);
                    } else if (e.key === 'Backspace' && !tagDraft && tags.length) {
                      removeTag(tags[tags.length - 1]);
                    }
                  }}
                  onBlur={() => {
                    // Clicks on a suggestion only fire after the blur.
                    setTimeout(() => {
                      setTagSuggestOpen(false);
                      addTag();
                    }, 120);
                  }}
                />
                {tagSuggestOpen && tagHits.length > 0 && (
                  <div className="tag-suggest">
                    {tagHits.map((s, i) => (
                      <button
                        key={s.tag}
                        type="button"
                        className={'tag-suggest-item' + (i === tagSel ? ' on' : '')}
                        onMouseDown={(e) => e.preventDefault()} // Blur zuvorkommen
                        onClick={() => addTag(s.tag)}
                      >
                        <span className={'tag-chip ' + tagColorClass(s.tag, tagColors)}>#{s.tag}</span>
                        <span className="tag-suggest-count">{s.count}</span>
                        {s.similar && <span className="tag-suggest-hint">{t('similar')}</span>}
                      </button>
                    ))}
                  </div>
                )}
              </span>
            )}
          </div>
        )}
        {page.parentId && pagesById.get(page.parentId)?.type === 'collection' && (
          <RowProperties
            pageId={pageId}
            parentId={page.parentId}
            initialProps={page.props}
            canEdit={canEdit}
            onNavigate={onNavigate}
          />
        )}
        {page.parentId && pagesById.get(page.parentId)?.type === 'collection' && (
          <EntityProfile pageId={pageId} onNavigate={onNavigate} />
        )}
      </div>
      {children}
      {/* The raw trail stays at the foot of the document. Comments moved to a
          panel beside it (CommentsPanel) because people WORK in them; the trail
          is read, rarely, when somebody doubts the written-up version — and
          under the account it supports is exactly where it belongs.

          Only for documents and rows: a database page carries its table down
          here, and anything below that is lost. */}
      {page.type === 'doc' && (
        <div className="trail-wrap">
          <NoteTrail pageId={pageId} canWrite={canEdit} />
        </div>
      )}
      </div>
    </>
  );
}

function CoverMenu({
  onGradient,
  onUpload,
  onClose,
}: {
  onGradient: (value: string) => void;
  onUpload: () => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as Element;
      // Ignore this menu's own triggers (they toggle it); a click on the icon
      // trigger correctly falls through and closes the cover menu.
      if (t.closest?.('.cover-trigger, .cover-btn')) return;
      if (ref.current && !ref.current.contains(t)) onClose();
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [onClose]);
  return (
    <div className="cover-menu" ref={ref}>
      <button className="cover-upload" onClick={onUpload}>
        <Upload size={15} /> {t('Upload image')}
      </button>
      <div className="cover-grid">
        {COVER_GRADIENTS.map((g) => (
          <button
            key={g}
            className="cover-swatch"
            style={{ background: g.slice('gradient:'.length) }}
            onClick={() => onGradient(g)}
          />
        ))}
      </div>
    </div>
  );
}

// ---- realtime block editor ----

interface CollabProps {
  page: Page;
  user: User;
  theme: 'light' | 'dark';
  canEdit: boolean;
  pagesById: Map<string, PageMeta>;
  tagColors: Record<string, string>;
  onNavigate: (id: string | null) => void;
  /** An embedded page opens beside what you are reading rather than instead of
   *  it — see the embed block in blocks.tsx. Travels as far as BlockContext,
   *  which is the only way a custom block can reach it. */
  onOpenInNewTab: (id: string) => void;
  onCreatePage: (parentId: string | null, type?: PageType) => void;
  onPagesChanged: () => void;
  onReset: () => void;
  /** The panel lists linked references too; the strip under the body stands in
   *  while it is closed, so the information is never in two places at once and
   *  never in none. */
  structureOpen: boolean;
  /** Selecting "Comment" in the formatting toolbar — opens the comments panel
   *  with this block preloaded as the target, instead of a comment landing on
   *  the page as a whole. Undefined (rather than the panel just not existing)
   *  when comments are off for this page, e.g. a database row. */
  onAddSectionComment?: (blockId: string, snippet: string) => void;
  /** Clicking a comment marker dot in the document — opens the panel and
   *  scrolls/highlights the comment(s) attached to that block. */
  onOpenCommentAt?: (blockId: string) => void;
  comments: Comment[];
  onCommentSelection: (anchor: CommentAnchor, blockId: string) => void;
  onCommentOpen: (id: string) => void;
  onAnchorStatuses: (statuses: Record<string, boolean>) => void;
}

function CollabEditor({ page, user, theme, canEdit, onReset, ...rest }: CollabProps) {
  const [ready, setReady] = useState(false);
  const [provider, setProvider] = useState<DworkspaceProvider | null>(null);
  const seedRef = useRef<unknown[] | null>(null);

  // The provider lives in the effect, not in the render. The earlier useMemo
  // approach broke twice over under StrictMode: the double render leaked one
  // ghost connection along with its presence (useRef is fresh on the second
  // pass, so the guard never saw anything), and the setup→cleanup→setup cycle
  // destroyed the committed provider for good — dev hung on a dead Y.Doc.
  // Here, setup→cleanup→setup simply produces a second provider.
  useEffect(() => {
    const p = new DworkspaceProvider(
      page.id,
      page.docGen ?? null,
      (isNew) => {
        // Seed a brand-new CRDT doc from the page's stored content once.
        if (isNew && Array.isArray(page.content) && page.content.length > 0) {
          seedRef.current = page.content;
        }
        setReady(true);
      },
      onReset,
    );

    // Presence means "is looking at this page right now": a tab in a hidden
    // window must not show up as a peer for hours. Doc sync stays connected;
    // only the awareness state is withdrawn. IMPORTANT: setLocalState, not
    // setLocalStateField — after setLocalState(null) the latter is a silent
    // no-op (y-protocols checks state !== null), and presence would never come
    // back after switching tabs.
    const applyPresence = () => {
      if (document.visibilityState === 'hidden') {
        p.awareness.setLocalState(null);
      } else {
        p.awareness.setLocalState({
          user: { name: user.name, color: user.color, avatar: user.avatar },
        });
      }
    };
    applyPresence(); // deckt auch den nie fokussierten Hintergrund-Tab ab (startet hidden)

    // Awareness has long known about the others — you just never saw them.
    // Here they are written into the presence store the header reads.
    const pushPeers = () => {
      const mine = p.awareness.clientID;
      const out: { name: string; color: string; avatar?: string }[] = [];
      p.awareness.getStates().forEach((state: Record<string, unknown>, id: number) => {
        if (id === mine) return;
        const u = state.user as { name?: string; color?: string; avatar?: string } | undefined;
        if (u?.name) out.push({ name: u.name, color: u.color || '#888', avatar: u.avatar });
      });
      setPeers(page.id, out);
    };
    p.awareness.on('change', pushPeers);
    pushPeers();

    document.addEventListener('visibilitychange', applyPresence);
    setProvider(p);
    return () => {
      document.removeEventListener('visibilitychange', applyPresence);
      clearPeers(page.id);
      setReady(false); // the next provider (StrictMode) gates itself again
      p.destroy();
    };
    // page.id is constant over the lifetime (key={currentId} remounts)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page.id]);

  if (!provider || !ready) return <div className="editor-loading" />;
  return (
    <BlockContent
      provider={provider}
      pageId={page.id}
      seed={seedRef.current}
      hadContent={Array.isArray(page.content) && page.content.length > 0}
      user={user}
      theme={theme}
      canEdit={canEdit}
      {...rest}
    />
  );
}

// A BlockNote document counts as "empty" when it's a single empty paragraph.
function isEffectivelyEmpty(doc: unknown[]): boolean {
  if (!Array.isArray(doc) || doc.length === 0) return true;
  if (doc.length > 1) return false;
  const b = doc[0] as { type?: string; content?: unknown[] };
  return b?.type === 'paragraph' && (!b.content || b.content.length === 0);
}

function BlockContent({
  provider,
  pageId,
  seed,
  hadContent,
  user,
  theme,
  canEdit,
  pagesById,
  tagColors,
  onNavigate,
  onOpenInNewTab,
  onCreatePage,
  onPagesChanged,
  structureOpen,
  onAddSectionComment,
  onOpenCommentAt,
  comments,
  onCommentSelection,
  onCommentOpen,
  onAnchorStatuses,
}: {
  provider: DworkspaceProvider;
  pageId: string;
  seed: unknown[] | null;
  hadContent: boolean;
  structureOpen: boolean;
  user: User;
  theme: 'light' | 'dark';
  canEdit: boolean;
  pagesById: Map<string, PageMeta>;
  tagColors: Record<string, string>;
  onNavigate: (id: string | null) => void;
  onOpenInNewTab: (id: string) => void;
  onCreatePage: (parentId: string | null, type?: PageType) => void;
  onPagesChanged: () => void;
  onAddSectionComment?: (blockId: string, snippet: string) => void;
  onOpenCommentAt?: (blockId: string) => void;
  comments: Comment[];
  onCommentSelection: (anchor: CommentAnchor, blockId: string) => void;
  onCommentOpen: (id: string) => void;
  onAnchorStatuses: (statuses: Record<string, boolean>) => void;
}) {
  // Read by the comment highlighting, which has to be in the editor from the
  // start: added later, it switched off undo (#145).
  const [commentsLive] = useState<InlineCommentsLive>(() => ({ provider, comments, onOpen: onCommentOpen }));
  const [commentsExtension] = useState(() => inlineCommentsExtension(commentsLive));
  const editor = useCreateBlockNote({
    schema: dworkspaceSchema,
    extensions: [commentsExtension],
    collaboration: {
      provider,
      fragment: provider.doc.getXmlFragment('blocknote'),
      user: { name: user.name, color: user.color },
    },
    // The page travels with the upload: it is what makes a dropped PDF
    // searchable (indexFileText) and what puts the file in the workspace's
    // file list. Without it a PDF added in the browser stayed invisible to
    // both, while the same PDF added by an agent did not — the MCP path has
    // always passed a page id.
    uploadFile: (file: File) => api.upload(file, pageId),
    // Column layout: edge-drop cursor + its dictionary entries.
    dictionary: blockNoteDictionaries[getLocale()] ?? coreEn,
  });
  useInlineComments(editor, commentsLive, provider, comments, onCommentOpen, onAnchorStatuses);

  // Ctrl+Enter, kept literal (not `mod`) on every platform — ⌘↩ already means
  // something to plenty of hands from other editors, and borrowing it here
  // would fight that. Ticks whatever checklist line the cursor is CURRENTLY
  // inside: BlockNote hands back the whole block, not the run of text under
  // the caret, so this works from anywhere on the line. With a range selected
  // across several lines, getSelection() answers instead of the cursor — every
  // checklist line it touches flips on its own, so a selection with two boxes
  // ticked and three not does not collapse into one state, it just keeps
  // flipping each. `when` limits it to the document actually holding focus —
  // the region has exactly one item ('body') below the title — and `run`
  // returns false when nothing in reach is a checklist line, so the chord
  // falls through untouched everywhere else.
  useShortcut({
    id: 'checkbox.toggle',
    keys: ['ctrl+enter'],
    scope: 'editor',
    whileTyping: true,
    when: () => canEdit && focusedKey('content') === 'body',
    label: () => t('Tick/untick the checkbox'),
    group: () => t('Page'),
    run: () => {
      const selection = editor.getSelection();
      const blocks = selection ? selection.blocks : [editor.getTextCursorPosition().block];
      let touched = false;
      for (const b of blocks) {
        if (b.type !== 'checkListItem') continue;
        editor.updateBlock(b, { props: { checked: !b.props.checked } } as never);
        touched = true;
      }
      if (!touched) return false;
    },
  });

  // Alt+↑/↓, not Mod+Shift+↑/↓ (BlockNote's own default for the same move —
  // still there underneath, just not what anyone's hand reaches for first).
  // moveBlocksUp/Down act on the selection when there is one and the cursor's
  // own block otherwise, so this needs no lookup of its own.
  useShortcut({
    id: 'block.moveUp',
    keys: ['alt+arrowup'],
    scope: 'editor',
    whileTyping: true,
    when: () => canEdit && focusedKey('content') === 'body',
    label: () => t('Move block up'),
    group: () => t('Page'),
    run: () => editor.moveBlocksUp(),
  });
  useShortcut({
    id: 'block.moveDown',
    keys: ['alt+arrowdown'],
    scope: 'editor',
    whileTyping: true,
    when: () => canEdit && focusedKey('content') === 'body',
    label: () => t('Move block down'),
    group: () => t('Page'),
    run: () => editor.moveBlocksDown(),
  });

  const [preview, setPreview] = useState<{ name: string; url: string } | null>(null);

  // Which blocks carry an open (unresolved) comment — so the document itself
  // can mark them, not just the panel's own list. Independent of whether the
  // panel is even open: someone reading with it closed should still be able
  // to see that a paragraph has something to say about it.
  const [commentedBlocks, setCommentedBlocks] = useState<Set<string>>(new Set());
  useEffect(() => {
    let alive = true;
    const load = () =>
      api
        .listComments(pageId)
        .then((list) => {
          if (!alive) return;
          // Only section comments mark the whole block. A comment anchored to a
          // selection already has its own highlight inside the text, and this
          // overlay would sit on top of it and swallow the click.
          const ids = new Set(list.filter((c) => !c.resolvedAt && c.blockId && !c.anchor).map((c) => c.blockId));
          setCommentedBlocks(ids);
        })
        .catch(() => {});
    load();
    // Fired by CommentsPanel whenever it adds, resolves or deletes a comment —
    // the one signal that this set might now be stale.
    window.addEventListener(COMMENTS_CHANGED, load);
    return () => {
      alive = false;
      window.removeEventListener(COMMENTS_CHANGED, load);
    };
  }, [pageId]);

  // Where to draw each commented block's marker — computed from the live DOM
  // rather than written into it. An earlier version set a data attribute
  // directly on BlockNote's own block element; that lost a straight fight
  // with ProseMirror, which rebuilds a node's DOM attributes from its own
  // model on view updates that are not content changes at all (a remote
  // collaborator's cursor merely passing through the block was enough) —
  // the attribute was gone again within milliseconds, often before it ever
  // painted. Reading the block's position is safe; writing into that tree is
  // not, so the marker itself is rendered by React in a separate overlay
  // (see .comment-marker-layer) positioned from these coordinates instead.
  const markerAnchorRef = useRef<HTMLDivElement>(null);
  const [markerPositions, setMarkerPositions] = useState<
    { id: string; top: number; left: number; width: number; height: number }[]
  >([]);
  useEffect(() => {
    const anchor = markerAnchorRef.current;
    if (!anchor) return;
    // editor.domElement is read FRESH on every call rather than captured
    // once — on a long or actively-synced document, BlockNote can replace
    // its own root/internal subtree wholesale (not just one block's node),
    // and a closed-over reference to the OLD root would go on measuring a
    // detached tree forever, silently frozen at whatever position the page
    // happened to have at the one moment this effect first ran.
    const recompute = () => {
      const root = editor.domElement;
      if (!root) return;
      const anchorRect = anchor.getBoundingClientRect();
      const next: { id: string; top: number; left: number; width: number; height: number }[] = [];
      commentedBlocks.forEach((id) => {
        const el = root.querySelector(`[data-id="${id}"]`);
        if (!el) return;
        const r = el.getBoundingClientRect();
        next.push({
          id,
          top: r.top - anchorRect.top,
          left: r.left - anchorRect.left,
          width: r.width,
          height: r.height,
        });
      });
      setMarkerPositions(next);
    };
    recompute();
    let raf = 0;
    const schedule = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(recompute);
    };
    // Watching document.body rather than editor.domElement, for the same
    // reason: the node we would have observed is exactly the one BlockNote
    // might discard. A body-level observer keeps working regardless of what
    // gets replaced underneath it.
    const observer = new MutationObserver(schedule);
    observer.observe(document.body, { childList: true, subtree: true });
    const unsub = editor.onChange?.(schedule);
    window.addEventListener('resize', schedule);
    // Web fonts finishing their swap reflow line-wraps after the first
    // paint — a real cause of exactly the "highlight misses part of the
    // text" report, since the rect was measured against the fallback font's
    // (shorter) wrapped height.
    document.fonts?.ready.then(schedule).catch(() => {});
    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
      window.removeEventListener('resize', schedule);
      if (typeof unsub === 'function') unsub();
    };
  }, [editor, commentedBlocks]);

  // Workspace members, for the "@" mention menu. Fetched once per workspace
  // (not per keystroke) and filtered client-side as the user types.
  const workspaceId = pagesById.get(pageId)?.workspaceId;
  const [members, setMembers] = useState<
    { userId: string; name: string; email: string; color: string; avatar: string }[]
  >([]);
  useEffect(() => {
    if (!workspaceId) return;
    let alive = true;
    api
      .listMembers(workspaceId)
      .then((m) => {
        if (alive) setMembers(m);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [workspaceId]);

  // Slash menu: default items + column layout + our custom blocks.
  const getSlashItems = async (query: string) => {
    const custom = [
      {
        title: t('Diagram'),
        subtext: t('A flow chart written as text'),
        aliases: ['diagram', 'diagramm', 'mermaid', 'flow', 'flussdiagramm', 'graph'], // i18n-ok: search aliases, deliberately multi
        group: editor.dictionary.slash_menu.table.group,
        icon: <Workflow size={18} />,
        onItemClick: () =>
          insertOrUpdateBlockForSlashMenu(editor, {
            type: 'mermaid',
            props: { code: 'graph TD\n  A[Start] --> B[Done]' },
          } as never),
      },
      {
        title: t('Columns'),
        subtext: t('Two blocks side by side'),
        aliases: ['columns', 'spalten', 'nebeneinander'], // i18n-ok: search aliases, deliberately multi
        group: editor.dictionary.slash_menu.paragraph.group,
        icon: <Columns2 size={18} />,
        // Inserted WITH its two children, because an empty columns block is a
        // control strip and nothing else — there would be no column to type in
        // and no obvious way to make one.
        onItemClick: () =>
          insertOrUpdateBlockForSlashMenu(editor, {
            type: 'columns',
            props: { count: 2 },
            children: [{ type: 'paragraph' }, { type: 'paragraph' }],
          } as never),
      },
      {
        title: t('Callout'),
        subtext: t('A highlighted note with an emoji'),
        aliases: ['callout', 'hinweis', 'info', 'warnung'], // i18n-ok: search aliases, deliberately multilingual so a German user can type it
        group: editor.dictionary.slash_menu.paragraph.group,
        icon: <span>💡</span>,
        onItemClick: () =>
          insertOrUpdateBlockForSlashMenu(editor, { type: 'callout' } as never),
      },
      {
        title: t('Bookmark / Embed'),
        subtext: t('A link card, or a YouTube/Vimeo player'),
        aliases: ['bookmark', 'embed', 'link', 'video', 'youtube'], // i18n-ok: search aliases, deliberately multilingual so a German user can type it
        group: 'Media',
        icon: <span>🔖</span>,
        onItemClick: () =>
          insertOrUpdateBlockForSlashMenu(editor, { type: 'bookmark' } as never),
      },
      {
        title: t('Embed a collection'),
        subtext: t('Show an existing collection inside the document'),
        aliases: ['datenbank', 'database', 'db', 'tabelle', 'board', 'kanban'], // i18n-ok: search aliases, deliberately multilingual so a German user can type it
        group: editor.dictionary.slash_menu.paragraph.group,
        icon: <span>▦</span>,
        onItemClick: () =>
          insertOrUpdateBlockForSlashMenu(editor, { type: 'database' } as never),
      },
      {
        title: t('Embed a page'),
        subtext: t("Show another page's content here, read-only"),
        aliases: ['embed', 'einbetten', 'transclude', 'transklusion', 'include', 'nhung'], // i18n-ok: search aliases, deliberately multilingual so a German user can type it
        group: editor.dictionary.slash_menu.paragraph.group,
        icon: <span>⧉</span>,
        onItemClick: () => insertOrUpdateBlockForSlashMenu(editor, { type: 'embed' } as never),
      },
      {
        title: t('Table of contents'),
        subtext: t('Auto-generated list of every heading'),
        aliases: ['toc', 'inhalt', 'inhaltsverzeichnis', 'outline'], // i18n-ok: search aliases, deliberately multilingual so a German user can type it
        group: editor.dictionary.slash_menu.paragraph.group,
        icon: <span>📑</span>,
        onItemClick: () => insertOrUpdateBlockForSlashMenu(editor, { type: 'toc' } as never),
      },
      {
        title: t('Page'),
        subtext: t('Create a subpage'),
        aliases: ['page', 'subpage', 'child', 'seite', 'unterseite', 'pagina'], // i18n-ok: multilingual search aliases
        group: editor.dictionary.slash_menu.paragraph.group,
        icon: <FilePlus2 size={18} />,
        onItemClick: () => onCreatePage(pageId),
      },
      {
        title: t('Sub-pages'),
        subtext: t('List of pages below this one'),
        aliases: ['subpages', 'unterseiten', 'children', 'sub-pages'], // i18n-ok: search aliases, deliberately multilingual so a German user can type it
        group: editor.dictionary.slash_menu.paragraph.group,
        icon: <span>📄</span>,
        onItemClick: () => insertOrUpdateBlockForSlashMenu(editor, { type: 'subpages' } as never),
      },
    ];
    const matches = filterSuggestionItems(
      [
        ...getDefaultReactSlashMenuItems(editor),
        ...custom,
      ],
      query,
    );
    // Exact title or alias first, then prefix, so "/page" picks "Page" over
    // "Embed a page". Stable sort keeps the original order within a rank.
    const q = query.trim().toLowerCase();
    if (q) {
      const rank = (item: (typeof matches)[number]) => {
        const title = item.title.toLowerCase();
        if (title === q || (item.aliases ?? []).some((a) => a.toLowerCase() === q)) return 0;
        if (title.startsWith(q)) return 1;
        return 2;
      };
      matches.sort((a, b) => rank(a) - rank(b));
    }
    // The menu keys headings by group. Repeated, non-adjacent groups create
    // duplicate React keys and leave stale headings behind when filtering.
    // Keep each group contiguous, with the first occurrence defining its order.
    const groups = new Map<string | undefined, typeof matches>();
    for (const item of matches) {
      const group = groups.get(item.group);
      if (group) group.push(item);
      else groups.set(item.group, [item]);
    }
    return [...groups.values()].flat();
  };

  // Page-link menu (shared by the "@" mention trigger and the "[[" wiki-link
  // trigger): existing pages plus a "create new page" action.
  const buildLinkItems = async (query: string) => {
    const q = query.toLowerCase();
    const matches = [...pagesById.values()]
      .filter((p) => !p.trashed && p.id !== provider.pageId)
      .filter((p) => (p.title || 'Untitled').toLowerCase().includes(q))
      .slice(0, 12);
    const items = matches.map((p) => ({
      title: p.title || 'Untitled',
      subtext: p.type === 'collection' ? 'Database' : 'Page',
      onItemClick: () =>
        editor.insertInlineContent([
          { type: 'pageLink', props: { pageId: p.id, label: p.title || 'Untitled' } },
          ' ',
        ]),
    }));
    if (query.trim()) {
      items.push({
        title: `Create "${query.trim()}"`,
        subtext: t('New page'),
        onItemClick: async () => {
          try {
            const created = await api.createPage(null, query.trim());
            onPagesChanged();
            editor.insertInlineContent([
              { type: 'pageLink', props: { pageId: created.id, label: created.title || query.trim() } },
              ' ',
            ]);
          } catch (e) {
            console.error('dworkspace: failed to create page from mention', e);
          }
        },
      });
    }
    return items;
  };

  // People, for the "@" trigger specifically — pages get their own trigger
  // ("[["), so this is the one place a person and a page can both turn up in
  // the same menu. People sort first: naming someone is usually why "@" was
  // typed at all.
  const buildPersonItems = (query: string) => {
    const q = query.toLowerCase();
    return members
      .filter((m) => m.name.toLowerCase().includes(q) || m.email.toLowerCase().includes(q))
      .slice(0, 8)
      .map((m) => ({
        title: m.name,
        subtext: m.email,
        icon: m.avatar ? (
          <img src={m.avatar} alt="" style={{ width: 18, height: 18, borderRadius: '50%' }} />
        ) : (
          <span
            style={{
              display: 'inline-flex',
              width: 18,
              height: 18,
              borderRadius: '50%',
              background: m.color || 'var(--accent)',
              color: '#fff',
              fontSize: 10,
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            {initials(m.name)}
          </span>
        ),
        onItemClick: () =>
          editor.insertInlineContent([
            { type: 'mention', props: { userId: m.userId, label: m.name, color: m.color } },
            ' ',
          ]),
      }));
  };

  const getMentionItems = async (query: string) => [
    ...buildPersonItems(query),
    ...(await buildLinkItems(query)),
  ];
  // Wiki-links: the trigger is "[", and BlockNote has no real concept of a
  // two-character one — passing it "[[" never fires on ordinary typing,
  // since its match compares the WHOLE trigger string against (n trailing
  // characters already in the doc) + (the character just typed), which is
  // always one character too long to equal an n-character trigger.
  //
  // So "[[" is two separate triggers of the same one-character kind. The
  // first opens a menu with an empty query; typing the second "[" re-matches
  // the same trigger, and BlockNote's reaction to a trigger firing while one
  // is already open is to close the old menu and start a completely fresh
  // one anchored right after this new "[" — it does not extend the query
  // with the character, so the menu's query is only ever what comes after
  // the LAST "[" typed. Selecting an item then deletes just that: the second
  // "[" and the query text, leaving the first "[" sitting untouched right
  // before wherever the item's own onItemClick inserts things.
  //
  // Deleting it here — once, before the item does its own thing — is
  // cheaper than fighting the plugin for a query that spans both brackets.
  const getWikiItems = async (raw: string) => {
    const items = await buildLinkItems(raw);
    return items.map((item) => ({
      ...item,
      onItemClick: () => {
        editor.transact((tr) => {
          const pos = tr.selection.from;
          if (pos > 0 && tr.doc.textBetween(pos - 1, pos) === '[') tr.delete(pos - 1, pos);
        });
        item.onItemClick();
      },
    }));
  };

  // Seed initial content into an empty shared doc exactly once. If seeding
  // throws (e.g. a block shape BlockNote rejects), we must NOT enter the
  // materialize path, or the debounced write would persist an empty document
  // over the real stored content.
  const seededRef = useRef(false);
  const seedFailed = useRef(false);
  useEffect(() => {
    if (seededRef.current || !seed || seed.length === 0) return;
    seededRef.current = true;
    const frag = provider.doc.getXmlFragment('blocknote');
    if (frag.length === 0) {
      try {
        editor.replaceBlocks(editor.document, seed as never);
      } catch (e) {
        seedFailed.current = true;
        console.error('dworkspace: failed to seed page content', e);
      }
    }
  }, [editor, provider, seed]);

  // Persist a materialized copy to pages.content so search, export, backlinks
  // and the Markdown/MCP API see current text. Debounced; skips the CRDT reset.
  const matTimer = useRef<number | undefined>(undefined);
  const dirty = useRef(false);
  useEffect(() => {
    const flush = (keepalive: boolean) => {
      if (seedFailed.current || !dirty.current) return;
      // The document was replaced from outside the editor (an agent's rewrite,
      // a restore, an import): this copy is of the old one. The 4001 that says
      // so is also what unmounts us, so this is the flush that used to put the
      // old text back over the new (#79). Named by its generation, the server
      // refuses it and keeps it in the page history; a server that sends no
      // generation would write it, so then it is dropped.
      if (provider.replacedDoc && provider.gen === null) {
        dirty.current = false;
        return;
      }
      const doc = editor.document;
      // Guard against clobbering stored content with an accidentally-empty doc.
      if (hadContent && isEffectivelyEmpty(doc)) return;
      dirty.current = false;
      // Named so the server can refuse a copy of a replaced document even when
      // the 4001 never reached this tab (server/docgen.go).
      const opts = { materialize: true, gen: provider.gen, replaced: provider.replacedDoc };
      if (keepalive) {
        // Unmount (e.g. following a link chip): a normal fetch would be
        // cancelled, so use keepalive to guarantee the write — otherwise the
        // just-inserted @-mention's backlink would never be recorded.
        void fetch(`/api/pages/${provider.pageId}${materializeQuery(opts)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: doc }),
          keepalive: true,
        });
      } else {
        api.updatePage(provider.pageId, { content: doc }, opts).catch((e: unknown) => {
          if (e instanceof ApiError && e.code === 'doc_replaced') {
            // Replaced while our socket was down: reload onto the new document.
            provider.replaced();
            return;
          }
          dirty.current = true; // retry on next change / unmount flush
          toast(t('Page content not saved'));
        });
      }
    };
    const persist = () => {
      dirty.current = true;
      window.clearTimeout(matTimer.current);
      matTimer.current = window.setTimeout(() => flush(false), 1500);
    };
    const unsub = editor.onChange?.(persist);
    return () => {
      window.clearTimeout(matTimer.current);
      flush(true); // flush any pending edit before this editor unmounts
      if (typeof unsub === 'function') unsub();
    };
  }, [editor, provider, hadContent]);

  // A file block otherwise goes straight to the download folder — you cannot
  // glance at an attachment without leaving Dworkspace and coming back. Catching the
  // click in the CAPTURE phase is what makes this work without touching
  // BlockNote's own file block: React registers capture listeners on its root
  // container, so this runs before the event ever reaches the block's own
  // handler, and stopPropagation keeps the download from firing underneath the
  // viewer. Anything we do not preview is simply left alone.
  const onFileClick = (e: React.MouseEvent) => {
    const target = e.target as HTMLElement;
    if (!target.closest('.bn-file-name-with-icon')) return;
    const id = target.closest('[data-id]')?.getAttribute('data-id');
    if (!id) return;
    const props = editor.getBlock(id)?.props as { url?: string; name?: string } | undefined;
    const url = props?.url;
    if (!url || !isPreviewable(url)) return;
    e.preventDefault();
    e.stopPropagation();
    setPreview({ name: props.name || url.split('/').pop() || url, url });
  };

  // Dropping a file from outside the browser. BlockNote handles a drop that
  // lands on the text; this covers the rest of the page, which is most of the
  // area somebody aims at — and where the browser's default is to navigate to
  // the file and throw the application away. See dropFiles.ts.
  const [dropping, setDropping] = useState(false);
  const dragDepth = useRef(0);
  const scrollRef = useRef<HTMLDivElement>(null);

  const onDragEnter = (e: React.DragEvent) => {
    if (!canEdit || !carriesExternalFiles(e.dataTransfer)) return;
    // dragenter/dragleave fire for every child element the pointer crosses, so
    // a plain boolean flickers the overlay away over every block. Counting
    // enter against leave is the standard fix and the only one that survives
    // nested content.
    dragDepth.current += 1;
    setDropping(true);
  };
  const onDragLeave = (e: React.DragEvent) => {
    if (!canEdit || !carriesExternalFiles(e.dataTransfer)) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDropping(false);
  };
  const onDragOver = (e: React.DragEvent) => {
    if (!canEdit || !carriesExternalFiles(e.dataTransfer)) return;
    // Without this the drop event never fires at all — the browser only asks
    // "may I drop here?" once per dragover, and silence means no.
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };
  const onDrop = async (e: React.DragEvent) => {
    if (!canEdit || !carriesExternalFiles(e.dataTransfer)) return;
    dragDepth.current = 0;
    setDropping(false);
    // A drop that landed on the text belongs to BlockNote: it knows WHERE
    // between the blocks the pointer was, which is the whole reason to drop
    // there rather than at the end. Doing it here as well would insert twice.
    if ((e.target as Element)?.closest?.('.bn-editor')) return;
    e.preventDefault();
    const files = Array.from(e.dataTransfer.files || []);
    if (!files.length) return;
    // One at a time on purpose. Uploads are size-capped and the server sizes
    // PDF extraction to the memory it believes it has; ten at once from a
    // folder drag is the shape that took an instance down once already.
    //
    // A failure does not stop the rest — dropping five and getting four plus a
    // named failure beats getting nothing.
    let added = 0;
    for (const file of files) {
      try {
        const url = await api.upload(file, pageId);
        // Appended at the end: a drop outside the text names no position.
        editor.insertBlocks(
          [{ type: blockTypeFor(file), props: { url, name: file.name } } as never],
          editor.document[editor.document.length - 1],
          'after',
        );
        added++;
      } catch (err) {
        toast((err as Error).message || t('“{name}” was not uploaded', { name: file.name }));
      }
    }
    if (added > 1) toast(plural(added, '{n} file added', '{n} files added'));
  };

  const handlers = useRef({ enter: onDragEnter, leave: onDragLeave, over: onDragOver, drop: onDrop });
  handlers.current = { enter: onDragEnter, leave: onDragLeave, over: onDragOver, drop: onDrop };

  // Registered on the scroller that holds cover, title, tags AND content, not
  // just on the text area — dropping onto the title is a perfectly ordinary aim
  // and it is a strip this component does not render. Native listeners rather
  // than JSX props because that element belongs to PageHeader; the listeners
  // live exactly as long as a DOCUMENT editor is mounted, so a collection page
  // (whose body is a table) never grows a drop zone that would mean nothing.
  useEffect(() => {
    const zone = scrollRef.current?.closest('.page-body');
    if (!zone) return;
    const enter = (e: Event) => handlers.current.enter(e as unknown as React.DragEvent);
    const leave = (e: Event) => handlers.current.leave(e as unknown as React.DragEvent);
    const over = (e: Event) => handlers.current.over(e as unknown as React.DragEvent);
    const drop = (e: Event) => void handlers.current.drop(e as unknown as React.DragEvent);
    zone.addEventListener('dragenter', enter);
    zone.addEventListener('dragleave', leave);
    zone.addEventListener('dragover', over);
    zone.addEventListener('drop', drop);
    return () => {
      zone.removeEventListener('dragenter', enter);
      zone.removeEventListener('dragleave', leave);
      zone.removeEventListener('dragover', over);
      zone.removeEventListener('drop', drop);
      zone.classList.remove('is-dropping');
    };
    // Registered ONCE, reading the current handlers out of a ref. Re-binding on
    // every render would swap the pair out MID-DRAG — between the dragenter
    // that shows the overlay and the dragover that accepts the drop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The outline sits on an element this component does not render, so it is set
  // rather than expressed in JSX.
  useEffect(() => {
    scrollRef.current?.closest('.page-body')?.classList.toggle('is-dropping', dropping);
  }, [dropping]);

  // BlockNote mounts `formattingToolbar` as a component TYPE, so its identity
  // must stay stable: a fresh arrow on every render would unmount and remount the
  // whole toolbar (detaching the comment button) on each parent render. The
  // callbacks are read through a ref so the toolbar still calls the latest ones.
  const latestCommentCallbacks = useRef({ onCommentSelection, onAddSectionComment });
  latestCommentCallbacks.current = { onCommentSelection, onAddSectionComment };
  const canAddSectionComment = !!onAddSectionComment;
  const formattingToolbar = useCallback(
    () => (
      <InlineCommentToolbar
        editor={editor}
        provider={provider}
        onSelect={(anchor, blockId) => latestCommentCallbacks.current.onCommentSelection(anchor, blockId)}
        sectionButton={
          <CommentFormattingToolbar
            onAddSectionComment={
              canAddSectionComment
                ? (blockId, snippet) => latestCommentCallbacks.current.onAddSectionComment?.(blockId, snippet)
                : undefined
            }
          />
        }
      />
    ),
    [editor, provider, canAddSectionComment],
  );

  return (
    <div className="editor-scroll" ref={scrollRef} {...navItem('body', { keepTabOrder: true })}>
      {dropping && (
        <div className="drop-hint" aria-hidden>
          <FilePlus2 size={18} />
          {t('Drop to add to this page')}
        </div>
      )}
      <div className="editor-inner" onClickCapture={onFileClick} onKeyDown={keepTabInText}>
        {/* The database block renders inside the editor and would otherwise
            not reach the page list, the tag colours or navigation. */}
        <div className="comment-marker-anchor" ref={markerAnchorRef}>
        <BlockContext.Provider
          value={{ pagesById, tagColors, onNavigate, onOpenInNewTab, onPagesChanged, pageId: provider.pageId }}
        >
        {/* The page being read counts as an ancestor of everything in it, so a
            page that embeds ITSELF is caught at the first hop rather than after
            drawing one copy of itself. */}
        <EmbedDepthContext.Provider value={{ depth: 0, ancestors: [pageId] }}>
        <BlockNoteView editor={editor} theme={theme} editable={canEdit} slashMenu={false} formattingToolbar={false}>
          <SuggestionMenuController triggerCharacter="/" getItems={getSlashItems} />
          <SuggestionMenuController
            triggerCharacter="@"
            getItems={getMentionItems}
          />
          <SuggestionMenuController
            triggerCharacter="["
            getItems={getWikiItems}
          />
          <FormattingToolbarController
            formattingToolbar={formattingToolbar}
          />
        </BlockNoteView>
        <AutomaticSubpages editor={editor} />
        </EmbedDepthContext.Provider>
        </BlockContext.Provider>
        {/* Comment markers as a separate, React-owned overlay rather than
            attributes written onto BlockNote's own DOM nodes — ProseMirror
            rebuilds a block's attributes from its own model on view updates
            that are not content changes at all (a remote collaborator's
            cursor moving through the block is enough), which was silently
            wiping a directly-written attribute within milliseconds of it
            being set. Reading positions is safe; writing into that tree is
            not. */}
        <div className="comment-marker-layer">
          {markerPositions.map((m) => (
            <button
              key={'hl' + m.id}
              type="button"
              className="comment-marker-highlight"
              style={{ top: m.top, left: m.left, width: m.width, height: m.height }}
              title={t('This section has a comment')}
              onClick={() => onOpenCommentAt?.(m.id)}
            />
          ))}
          {markerPositions.map((m) => (
            <button
              key={m.id}
              type="button"
              className="comment-marker-dot"
              style={{ top: m.top }}
              title={t('This section has a comment')}
              onClick={() => onOpenCommentAt?.(m.id)}
            >
              💬
            </button>
          ))}
        </div>
        </div>
        {!structureOpen && (
          <Backlinks pageId={provider.pageId} pagesById={pagesById} onNavigate={onNavigate} />
        )}
      </div>
      {preview && (
        <FilePreview name={preview.name} url={preview.url} onClose={() => setPreview(null)} />
      )}
    </div>
  );
}

/** Tab indents a block and Shift+Tab lifts it. Where neither is possible (the
 *  first block has nothing to go under, a top-level block nothing to leave)
 *  BlockNote lets the key through, although its own comment says it means to
 *  keep it, and the browser moved the focus out of the text: on the first line
 *  Tab landed in whatever came next on the page (#144). This runs after the
 *  editor has had its turn, so a handled Tab arrives here already prevented.
 *  With text selected the key is left alone, because then it leads into the
 *  formatting toolbar; in a field inside a block (a diagram's source) it keeps
 *  its ordinary meaning. */
function keepTabInText(e: React.KeyboardEvent) {
  if (e.key !== 'Tab' || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
  const target = e.target as HTMLElement;
  if (!target.isContentEditable || target.closest('input, textarea, select')) return;
  const selection = window.getSelection();
  if (selection && !selection.isCollapsed) return;
  e.preventDefault();
}

// "Linked references" — other pages that @-mention this one.
function Backlinks({
  pageId,
  pagesById,
  onNavigate,
}: {
  pageId: string;
  pagesById: Map<string, PageMeta>;
  onNavigate: (id: string | null) => void;
}) {
  const [links, setLinks] = useState<Backlink[]>([]);
  // Refetch when the page changes or the page list updates — App rebuilds the
  // pagesById map on every reload, so depending on its identity catches new
  // links from tree changes (size-only deps would miss same-count updates).
  useEffect(() => {
    let alive = true;
    api
      .backlinks(pageId)
      .then((l) => alive && setLinks(l))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [pageId, pagesById]);

  if (links.length === 0) return null;
  return (
    <div className="backlinks">
      {/* Same glyphs as the structure panel: this strip and the panel's
          "Linked from" show the same thing in two places, so they must not
          look like two different features. */}
      <div className="backlinks-head">
        <Link2 size={14} /> {t('Linked from')} · {links.length}
      </div>
      {links.map((l) => (
        <button key={l.id} className="backlink-item" onClick={() => onNavigate(l.id)}>
          <span className="tree-icon"><PageIcon icon={l.icon} size={14} fallback={<FileText size={14} />} /></span>
          {l.title || 'Untitled'}
        </button>
      ))}
    </div>
  );
}
