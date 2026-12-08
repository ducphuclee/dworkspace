import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { eventually, withFixture } from './fixture.mjs';

// Screenshots are written only when SMOKE_DIR is set.
const shotDir = process.env.SMOKE_DIR;
async function shot(page, name) {
  if (!shotDir) return;
  await mkdir(shotDir, { recursive: true });
  await page.screenshot({ path: join(shotDir, name), fullPage: true });
}

await withFixture(async ({ page, api, base, workspace, browser, context }) => {
  page.setDefaultTimeout(15000);

  // a. A collection with a status and a points property, and three rows.
  const collection = await api('POST', '/api/pages', {
    title: 'Delivery tasks', type: 'collection', workspaceId: workspace.id,
  });
  await api('PUT', `/api/collections/${collection.id}`, {
    schema: [
      { id: 'status', name: 'Status', type: 'select', options: [
        { id: 'todo', name: 'To do', color: '#337ea9' },
        { id: 'doing', name: 'Doing', color: '#cb912f' },
        { id: 'done', name: 'Done', color: '#448361' },
      ] },
      { id: 'points', name: 'Points', type: 'number' },
    ],
    views: [{ id: 'table', name: 'Table', type: 'table' }],
  });
  const task = (title, status, points) =>
    api('POST', '/api/pages', { parentId: collection.id, title, props: { status, points } });
  await task('Task A', 'todo', 3);
  await task('Task B', 'doing', 5);
  const taskC = await task('Task C', 'done', 8);

  // b. Create the dashboard from the sidebar, then name it.
  await page.goto(base);
  await page.getByRole('button', { name: 'New page', exact: true }).click();
  await page.locator('.add-menu').getByRole('button', { name: 'Dashboard', exact: true }).click();
  await page.locator('.dash').waitFor();
  const dashboardId = /\/p\/([^/?#]+)/.exec(page.url())[1];
  await api('PATCH', `/api/pages/${dashboardId}`, { title: 'Delivery dashboard' });
  await page.reload();
  await page.locator('.dash').waitFor();

  // c. Empty state. A suggestion adds its widget at once and opens edit mode.
  await page.locator('.dash-empty-state').waitFor();
  await page.getByText('Show numbers from your collections here.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Count Delivery tasks', exact: true }).waitFor();
  await shot(page, '00-empty.png');
  await page.getByRole('button', { name: 'Count Delivery tasks', exact: true }).click();
  const suggestion = page.locator('.dash-widget').filter({
    has: page.locator('.dash-metric-value', { hasText: /^3$/ }),
  });
  await eventually(async () => (await suggestion.count()) === 1);

  // Each widget is added from the add tile: the panel opens as "New widget",
  // the type is picked, the fields are filled, and Done closes the panel.
  const addPanelWidget = async (type, fill) => {
    await page.locator('.dash-add-tile').click();
    const panel = page.getByRole('dialog', { name: 'New widget', exact: true });
    await panel.waitFor();
    await panel.getByRole('button', { name: type, exact: true }).click();
    await fill(panel);
    await panel.locator('.dash-panel-foot').getByRole('button', { name: 'Done', exact: true }).click();
    await panel.waitFor({ state: 'hidden' });
  };
  const pickSource = async (panel) => {
    await panel.getByRole('button', { name: 'Data from', exact: true }).click();
    await page.locator('.dpick-search').fill('Delivery tasks');
    await page.getByRole('option', { name: 'Delivery tasks', exact: true }).click();
  };
  const pickGroup = async (panel) => {
    await panel.getByRole('button', { name: 'Group by', exact: true }).click();
    await page.getByRole('option', { name: 'Status', exact: true }).click();
  };

  await addPanelWidget('Metric', async (panel) => {
    await panel.locator('#dash-panel-title').fill('Open tasks');
    await pickSource(panel);
    await panel.getByRole('button', { name: 'Filter', exact: true }).click();
    const pop = page.locator('.fs-popover');
    // The add-filter and operator controls are pickers: open the button, then choose the option.
    await pop.locator('.fs-add .dpick-btn').click();
    await page.locator('.dpick-search').fill('Status');
    await page.getByRole('option', { name: 'Status', exact: true }).click();
    const row = pop.locator('.fs-filter').first();
    // A select property offers "is none of" for is_not; describeFilters still says "is not".
    await row.locator('.fs-op .dpick-btn').click();
    await page.getByRole('option', { name: 'is none of', exact: true }).click();
    await row.locator('.fs-check', { hasText: 'Done' }).click();
    await page.locator('.fs-backdrop').click();
    await pop.waitFor({ state: 'hidden' });
  });
  await addPanelWidget('Bar chart', async (panel) => {
    await panel.locator('#dash-panel-title').fill('Tasks by status');
    await pickSource(panel);
    await pickGroup(panel);
    await shot(page, '04-panel.png');
  });
  await addPanelWidget('Pie chart', async (panel) => {
    await panel.locator('#dash-panel-title').fill('Status mix');
    await pickSource(panel);
    await pickGroup(panel);
  });
  await addPanelWidget('Table', async (panel) => {
    await panel.locator('#dash-panel-title').fill('Tasks');
    await pickSource(panel);
    for (const column of ['Status', 'Points']) {
      await panel.getByRole('button', { name: 'Add column', exact: true }).click();
      await page.getByRole('option', { name: column, exact: true }).click();
    }
  });
  await addPanelWidget('Text', async (panel) => {
    await panel.locator('#dash-panel-title').fill('Note');
    await panel.locator('#dash-panel-text').fill('Reviewed every Monday.');
  });

  // The suggestion's metric is not one of the five: delete it from its menu.
  await suggestion.getByRole('button', { name: 'Widget options', exact: true }).click();
  await page.locator('.dash-menu').getByRole('button', { name: 'Delete', exact: true }).click();
  await page.locator('.confirm-dialog').getByRole('button', { name: 'Delete', exact: true }).click();
  await eventually(async () => (await suggestion.count()) === 0);
  await eventually(async () => (await page.locator('.dash-widget').count()) === 5);

  await page.locator('.dash-toolbar').getByRole('button', { name: 'Done', exact: true }).click();
  await page.locator('.dash-toolbar').getByRole('button', { name: 'Edit', exact: true }).waitFor();

  // d. Checks on the rendered dashboard.
  const card = (title) => page.locator('.dash-widget').filter({ has: page.getByText(title, { exact: true }) });
  const metricText = async (title) =>
    (await card(title).locator('.dash-metric-value').textContent({ timeout: 1000 }).catch(() => '')).trim();
  const tableTitles = async () =>
    (await card('Tasks').locator('tr.dash-table-row td:first-child .dash-cell').allTextContents()).map((s) => s.trim());

  await eventually(async () => (await page.locator('.dash-widget').count()) === 5);
  await eventually(async () => (await metricText('Open tasks')) === '2');
  const openSub = (await card('Open tasks').locator('.dash-metric-sub').textContent()).trim();
  assert.ok(openSub.includes('of 3'), `sub text "${openSub}" should say "of 3"`);
  assert.ok(openSub.includes('Status is not Done'), `sub text "${openSub}" should name the filter`);
  await eventually(async () => (await card('Status mix').locator('.dash-legend-label').count()) === 3);
  const legend = (await card('Status mix').locator('.dash-legend-label').allTextContents()).map((s) => s.trim());
  assert.deepEqual(legend.sort(), ['Doing', 'Done', 'To do']);
  await eventually(async () => (await card('Tasks').locator('tr.dash-table-row').count()) === 3);
  assert.deepEqual((await tableTitles()).sort(), ['Task A', 'Task B', 'Task C']);
  await shot(page, '01-dashboard.png');

  // Clicking a table row opens that row's page; going back returns here.
  await card('Tasks').locator('tr.dash-table-row', { hasText: 'Task C' }).click();
  await page.waitForURL((url) => url.href.includes(taskC.id));
  await page.goBack();
  await page.locator('.dash').waitFor();
  assert.ok(page.url().includes(dashboardId), 'back on the dashboard');
  await eventually(async () => (await page.locator('.dash-widget').count()) === 5);

  // The layout and widgets were saved; a reload shows the same thing.
  await eventually(async () => (await api('GET', `/api/dashboards/${dashboardId}`)).widgets.length === 5);
  await page.reload();
  await eventually(async () => (await page.locator('.dash-widget').count()) === 5);
  await eventually(async () => (await metricText('Open tasks')) === '2');
  assert.equal((await api('GET', `/api/dashboards/${dashboardId}`)).widgets.length, 5);

  // h. Free placement in edit mode: drag, corner resize and keyboard. Each
  // change is saved with its position; Done leaves edit mode.
  const stored = async () => (await api('GET', `/api/dashboards/${dashboardId}`)).widgets;
  const storedByTitle = async (title) => (await stored()).find((w) => w.title === title);
  // The grid placement the widget was rendered with, as {x, y, w, h}.
  const pos = async (title) => {
    const style = await card(title).evaluate((node) => ({ col: node.style.gridColumn, row: node.style.gridRow }));
    const col = /^(\d+)\s*\/\s*span\s+(\d+)$/.exec(style.col);
    const row = /^(\d+)\s*\/\s*span\s+(\d+)$/.exec(style.row);
    assert.ok(col && row, `"${title}" has no grid placement: ${JSON.stringify(style)}`);
    return { x: Number(col[1]) - 1, y: Number(row[1]) - 1, w: Number(col[2]), h: Number(row[2]) };
  };
  const titles = ['Open tasks', 'Tasks by status', 'Status mix', 'Tasks', 'Note'];
  const overlaps = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  // The first widget that has a free column to its right, so it can grow.
  const roomy = async (candidates) => {
    for (const title of candidates) {
      const p = await pos(title);
      if (p.x + p.w < 12) return title;
    }
    throw new Error('no widget has room to grow to the right');
  };
  const liveText = async () => (await page.locator('.dash-live').textContent()).trim();

  await page.locator('.dash-toolbar').getByRole('button', { name: 'Edit', exact: true }).click();
  await page.locator('.dash-toolbar').getByRole('button', { name: 'Done', exact: true }).waitFor();

  // Tall enough that the whole grid is on screen: the drag targets the first
  // cell while the widget being dragged sits at the bottom.
  await page.setViewportSize({ width: 1200, height: 1800 });
  // Drag 'Note' by its head so its top-left corner lands in the first cell.
  const note = card('Note');
  const head = await note.locator('.dash-widget-head').boundingBox();
  const noteBox = await note.boundingBox();
  const gridBox = await page.locator('.dash-grid').boundingBox();
  const startX = head.x + 12; // left of the title, clear of the menu button
  const startY = head.y + head.height / 2;
  const grabX = startX - noteBox.x;
  const grabY = startY - noteBox.y;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(gridBox.x + 10 + grabX, gridBox.y + 10 + grabY, { steps: 12 });
  await eventually(async () => page.locator('.dash-ghost').isVisible());
  await shot(page, '05-drag.png');
  await page.mouse.up();

  await eventually(async () => {
    const p = await pos('Note');
    return p.x === 0 && p.y === 0;
  });
  await eventually(async () => {
    const n = await storedByTitle('Note');
    return n.x === 0 && n.y === 0;
  });
  const layout = Object.fromEntries(await Promise.all(titles.map(async (title) => [title, await pos(title)])));
  for (let i = 0; i < titles.length; i++) {
    for (let j = i + 1; j < titles.length; j++) {
      assert.equal(overlaps(layout[titles[i]], layout[titles[j]]), false,
        `"${titles[i]}" and "${titles[j]}" overlap`);
    }
  }
  const everyStored = await stored();
  assert.equal(everyStored.length, 5);
  for (const w of everyStored) {
    assert.equal(typeof w.x, 'number', `"${w.title}" has no stored x`);
    assert.equal(typeof w.y, 'number', `"${w.title}" has no stored y`);
  }
  await shot(page, '06-after-move.png');

  // Drag the corner of a widget one column right and 84px (one row) down.
  const resizeTitle = await roomy(['Tasks by status', 'Status mix', 'Open tasks', 'Tasks', 'Note']);
  const sizeBefore = await storedByTitle(resizeTitle);
  const resized = card(resizeTitle);
  await resized.hover();
  const grip = await resized.locator('.dash-resize').boundingBox();
  const grid = await page.locator('.dash-grid').boundingBox();
  const colW = (grid.width - 11 * 12) / 12;
  const gripX = grip.x + grip.width / 2;
  const gripY = grip.y + grip.height / 2;
  await page.mouse.move(gripX, gripY);
  await page.mouse.down();
  await page.mouse.move(gripX + colW + 12, gripY + 84, { steps: 10 });
  await page.mouse.up();
  await eventually(async () => {
    const s = await storedByTitle(resizeTitle);
    return s.w === sizeBefore.w + 1 && s.h === sizeBefore.h + 1;
  });

  // Keyboard: Alt+arrows move the focused widget one cell, Alt+Shift+arrows resize it.
  const keyTitle = await roomy(['Open tasks', 'Tasks by status', 'Status mix', 'Tasks', 'Note']);
  const k0 = await pos(keyTitle);
  await card(keyTitle).focus();
  await page.keyboard.press('Alt+ArrowRight');
  await eventually(async () => (await pos(keyTitle)).x === k0.x + 1);
  const k1 = await pos(keyTitle);
  await eventually(async () => (await liveText()) === `Moved to column ${k1.x + 1}, row ${k1.y + 1}`);

  await card(keyTitle).focus();
  await page.keyboard.press('Alt+Shift+ArrowDown');
  await eventually(async () => (await pos(keyTitle)).h === k1.h + 1);
  const k2 = await pos(keyTitle);
  await eventually(async () => (await liveText()) === `Size ${k2.w} × ${k2.h}`);

  // After Done the stored widget matches what is on screen.
  await page.locator('.dash-toolbar').getByRole('button', { name: 'Done', exact: true }).click();
  await page.locator('.dash-toolbar').getByRole('button', { name: 'Edit', exact: true }).waitFor();
  const kEnd = await pos(keyTitle);
  await eventually(async () => {
    const s = await storedByTitle(keyTitle);
    return s.x === kEnd.x && s.y === kEnd.y && s.w === kEnd.w && s.h === kEnd.h;
  });

  // e. Realtime: a new row and a changed row show up without a reload.
  await api('POST', '/api/pages', { parentId: collection.id, title: 'Task D', props: { status: 'todo', points: 2 } });
  await api('PATCH', `/api/pages/${taskC.id}`, { props: { status: 'todo', points: 8 } });
  await eventually(async () => (await metricText('Open tasks')) === '4');
  await eventually(async () => (await card('Tasks').locator('tr.dash-table-row', { hasText: 'Task D' }).count()) === 1);
  await shot(page, '02-live-update.png');

  // f. A second member, and a private page above the collection.
  const reader = { name: 'Reader', email: 'reader@example.test', password: randomUUID() };
  await api('POST', '/api/users', {
    ...reader, workspaces: [{ id: workspace.id, role: 'member' }],
  });
  const readerContext = await browser.newContext({ viewport: { width: 1200, height: 900 }, locale: 'en-US' });
  const login = await readerContext.request.fetch(`${base}/api/login`, {
    method: 'POST', data: { email: reader.email, password: reader.password },
  });
  assert(login.ok(), `login: HTTP ${login.status()}`);

  const shelf = await api('POST', '/api/pages', { title: 'Private shelf', workspaceId: workspace.id });
  await api('PATCH', `/api/pages/${shelf.id}`, { visibility: 'private' });
  await api('PATCH', `/api/pages/${collection.id}`, { parentId: shelf.id });

  const readerPage = await readerContext.newPage();
  readerPage.setDefaultTimeout(15000);
  await readerPage.goto(`${base}/p/${dashboardId}`);
  await readerPage.locator('.dash').waitFor();
  const noAccess = 'No access to this data, or it no longer exists.';
  // Metric, bar, pie and table read the collection; the text widget does not.
  await eventually(async () => await readerPage.locator('.dash-error', { hasText: noAccess }).count() === 4);
  const readerCard = (title) => readerPage.locator('.dash-widget').filter({ has: readerPage.getByText(title, { exact: true }) });
  assert.equal((await readerCard('Note').locator('.dash-text').textContent()).trim(), 'Reviewed every Monday.');
  await shot(readerPage, '03-no-access.png');

  const query = await readerContext.request.fetch(`${base}/api/dashboards/${dashboardId}/query`, {
    method: 'POST', data: { widgets: (await api('GET', `/api/dashboards/${dashboardId}`)).widgets },
  });
  assert(query.ok(), `query: HTTP ${query.status()}`);
  const queryText = await query.text();
  for (const key of ['"value"', '"groups"', '"rows"']) {
    assert.equal(queryText.includes(key), false, `reader's query response must not contain ${key}`);
  }
  await readerContext.close();

  // g. Export as Markdown, as the admin.
  const exported = await context.request.get(`${base}/api/export/${dashboardId}`);
  assert(exported.ok(), `export: HTTP ${exported.status()}`);
  const markdown = await exported.text();
  assert.ok(markdown.includes('Delivery dashboard'), 'export names the dashboard');
  assert.ok(markdown.includes('Delivery tasks'), 'export names the source collection');

  console.log('Dashboard: create from the sidebar, a suggestion, the panel for five widget types, persistence, free placement by drag, resize and keyboard, table navigation, live updates, no-access for a member, and Markdown export.');
});
