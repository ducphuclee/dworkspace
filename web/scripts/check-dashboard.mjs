// Asserts the pure dashboard helpers: chart points, axis maximum, pie arcs,
// widget registry defaults, source collection list, problem messages and size
// clamping (src/dashboard/chartData.ts and src/dashboard/widgetRegistry.ts).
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
      entryPoints: [
        join(web, 'src/dashboard/chartData.ts'),
        join(web, 'src/dashboard/widgetRegistry.ts'),
      ],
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
    const [known] = cd.toPoints([{ key: 'todo', value: 3, count: 3 }], selectProp);
    check('toPoints: select option label', known.label, 'To do');
    check('toPoints: select option colour', known.color, '#c4554d');

    const [unknown] = cd.toPoints([{ key: 'gone', value: 1, count: 1 }], selectProp);
    check('toPoints: unknown option id is its own label', unknown.label, 'gone');
    check('toPoints: unknown option falls back to palette', unknown.color, pal[0]);

    const [empty] = cd.toPoints([{ key: '', value: 2, count: 2 }], selectProp);
    check('toPoints: empty key is "No value"', empty.label, 'No value');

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
