// Asserts the pure dashboard helpers: chart points, axis maximum, pie arcs,
// horizontal-bar choice, metric filter captions, widget registry defaults,
// source collection list, problem messages and size clamping
// (src/dashboard/chartData.ts, describe.ts and src/dashboard/widgetRegistry.ts).
//
//   node scripts/check-dashboard.mjs
//
// Same shape as check-treemode.mjs: esbuild bundles the modules into a temp dir
// and they are imported. i18n is stubbed because its Vite-only import.meta.glob
// does not run under Node. No framework.
//
// Charts and widget defaults are drawn from these helpers, so a regression does
// not throw: a bar chart with a wrong axis or a pie with a missing slice still
// renders, just quietly wrong. Pinning the values here is what makes that visible.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const web = join(here, '..');
const tmp = mkdtempSync(join(tmpdir(), 'dworkspace-dash-'));

const stubI18n = {
  name: 'stub-i18n',
  setup(build) {
    build.onResolve({ filter: /(^|\/)i18n$/ }, () => ({ path: 'i18n-stub', namespace: 'stub' }));
    build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
      contents:
        "export const t = (s, vars) => vars ? s.replace(/\\{(\\w+)\\}/g, (m, k) => (k in vars ? String(vars[k]) : m)) : s; " +
        "export const plural = (n, one, other, vars) => (n === 1 ? one : other).replace('{n}', String(n));",
      loader: 'js',
    }));
  },
};

try {
  const esbuild = await import(pathToFileURL(join(web, 'node_modules/esbuild/lib/main.js')).href);
  try {
    await esbuild.build({
      // Named entries: the files sit in two folders, and with a plain list
      // esbuild would mirror that tree and the imports below would miss.
      entryPoints: {
        chartData: join(web, 'src/dashboard/chartData.ts'),
        widgetRegistry: join(web, 'src/dashboard/widgetRegistry.ts'),
        layout: join(web, 'src/dashboard/layout.ts'),
        describe: join(web, 'src/dashboard/describe.ts'),
        format: join(web, 'src/format.ts'),
      },
      bundle: true,
      format: 'esm',
      platform: 'node',
      outdir: tmp,
      logLevel: 'silent',
      plugins: [stubI18n],
    });
  } catch (e) {
    console.error(String(e.message ?? e));
    process.exitCode = 1;
  }

  if (process.exitCode !== 1) {
    const cd = await import(pathToFileURL(join(tmp, 'chartData.js')).href);
    const wr = await import(pathToFileURL(join(tmp, 'widgetRegistry.js')).href);
    const out = [];
    const check = (name, got, want) => out.push({ name, got: String(got), want: String(want) });
    const names = (list) => list.map((x) => x.id).join(',');
    const wd = (over) => ({ id: 'x', type: 'metric', title: '', w: 3, h: 2, ...over });

    // ---- niceMax: the axis top is the next 1, 2, 2.5, 5 or 10 times a power of ten ----
    check('niceMax: zero gives 1', cd.niceMax(0), 1);
    check('niceMax: negative gives 1', cd.niceMax(-5), 1);
    check('niceMax: exactly 1 stays 1', cd.niceMax(1), 1);
    check('niceMax: 7 rounds up to 10', cd.niceMax(7), 10);
    check('niceMax: 18 rounds up to 20', cd.niceMax(18), 20);
    check('niceMax: 23 rounds up to 25', cd.niceMax(23), 25);
    check('niceMax: 0.3 rounds up to 0.5', cd.niceMax(0.3), 0.5);
    check('niceMax: 250 stays 250', cd.niceMax(250), 250);
    check('niceMax: 251 rounds up to 500', cd.niceMax(251), 500);

    // ---- axisTicks: evenly spaced nice ticks from 0 to a top >= the value ----
    const ticksOf = (v, integer) => cd.axisTicks(v, integer).ticks.join(',');
    check('axisTicks: zero gives [0, 1]', ticksOf(0, true), '0,1');
    check('axisTicks: negative gives [0, 1]', ticksOf(-3, false), '0,1');
    check('axisTicks: integer 1 gives [0, 1]', ticksOf(1, true), '0,1');
    check('axisTicks: integer 3 gives 0..3', ticksOf(3, true), '0,1,2,3');
    check('axisTicks: integer 7 gives steps of 2', ticksOf(7, true), '0,2,4,6,8');
    check('axisTicks: integer 23 gives steps of 5', ticksOf(23, true), '0,5,10,15,20,25');
    check('axisTicks: integer 180 gives steps of 50', ticksOf(180, true), '0,50,100,150,200');
    check('axisTicks: 0.7 gives steps of 0.2', ticksOf(0.7, false), '0,0.2,0.4,0.6,0.8');
    check('axisTicks: 18.5 gives steps of 5', ticksOf(18.5, false), '0,5,10,15,20');

    // Every case: starts at 0, evenly spaced, last tick is the max and >= the
    // value, 1 to 5 intervals, and whole numbers when integer is set.
    const sweep = [0.05, 0.3, 0.7, 1, 1.5, 2, 3, 4, 6, 7, 9.9, 12, 18.5, 23, 99, 101, 180, 1234.5, 0.0007];
    const bad = [];
    for (const integer of [true, false]) {
      for (const v of sweep) {
        const { max, ticks } = cd.axisTicks(v, integer);
        const step = ticks[1] - ticks[0];
        const even = ticks.every((tk, k) => Math.abs(tk - k * step) <= 1e-9 * max);
        const intervals = ticks.length - 1;
        const ok =
          ticks[0] === 0 &&
          even &&
          step > 0 &&
          ticks[intervals] === max &&
          max >= v &&
          intervals >= 1 && intervals <= 5 &&
          (!integer || (ticks.every(Number.isInteger) && step >= 1));
        if (!ok) bad.push(`${v}/${integer}`);
      }
    }
    check('axisTicks: every sweep case is evenly spaced from 0 past the value', bad.join(' '), '');

    // ---- arcPath: pie slices ----
    const largeFlag = (d) => {
      const m = d.match(/A[\d.]+ [\d.]+ 0 (\d) \d /);
      return m ? m[1] : 'none';
    };
    const full = cd.arcPath(50, 50, 40, 0, 1);
    check('arcPath: a full circle is two arcs', (full.match(/A/g) ?? []).length, 2);
    const quarter = cd.arcPath(50, 50, 40, 0, 0.25);
    check('arcPath: quarter starts at the centre', quarter.startsWith('M50.000 50.000'), true);
    check('arcPath: quarter is a small arc', largeFlag(quarter), 0);
    check('arcPath: three quarters is a large arc', largeFlag(cd.arcPath(50, 50, 40, 0, 0.75)), 1);
    check('arcPath: empty span draws nothing', JSON.stringify(cd.arcPath(50, 50, 40, 0.5, 0.5)), '""');

    // ---- toPoints: bucket → label, colour and value ----
    const selectProp = {
      id: 'status', name: 'Status', type: 'select',
      options: [{ id: 'todo', name: 'To do', color: '#c4554d' }],
    };
    const pal = cd.PALETTE;
    check('PALETTE: eight theme chart variables',
      pal.join(','), Array.from({ length: 8 }, (_, i) => `var(--chart-${i + 1})`).join(','));
    const [known] = cd.toPoints([{ key: 'todo', value: 3, count: 3 }], selectProp);
    check('toPoints: select option label', known.label, 'To do');
    check('toPoints: select option colour', known.color, '#c4554d');

    const [unknown] = cd.toPoints([{ key: 'gone', value: 1, count: 1 }], selectProp);
    check('toPoints: unknown option id is its own label', unknown.label, 'gone');
    check('toPoints: unknown option falls back to palette', unknown.color, pal[0]);

    const [empty] = cd.toPoints([{ key: '', value: 2, count: 2 }], selectProp);
    check('toPoints: empty key is "No value"', empty.label, 'No value');
    check('toPoints: empty key is grey, not a palette colour', empty.color, 'var(--muted)');

    const withEmpty = cd.toPoints(
      [{ key: 'a', value: 1, count: 1 }, { key: '', value: 1, count: 1 }, { key: 'b', value: 1, count: 1 }],
      undefined,
    );
    check('toPoints: the empty bucket does not use up a palette colour',
      withEmpty.map((p) => p.color).join(','), `${pal[0]},var(--muted),${pal[1]}`);

    // Date buckets: a month or a day is formatted by format.ts, so the expected
    // text is whatever formatMonth / formatDay return, not a fixed string.
    const fmt = await import(pathToFileURL(join(tmp, 'format.js')).href);
    const dateProp = { id: 'due', name: 'Due', type: 'date' };
    const dates = cd.toPoints(
      [{ key: '2026-07', value: 1, count: 1 }, { key: '2026-07-18', value: 1, count: 1 }, { key: '2026', value: 1, count: 1 }],
      dateProp,
    );
    check('toPoints: YYYY-MM is formatMonth short', dates[0].label, fmt.formatMonth(2026, 6, 'short'));
    check('toPoints: YYYY-MM-DD is formatDay', dates[1].label, fmt.formatDay('2026-07-18'));
    check('toPoints: YYYY stays as it is', dates[2].label, '2026');
    check('toPoints: a date label is not the raw key', dates[1].label !== '2026-07-18', true);

    // ---- thinLabels: which x-axis labels to draw (true = draw) ----
    const shownOf = (labels, w) => cd.thinLabels(labels, w).map((b, i) => (b ? i : -1)).filter((i) => i >= 0).join(',');
    const ten = Array.from({ length: 10 }, (_, i) => 'lbl' + i);
    check('thinLabels: room for all draws all', shownOf(ten, 10 * 40), '0,1,2,3,4,5,6,7,8,9');
    check('thinLabels: 10 labels of 6 chars in 200px keep every 3rd, plus the last',
      shownOf(ten.map(() => 'abcdef'), 200), '0,3,6,9');
    check('thinLabels: last label drops the neighbour within a step of it',
      shownOf(ten.map(() => 'abcdef'), 260), '0,2,4,6,9');
    check('thinLabels: last label is not drawn when it sits on the first',
      shownOf(['abcdef', 'abcdef', 'abcdef'], 30), '0');
    check('thinLabels: no labels gives []', JSON.stringify(cd.thinLabels([], 100)), '[]');
    check('thinLabels: width is counted in characters, not UTF-16 units',
      shownOf(['😀😀😀😀😀', 'x', 'x', 'x'], 200), '0,1,2,3');

    // ---- barRowHeight: horizontal bars, 18 to 30 units ----
    check('barRowHeight: an even share', cd.barRowHeight(240, 8), 30);
    check('barRowHeight: a share of 20', cd.barRowHeight(200, 10), 20);
    check('barRowHeight: a tiny share is raised to 18', cd.barRowHeight(40, 10), 18);
    check('barRowHeight: a huge share is capped at 30', cd.barRowHeight(1000, 4), 30);
    check('barRowHeight: zero rows does not divide by zero', cd.barRowHeight(100, 0), 30);
    check('HBAR_ROW_MIN is 18', cd.HBAR_ROW_MIN, 18);

    const cbProp = { id: 'done', name: 'Done', type: 'checkbox' };
    const cb = cd.toPoints([{ key: 'true', value: 1, count: 1 }, { key: 'false', value: 4, count: 4 }], cbProp);
    check('toPoints: checkbox true is Yes', cb[0].label, 'Yes');
    check('toPoints: checkbox false is No', cb[1].label, 'No');

    const [nullVal] = cd.toPoints([{ key: 'a', value: null, count: 0 }], undefined);
    check('toPoints: null value counts as 0', nullVal.value, 0);

    const people = new Map([['u1', 'Ada']]);
    const personProp = { id: 'owner', name: 'Owner', type: 'person' };
    const ppl = cd.toPoints([{ key: 'u1', value: 1, count: 1 }, { key: 'u9', value: 1, count: 1 }], personProp, people);
    check('toPoints: person key mapped to a name', ppl[0].label, 'Ada');
    check('toPoints: unknown person key stays raw', ppl[1].label, 'u9');

    const many = cd.toPoints(
      Array.from({ length: 9 }, (_, i) => ({ key: 'k' + i, value: 1, count: 1 })),
      undefined,
    );
    check('toPoints: colours cycle through the palette', many.map((p) => p.color).join(','),
      Array.from({ length: 9 }, (_, i) => pal[i % pal.length]).join(','));

    // ---- preferHorizontal: more than six bars, or a label wider than its slot ----
    check('preferHorizontal: no labels is vertical', cd.preferHorizontal([], 400), false);
    check('preferHorizontal: six short bars stay vertical', cd.preferHorizontal(['a', 'b', 'c', 'd', 'e', 'f'], 400), false);
    check('preferHorizontal: seven bars go horizontal', cd.preferHorizontal(['a', 'b', 'c', 'd', 'e', 'f', 'g'], 4000), true);
    check('preferHorizontal: a label as wide as its slot stays vertical',
      cd.preferHorizontal(['abcdef', 'x'], 84), false);
    check('preferHorizontal: a label one px wider than its slot goes horizontal',
      cd.preferHorizontal(['abcdef', 'x'], 82), true);
    check('preferHorizontal: a long label among short ones goes horizontal',
      cd.preferHorizontal(['Status', 'Ada Lovelace the second'], 200), true);
    check('preferHorizontal: counts characters, not UTF-16 units',
      cd.preferHorizontal(['😀😀😀😀😀'], 40), false);

    // ---- describeFilters: the metric caption ----
    const de = await import(pathToFileURL(join(tmp, 'describe.js')).href);
    const dschema = [
      { id: 'status', name: 'Status', type: 'select', options: [{ id: 'done', name: 'Done', color: '' }] },
      { id: 'owner', name: 'Owner', type: 'person' },
      { id: 'due', name: 'Due', type: 'date' },
      { id: 'tags', name: 'Tags', type: 'multiselect', options: [] },
    ];
    const dpeople = new Map([['u1', 'Ada Lovelace']]);
    const desc = (fs, people) => de.describeFilters(fs, dschema, people);
    check('describeFilters: no filters is empty', desc(undefined, undefined), '');
    check('describeFilters: empty list is empty', desc([], undefined), '');
    check('describeFilters: is not with an option name',
      desc([{ property: 'status', op: 'is_not', value: 'done' }]), 'Status is not Done');
    check('describeFilters: person id becomes a name',
      desc([{ property: 'owner', value: 'u1' }], dpeople), 'Owner is Ada Lovelace');
    check('describeFilters: unknown person id stays raw',
      desc([{ property: 'owner', value: 'u9' }], dpeople), 'Owner is u9');
    check('describeFilters: between shows both bounds',
      desc([{ property: 'due', op: 'between', value: '2026-08-01', value2: '2026-08-31' }]),
      'Due is between 2026-08-01 and 2026-08-31');
    check('describeFilters: is empty',
      desc([{ property: 'tags', op: 'is_empty', value: '' }]), 'Tags is empty');
    check('describeFilters: is not empty',
      desc([{ property: 'tags', op: 'is_not_empty', value: '' }]), 'Tags is not empty');
    check('describeFilters: greater than',
      desc([{ property: 'due', op: 'gt', value: '2026-01-01' }]), 'Due greater than 2026-01-01');
    check('describeFilters: several values joined with or',
      desc([{ property: 'status', values: ['done', 'x'], value: '' }]), 'Status is Done or x');
    check('describeFilters: unknown property is its id',
      desc([{ property: 'zzz', op: 'is', value: '1' }]), 'zzz is 1');
    check('describeFilters: legacy empty value means is not empty',
      desc([{ property: 'owner', value: '' }]), 'Owner is not empty');
    check('describeFilters: conditions joined with a middle dot',
      desc([{ property: 'status', op: 'is_not', value: 'done' }, { property: 'owner', value: 'u1' }], dpeople),
      'Status is not Done · Owner is Ada Lovelace');
    check('describeFilters: a between with no bounds is skipped',
      desc([{ property: 'due', op: 'between', value: '' }]), '');

    // ---- widget registry ----
    check('WIDGET_TYPES is the six types', wr.WIDGET_TYPES.join(','), 'metric,bar,line,pie,table,text');

    const badSpec = wr.WIDGET_TYPES.filter((type) => {
      const s = wr.WIDGETS[type];
      if (!s || s.type !== type || typeof s.label() !== 'string') return true;
      const { w, h } = s.defaultSize;
      const ok = (n) => Number.isInteger(n) && n >= 1 && n <= 12;
      return !(ok(w) && ok(h));
    });
    check('every widget type has a valid spec', badSpec.join(','), '');

    check('text widget needs no source', wr.WIDGETS.text.needsSource, false);
    const needsSourceWrong = wr.WIDGET_TYPES.filter((type) => type !== 'text' && !wr.WIDGETS[type].needsSource);
    check('every other widget needs a source', needsSourceWrong.join(','), '');

    const t0 = wr.newWidget('text');
    check('new text widget has empty text', t0.text, '');
    check('new text widget has no query', t0.query === undefined, true);

    const b0 = wr.newWidget('bar');
    check('new bar widget counts by default', b0.query && b0.query.aggregate, 'count');
    check('new bar widget uses the bar default size',
      `${b0.w}x${b0.h}`, `${wr.WIDGETS.bar.defaultSize.w}x${wr.WIDGETS.bar.defaultSize.h}`);

    const ids = Array.from({ length: 50 }, () => wr.newWidgetId());
    check('widget ids match the shape', ids.filter((id) => /^w[a-z0-9]{8}$/.test(id)).length, 50);
    check('widget ids are distinct', new Set(ids).size, 50);

    // ---- widgetSources: distinct, non-empty, first-seen order ----
    const sources = wr.widgetSources([
      wd({ source: 'c2' }), wd({ source: 'c1' }), wd({ source: 'c2' }),
      wd({ source: '' }), wd({}), wd({ source: 'c1' }), wd({ source: 'c3' }),
    ]);
    check('widgetSources: distinct, first-seen order, empties skipped', sources.join(','), 'c2,c1,c3');

    // ---- widgetProblem: null when runnable, else the message ----
    check('widgetProblem: metric without source',
      wr.widgetProblem(wd({ type: 'metric', query: { aggregate: 'count' } })), 'Choose a collection.');
    check('widgetProblem: bar without groupBy',
      wr.widgetProblem(wd({ type: 'bar', source: 'c', query: { aggregate: 'count' } })),
      'Choose a property to group by.');
    check('widgetProblem: sum without property',
      wr.widgetProblem(wd({ type: 'metric', source: 'c', query: { aggregate: 'sum' } })),
      'Choose a number property to aggregate.');
    check('widgetProblem: valid metric is null',
      wr.widgetProblem(wd({ type: 'metric', source: 'c', query: { aggregate: 'count' } })), null);
    check('widgetProblem: text without source is null', wr.widgetProblem(wd({ type: 'text', text: 'hi' })), null);

    // ---- clampSize: whole columns or rows, 1..12 ----
    check('clampSize: 0 becomes 1', wr.clampSize(0), 1);
    check('clampSize: 13 becomes 12', wr.clampSize(13), 12);
    check('clampSize: 4.6 rounds to 5', wr.clampSize(4.6), 5);
    check('clampSize: NaN becomes 1', wr.clampSize(NaN), 1);

    // ---- layout: packRows, moveItem, rowHeightPx (src/dashboard/layout.ts) ----
    const lay = await import(pathToFileURL(join(tmp, 'layout.js')).href);
    const rowsOf = (ws) => lay.packRows(ws.map((w, i) => ({ id: 'i' + i, w, h: 2 })));
    const shape = (rows) => rows.map((r) => r.items.map((x) => x.id.slice(1) + ':' + x.span).join('+')).join(' | ');
    const sums = (rows) => rows.every((r) => r.items.reduce((a, x) => a + x.span, 0) === 12 && r.items.every((x) => x.span >= 1));

    const mixed = rowsOf([3, 6, 4, 8]);
    check('packRows: [3,6,4,8] makes rows [[3,6],[4,8]]',
      mixed.map((r) => r.items.map((x) => x.id).join(',')).join('|'), 'i0,i1|i2,i3');
    check('packRows: [3,6] scales to spans 4 and 8', shape(mixed.slice(0, 1)), '0:4+1:8');
    check('packRows: [4,8] keeps spans 4 and 8', mixed[1].items.map((x) => x.span).join(','), '4,8');
    check('packRows: every row sums to 12 with spans ≥ 1', sums(mixed), true);

    const single = rowsOf([12]);
    check('packRows: a single w=12 spans 12', single[0].items[0].span, 12);
    check('packRows: w=13 clamps to a full row', rowsOf([13])[0].items[0].span, 12);
    check('packRows: row h is the tallest h',
      lay.packRows([{ id: 'a', w: 3, h: 2 }, { id: 'b', w: 6, h: 5 }])[0].h, 5);
    check('packRows: empty list gives []', JSON.stringify(lay.packRows([])), '[]');

    // Cells: same-width neighbours stack in one column while they fit the row height.
    const pk = (ws) => lay.packRows(ws.map(([id, w, h, solo]) => ({ id, w, h, solo })));
    const cellSig = (rows) =>
      rows.map((r) => r.cells.map((c) => c.items.map((x) => x.id).join('+') + '@' + c.span).join(' ; ')).join(' | ');
    const cellSums = (rows) => rows.every((r) => r.cells.reduce((a, c) => a + c.span, 0) === 12);

    const withBar = pk([['m1', 3, 2], ['m2', 3, 2], ['bar', 6, 4]]);
    check('packRows cells: two metrics stack beside a bar in one row',
      cellSig(withBar), 'm1+m2@4 ; bar@8');
    check('packRows cells: the row stays as tall as the bar', withBar[0].h, 4);
    check('packRows cells: items stay flat, each with its cell span',
      withBar[0].items.map((x) => x.id + ':' + x.span).join(','), 'm1:4,m2:4,bar:8');

    const fourCol = pk([['m1', 3, 2], ['m2', 3, 2], ['m3', 3, 2], ['bar', 3, 4]]);
    check('packRows cells: a third metric does not fit the stack, so it starts its own cell',
      cellSig(fourCol), 'm1+m2@4 ; m3@4 ; bar@4');

    const equal = pk([['a', 4, 2], ['b', 4, 2], ['c', 4, 2]]);
    check('packRows cells: equal cards in a row of height 2 do not stack',
      cellSig(equal) + ' h' + equal[0].h, 'a@4 ; b@4 ; c@4 h2');

    check('packRows cells: a solo widget never joins a stack',
      cellSig(pk([['m1', 3, 2], ['add', 3, 2, true]])), 'm1@6 ; add@6');
    check('packRows cells: spans of cells sum to 12 in every row',
      cellSums([...withBar, ...fourCol, ...equal]), true);

    const fives = rowsOf([5, 5, 5]);
    check('packRows: three w=5 make rows [[5,5],[5]]', fives.map((r) => r.items.length).join(','), '2,1');
    check('packRows: three w=5 spans are [6,6] and [12]',
      fives.map((r) => r.items.map((x) => x.span).join(',')).join('|'), '6,6|12');

    const letters = ['a', 'b', 'c', 'd'];
    check('moveItem: 0 to 3 gives [b,c,a,d]', lay.moveItem(letters, 0, 3).join(','), 'b,c,a,d');
    check('moveItem: 3 to 0 gives [d,a,b,c]', lay.moveItem(letters, 3, 0).join(','), 'd,a,b,c');
    check('moveItem: 1 to 2 is unchanged', lay.moveItem(letters, 1, 2).join(','), 'a,b,c,d');
    check('moveItem: to = length moves to the end', lay.moveItem(letters, 0, 4).join(','), 'b,c,d,a');
    check('moveItem: does not mutate its input', letters.join(','), 'a,b,c,d');

    check('rowHeightPx: one row unit is 72', lay.rowHeightPx(1), 72);
    check('rowHeightPx: four rows is 4*72+3*12', lay.rowHeightPx(4), 4 * 72 + 3 * 12);

    // ---- free placement: compact, moveBox, resizeBox, resolveLayout, readingOrder, cellAt ----
    const bx = (id, x, y, w, h) => ({ id, x, y, w, h });
    const posOf = (bs) => bs.map((b) => `${b.id}@${b.x},${b.y},${b.w}x${b.h}`).join(' ');
    const apart = (bs) => bs.every((a, i) => bs.every((b, j) => i >= j || !lay.collides(a, b)));
    const inside = (bs) => bs.every((b) => b.x >= 0 && b.y >= 0 && b.w >= 1 && b.h >= 1 && b.x + b.w <= 12);
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

    check('collides: touching edges do not collide', lay.collides(bx('a', 0, 0, 4, 2), bx('b', 4, 0, 4, 2)), false);
    check('collides: a shared cell collides', lay.collides(bx('a', 0, 0, 4, 2), bx('b', 3, 1, 4, 2)), true);

    const gapped = [bx('a', 0, 5, 4, 2), bx('b', 0, 9, 4, 1), bx('c', 6, 3, 4, 1)];
    const gappedBefore = posOf(gapped);
    const packed = lay.compact(gapped);
    check('compact closes vertical gaps', posOf(packed), 'a@0,0,4x2 b@0,2,4x1 c@6,0,4x1');
    check('compact is idempotent', same(lay.compact(packed), packed), true);
    check('compact leaves no overlaps', apart(packed), true);
    check('compact does not mutate its input', posOf(gapped), gappedBefore);

    // moveBox: a free spot with a box directly above keeps the moved box there
    const tall = [bx('t', 6, 0, 4, 3), bx('b', 0, 5, 4, 2)];
    check('moveBox to a free spot under a box keeps the moved box there',
      posOf(lay.moveBox(tall, 'b', 6, 3)), 't@6,0,4x3 b@6,3,4x2');
    check('moveBox to a clear spot with open space above rises like compaction',
      posOf(lay.moveBox([bx('a', 0, 5, 4, 2)], 'a', 6, 5)), 'a@6,0,4x2');

    const pair = [bx('a', 0, 0, 4, 2), bx('b', 4, 0, 4, 2)];
    const pairBefore = posOf(pair);
    check('moveBox onto another box pushes that one below',
      posOf(lay.moveBox(pair, 'a', 4, 0)), 'a@4,0,4x2 b@4,2,4x2');
    check('moveBox does not mutate its input', posOf(pair), pairBefore);

    const chain = [bx('a', 0, 0, 4, 2), bx('b', 4, 0, 4, 2), bx('c', 4, 2, 4, 2)];
    check('moveBox cascades pushes down a chain',
      posOf(lay.moveBox(chain, 'a', 4, 0)), 'a@4,0,4x2 b@4,2,4x2 c@4,4,4x2');

    const moved = lay.moveBox(pair, 'a', 20, -3);
    check('moveBox clamps x to 12-w and y to 0', posOf(moved), 'a@8,0,4x2 b@4,0,4x2');

    // resizeBox
    check('resizeBox at x=8 with w=6 clamps to 4',
      posOf(lay.resizeBox([bx('c', 8, 0, 2, 2)], 'c', 6, 20)), 'c@8,0,4x12');
    check('resizeBox pushes an overlapped box down',
      posOf(lay.resizeBox(pair, 'a', 6, 2)), 'a@0,0,6x2 b@4,2,4x2');

    // Random-looking but fixed sequence of moves and resizes: never an overlap, never out of bounds.
    let seq = [bx('p', 0, 0, 3, 2), bx('q', 3, 0, 6, 3), bx('r', 9, 1, 3, 2), bx('s', 0, 4, 12, 1)];
    const seqBad = [];
    for (let k = 0; k < 40; k++) {
      const id = ['p', 'q', 'r', 's'][k % 4];
      seq = k % 2
        ? lay.moveBox(seq, id, (k * 5) % 13, (k * 3) % 7)
        : lay.resizeBox(seq, id, 1 + ((k * 7) % 12), 1 + ((k * 5) % 12));
      if (!apart(seq) || !inside(seq)) seqBad.push(k);
    }
    check('moveBox and resizeBox keep boxes apart and inside the grid over a sequence', seqBad.join(','), '');

    // resolveLayout: legacy packRows geometry
    const legacy = lay.resolveLayout([
      { id: 'm1', w: 3, h: 2 }, { id: 'm2', w: 3, h: 2 }, { id: 'bar', w: 6, h: 4 },
    ]);
    check('resolveLayout legacy: [m1, m2, bar] matches the packRows geometry',
      posOf(legacy), 'm1@0,0,4x2 m2@0,2,4x2 bar@4,0,8x4');
    const three = lay.resolveLayout([{ id: 'a', w: 4, h: 2 }, { id: 'b', w: 4, h: 2 }, { id: 'c', w: 4, h: 2 }]);
    check('resolveLayout legacy: three equal cards side by side at y 0',
      posOf(three), 'a@0,0,4x2 b@4,0,4x2 c@8,0,4x2');

    // resolveLayout: mixed positioned and unpositioned
    const mixed2 = lay.resolveLayout([
      { id: 'p1', w: 6, h: 2, x: 0, y: 0 },
      { id: 'u', w: 4, h: 2 },
      { id: 'p2', w: 6, h: 2, x: 6, y: 0 },
    ]);
    check('resolveLayout mixed: the unpositioned widget lands at the bottom',
      posOf(mixed2), 'p1@0,0,6x2 u@0,2,4x2 p2@6,0,6x2');
    check('resolveLayout mixed: no overlaps', apart(mixed2), true);

    // readingOrder, gridRows, cellAt
    const ro = lay.readingOrder([bx('c', 4, 0, 4, 1), bx('b', 0, 2, 4, 1), bx('a', 8, 0, 4, 1)]);
    check('readingOrder sorts by y then x', ro.map((b) => b.id).join(','), 'c,a,b');
    check('gridRows is the max bottom', lay.gridRows(pair), 2);
    check('gridRows of nothing is 0', lay.gridRows([]), 0);

    const cell = (px, py) => JSON.stringify(lay.cellAt(px, py, 1200));
    check('cellAt: origin is col 0 row 0', cell(0, 0), '{"col":0,"row":0}');
    check('cellAt: just short of the next column step stays in col 0', cell(100, 83), '{"col":0,"row":0}');
    check('cellAt: col and row step at 101px and 84px', cell(101, 84), '{"col":1,"row":1}');
    check('cellAt: mid grid', cell(1100, 300), '{"col":10,"row":3}');
    check('cellAt: last column', cell(1199, 500), '{"col":11,"row":5}');
    check('cellAt: past the right edge clamps to col 11', cell(5000, 0), '{"col":11,"row":0}');
    check('cellAt: negative point clamps to 0,0', cell(-20, -20), '{"col":0,"row":0}');

    let fail = 0;
    for (const c of out) {
      if (c.got !== c.want) {
        fail++;
        console.log(`  FAIL ${c.name}: got ${JSON.stringify(c.got)}, want ${JSON.stringify(c.want)}`);
      }
    }
    console.log(`\n  dashboard helpers: ${out.length - fail} passed, ${fail} failed`);
    if (fail) process.exitCode = 1;
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
