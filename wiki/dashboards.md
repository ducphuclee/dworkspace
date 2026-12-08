# Dashboards

A dashboard is a page whose body is a grid of **widgets**. Each widget asks one
[collection](collections.md) a question (how many rows, the sum of a number, a
count per option, a table of rows) and draws the answer. A dashboard stores only
its configuration: which widgets, where they sit, and what each one asks. It
never stores a copy of the data. Every number is computed when someone opens the
page, for the person looking, and nothing is cached.

![A dashboard: two counts, a bar chart by status, a donut chart by area and a table of the latest rows, all computed live from one collection.](img/dashboard.png)

## Creating one

- The **＋** beside **Documents** in the sidebar offers **Page** or **Dashboard**.
- The **＋** on a sidebar tree item offers **Page**, **Collection** or **Dashboard**.
  A dashboard made this way is filed as a sub-page of that item.

A new dashboard has no widgets. It says *Show numbers from your collections
here.* To someone who may edit it, the empty state also offers suggestions and
an **Add widget** button. If the workspace has no collection yet, it says
*Create a collection first, then add widgets that count and chart its rows.*

The suggestions are one-click widgets built from the first two collections in
the workspace: **Count** the collection's rows, and the collection **by** its
first select property. Each is added and saved at once.

## Widgets

There are six widget types. Default sizes are in columns × rows.

| Type | Draws | Needs | Default size |
| --- | --- | --- | --- |
| `metric` | one number: the count of matching rows, or a sum, average, minimum or maximum | a source collection; a number property for anything but count | 3 × 2 |
| `bar` | one bar per bucket | a source and a **group by** property | 6 × 4 |
| `line` | the same buckets as `bar`, drawn as a line | a source and a **group by** property | 6 × 4 |
| `pie` | one slice per bucket, drawn as a donut with a legend | a source and a **group by** property | 4 × 4 |
| `table` | the first rows of the collection, with the columns you choose; clicking a row opens it | a source | 6 × 4 |
| `text` | plain text you type into the widget | nothing; a text widget has no source | 4 × 2 |

A widget's **title** defaults to its type's name (*Metric*, *Bar chart*,
*Line chart*, *Pie chart*, *Table*, *Text*) when left empty.

Widgets show a few states in words rather than in pictures:

- A bucket with no value is grey and labelled *No value*. A checkbox bucket is
  *Yes* or *No*.
- A chart with no buckets says *No data*. A table with no rows says *No data*.
- A chart with more buckets than its limit says *Showing the first N*.
- A metric whose aggregate has nothing to work on (an average over no numbers)
  shows **—**.
- A metric that is not a count adds a caption with the number of rows it was
  computed from, for example *3 rows*.
- A count adds *of N*, the number of rows in the collection without any filter,
  and the share of those rows that match, for example *of 42 · 40%*. With a
  filter, the filter follows in words, for example *of 42 · 40% · Status is not
  Done*. A thin bar under the number shows the same share.
- A metric one grid row high shows its title and value on one line, with no bar.

## Asking a collection

Each widget except `text` has one **query**. The editor writes it for you; the
fields below are what it writes.

### Aggregate

| Aggregate | Result |
| --- | --- |
| `count` | the number of rows that match. Needs no property. |
| `sum`, `avg`, `min`, `max` | the sum, average, smallest or largest value of one **number** property |

A row whose property is empty, or holds something other than a number, is
**skipped** by `sum`, `avg`, `min` and `max`. It is not counted as zero. `count`
still counts such a row, because it matches the filters.

### Group by

Bar, line and pie widgets split the matching rows into **buckets**, one per
distinct value. The property to group by can be one of these types: `select`,
`multiselect`, `person`, `checkbox`, `text`, `url`, `date`, `number`. A
computed property cannot be grouped by (see below).

- **select, text, url, number:** a bucket is the stored value. Rows with no
  value share the bucket *No value*.
- **checkbox:** two buckets, *Yes* and *No*.
- **date:** buckets by **day** (the default), **month** or **year**. The editor
  shows *Day*, *Month* and *Year* only when the group-by property is a date. A row
  with no date is in the *No value* bucket.
- **multiselect and person:** a row is counted once in **each** value it holds,
  so the buckets can add up to more than the number of matching rows. A row whose
  list is empty is in no bucket at all.

**Sort** orders the buckets: *Default*, *Largest first*, *Smallest first*,
*A → Z* or *Z → A*. The default is largest first, with ties in key order. A date
grouping defaults to *A → Z*, so the months run in order. Buckets with no value
sort last when sorting by value.

**Hide empty values** leaves the *No value* bucket out of a chart. It is applied
before the limit, so the limit counts only real buckets. A chart you add from the
editor starts with it on. A chart created through the API keeps it off unless
`hideEmpty` is set.

**Limit** is the number of buckets a chart shows. The default is 20 and the
maximum is 50. When there are more, the chart says so.

A chart lays its bars out **horizontally** when there are more than six, or when
a label would not fit a vertical bar. Labels are then never cut mid-word. A pie
legend shows each value and its share, for example *12 · 40%*.

### Filters

A widget takes the same conditions as a [view](views.md#filters). The editor adds
flat filters: each one is a property, a condition and a value, and every flat
filter must match. The conditions the editor offers are *is*, *is not*,
*contains*, *greater than*, *less than*, *is empty* and *is not empty*. A select
property offers its options as the value, and a checkbox offers *Checked* or
*Unchecked*. This is the same filter control a [collection view](views.md#filters)
uses, so its property and value pickers search as you type. The short list of
conditions does not.

Through the API a widget can also have **filter groups**. A row matches when it
satisfies every condition in at least one group. Date conditions that name a
relative day are resolved against the viewer's own day, when the query runs.

The widget's settings, and the dashboard's export, state the filters in words
with the names of the properties and collections, rather than with their ids.

### Table columns and sort

A table widget shows the properties you pick under **Columns**, up to 12. Drag
them to reorder. Search finds a property by name while you choose.

A table can be sorted by one property, ascending or descending, from **More
options**. Properties that are computed or linked cannot be sorted by: formula,
rollup, relation, backrelation, checklist and last activity. Empty values sort
last in both directions, as they do in collection views and `query_rows`. The
API accepts `"<property id>:asc"` or `"<property id>:desc"`.

### Computed properties

Properties of type `formula`, `rollup`, `relation`, `backrelation`, `checklist`
and `lastActivity` cannot be aggregated or grouped yet. A widget that asks for one
answers with the error *invalid* and a sentence saying why.

## Who sees which numbers

Being able to read a dashboard does not mean being able to read everything it
shows. Each widget is computed with **the viewer's own permissions**:

- A viewer sees the rows of the source collection that they could see in a view.
  Other people's private rows are left out in the same way, and nothing says so.
  See [Views](views.md#what-a-view-leaves-out-without-saying-so).
- A source that is in another workspace, is in the trash, no longer exists, is not
  a collection, or is not readable by the viewer gives the same answer every time.
  The widget says **No access to this data, or it no longer exists.** A viewer
  cannot tell a missing collection from one they may not read.

**Editing** needs the same permission as writing to the page. A viewer sees the
grid and no **Edit** button.

**Adding a source** needs the person saving to be able to read that collection.
The editor offers only collections in the dashboard's own workspace that are not
in the trash and are not templates. The server refuses a new source the saver
cannot read, with the code `dashboard_source`. A source that is already on the
dashboard stays, even if the person saving cannot read it. Someone else may have
put it there.

## Layout

The grid has **12 columns** and rows of **72 px**, with 12 px gaps. Each widget
sits where you put it: a column, a row, and a size in columns and rows. Widgets
may sit side by side with a gap between them, but never on top of each other.
After every change the widgets settle upward, so no widget floats above free
space. A widget added through MCP without a position goes to the first free
spot at the bottom. A dashboard saved before positions existed keeps its look:
its widgets are placed once, in their old order, and saved with positions the
first time you edit it.

### Editing the dashboard

Press **Edit** in the toolbar, under the title. The toolbar then reads
**Editing**, with a line that says *Drag a widget by its title to move it, drag
its corner to resize.* and **Done** as the primary button. The canvas shows a
faint dot grid.

In edit mode, on each widget:

- **Move:** drag it by its title. The widget floats under the pointer, a dashed
  outline the size of the widget shows where it will land, and the other widgets
  make way as you go. Drop it to place it.
  Near the top or bottom edge of the window the page scrolls, so a widget can
  be moved to a place that is not on screen yet.
- **Resize:** drag its bottom-right corner. A badge shows the size as
  *columns × rows* while you drag, in whole columns and rows, from 1 to 12 each.
  It shows the size the widget is stored with.
- **Options:** the **⋯** button on the widget, shown on hover, offers **Edit**,
  **Duplicate** and **Delete**. Duplicate copies the widget, its title getting
  *(copy)* after it. Delete asks *Delete this widget?* first.
- **Settings:** clicking the widget, or choosing **Edit**, opens its panel (below).

The last cell is a dashed **Add widget** tile. It appends a Metric widget and
opens its panel, where you can change the type.

A widget can also be used from the keyboard. Tab to a widget, then:

| Key | Does |
| --- | --- |
| Alt + ← / → / ↑ / ↓ | moves the widget one cell in that direction |
| Alt + Shift + ← / → / ↑ / ↓ | makes it narrower, wider, shorter or taller by one |
| Enter | opens its panel |
| Delete or Backspace | asks *Delete this widget?*, then removes it |

A screen reader announces the new column and row after a move, or the new size
after a resize.

Changes save about 0.6 seconds after the last one. **Done** saves anything still
pending, then reloads the dashboard as the server kept it.

Below 720 px the grid has one column. Widgets are listed in reading order (row,
then column), each at the full width and its own height. Dragging and resizing
are off there, and the **Edit** button still opens the panel for each widget.

### The widget panel

A widget's settings open in a panel on the right, 400 px wide, or full screen
below 640 px. It is not a modal, so the widget being edited stays on the page,
outlined in accent. The widget redraws from real rows as you change a setting.

The fields come in the order a person asks the question. Fields that do not apply
to the type are not shown.

1. **Type:** six icon tiles. Changing the type keeps the widget's collection.
2. **Title**, or **Text** for a text widget. A text widget has no other fields.
3. **Data from:** a searchable list of the workspace's collections.
4. **Show:** *Count rows*, or *Sum of*, *Average of*, *Minimum of* or *Maximum of*
   and a number property. Metrics and charts only.
5. **Group by:** charts only. A date property adds *Day*, *Month* and *Year*.
6. **Columns:** tables only.
7. **Filter:** the same control as a collection view. A line says *All rows are
   counted.* or *All rows are listed.* when there are none.
8. **More options**, collapsed: **Sort**, **Hide empty values** (charts), **Limit**,
   and **Any of these groups**. A table also has a **Direction** choice and a
   sort by property.

A new chart starts with empty values hidden. A problem line above the footer says
what is missing, for example *Choose a property to group by.*, and **Done** stays
disabled until it is fixed.

**Cancel** restores the widget as it was when the panel opened. **Done** keeps
the changes. **Esc** is Cancel, unless a picker is open, in which case Esc closes
the picker only.

## Live updates

A dashboard keeps its numbers current without a reload.

- When the rows of a collection change, the widgets that read that collection
  are recomputed. Several changes in quick succession are combined: the widgets
  are recomputed once, 500 ms after the last change.
- When a dashboard's configuration changes, for example when someone else saves
  it, the open page reloads it. It does not do so while you are editing, or while
  one of your own saves is still pending.
- All widgets are recomputed when the live connection to the server reconnects.
- All widgets are recomputed every 60 seconds while the tab is visible. Events
  can be missed, and this catches up.

While a widget recomputes, its previous number stays on screen. A failed query
shows *Could not load.* in that widget only.

## Tables on a dashboard

A table widget is a compact list: rows 32 px high, the title column taking up to
40% of the width, and the other columns sharing the rest. Dates are shown as
days. Each cell is cut short with its full text in a tooltip. The footer says how
many rows are shown out of the total, for example *10 of 42*.

Outside edit mode, the whole row opens its page. It is also reached with Tab and
opened with Enter. In edit mode, rows are plain text, so a click selects the
widget instead.

## Copying, templates, export and trash

**Duplicate** copies a dashboard with its configuration. If the collection a
widget reads is duplicated in the same action, the copied widget reads the copy.
If it is not, the copied widget keeps reading the original. Templates and the
API's duplicate call go through the same copy.

**Export and import** of a workspace carry each dashboard's configuration:
layout, widgets, variables and configuration version. On import, a widget's
source is re-pointed at the imported collection. A source that is not in the
archive shows *No access to this data, or it no longer exists.* for that widget.
The dashboard can also be written out as readable Markdown: each widget with its
query in words, such as *Filters, all of: Status is not Done*, and the answer
computed at the time.

**Blueprints** keep only databases, with their schemas and views. Rows and
documents are dropped, and so are dashboards. A blueprint does not carry a
dashboard. See [Templates and blueprints](templates.md).

**Trash.** Trashing a dashboard moves the page. Its configuration stays with the
page, and restoring the page brings it back unchanged. Trashing a source collection
makes its widgets answer *No access to this data, or it no longer exists.* until
it is restored. Permanently deleting a dashboard removes its configuration with
the page.

## Limits

| What | Limit |
| --- | --- |
| widgets per dashboard | 48 |
| size of one save | 256 KiB; larger is refused with `413` |
| widget title | 200 characters |
| text widget | 10,000 characters |
| widget width | 1 to 12 columns |
| widget height | 1 to 12 rows |
| widget id | 1 to 64 letters, digits, `_` or `-` |
| filters per widget | 20 flat; 10 filter groups; 20 conditions in each group |
| chart buckets | 20 by default, 50 at most |
| table rows | 10 by default, 50 at most |
| table columns | 12 at most |
| one query, all widgets together | 5 seconds; widgets not reached in time say *Took too long* |
| recompute after a collection changes | 500 ms after the last change |
| recompute while visible | every 60 seconds |

## The API

Dashboards have three routes. All of them need the same sign-in as the rest of
the [REST API](api.md).

| Call | What it does |
| --- | --- |
| `GET /api/dashboards/{id}` | the configuration: `layout`, `widgets`, `variables`, `configVersion`, `updatedAt` |
| `PUT /api/dashboards/{id}` | change any of `layout`, `widgets` or `variables`; a part left out keeps its stored value |
| `POST /api/dashboards/{id}/query` | compute widgets: body `{"widgets": [...], "today": "YYYY-MM-DD"}` |

A dashboard the viewer cannot read, or a page that is not a dashboard, answers
`404` with *not a dashboard*.

`PUT` answers `400` with the code `dashboard_invalid` and the reason in the
message when a widget breaks a rule above. It answers `400` with the code
`dashboard_source` when a new source is not readable by the saver. Each save
is written to the audit log under the action update_dashboard.

A widget may carry an optional position: `x` and `y`, integers. Send both or
neither. `x` is the column it starts at, from 0 to 12 minus the widget's `w`;
`y` is the row, from 0 to 1000. A widget without them is placed automatically,
and the layout is always compacted upward, so no widget floats above free space.
One without the other answers `dashboard_invalid` with the reason
`position_incomplete`; a value out of range answers `position_out_of_bounds`,
with `max` in the answer (`12 - w` for `x`, `1000` for `y`).

A chart widget's query can set `hideEmpty` to leave the *No value* bucket out, as
described under [Group by](#group-by). A table's `sort` is `"<property id>:asc"`
or `"<property id>:desc"`.

`POST .../query` takes the widgets in the body, so the editor can compute widgets
that are not saved yet. Each source is still checked against the caller's own
permission. A widget that is invalid gets an error result, and the others still
run. Text widgets get no entry. The answer is `{"results": {"<widget id>": ...}}`,
and each result has a `kind`:

| `kind` | Fields | Meaning |
| --- | --- | --- |
| `value` | `value`, `count`, and `of` when a filter is set | a metric. `value` is absent when there is nothing to aggregate. `of` is the number of rows in the source without the filters. |
| `groups` | `groups`, `count`, `truncated` | a bar, line or pie. Each group has `key`, `value` and `count`. |
| `rows` | `rows`, `total` | a table. Rows are shaped as in a view. |
| `error` | `error`, and `message` for `invalid` | `error` is `unavailable`, `invalid`, `timeout` or `failed` |

Read the `error` code, not the sentence. `unavailable` covers a missing source and
a source the caller may not read alike, so a caller cannot tell them apart.

## Over MCP

An agent works with a dashboard through three calls. The widget shape is in the
[MCP tools](mcp-tools.md#set_dashboard) reference.

- `create_page` with `type: "dashboard"` creates one directly, the way
  `create_database` makes a database. Nothing is proposed. The `widgets` are
  checked before the page is written, so a refused widget leaves no page behind.
  A dashboard takes widgets in place of `markdown`, `template_id`, `properties`,
  `cover`, `description` and `tags`, and those are refused with it.
- `get_page` on a dashboard returns each widget with the answer it gives the
  caller now, and a `## Configuration` section holding the widgets as JSON.
- `set_dashboard` replaces the widget list, and the layout when one is sent. Each
  save is logged as an agent save, like the one the REST API makes.

Content tools refuse a dashboard, because its body is its widgets: `write_content`,
`insert_blocks` and a proposal with Markdown all answer that it is a dashboard
and to use `set_dashboard`.

## What it does not do (yet)

- **One source per widget.** A widget reads one collection. Nothing joins two.
- **No widgets across workspaces.** A source must be in the dashboard's workspace.
- **No history.** A chart shows the rows as they are now. Grouping by a date
  property buckets today's rows by their dates; it does not show how a number has
  changed over time.
- **No alerts.** A dashboard does not notify anyone when a number crosses a line.
- **No custom widgets.** There are six types, and no code or HTML widget.
- **No aggregates over computed properties.** See [Computed properties](#computed-properties).
- **Variables are stored, not used.** The `variables` field is kept as given. No
  widget reads it yet.

## Where to go next

- [Collections](collections.md): the databases a dashboard reads
- [Views](views.md): the same filters, for looking at rows rather than counting them
- [Permissions](permissions.md): who may read and write a page
- [Trash and recovery](trash-and-recovery.md): what comes back, and what does not
- [Templates and blueprints](templates.md): copying a dashboard, and what a blueprint leaves out
- [Import and export](import-export.md): carrying a dashboard to another instance
- [The REST API](api.md): the calls above, with the rest of the surface
