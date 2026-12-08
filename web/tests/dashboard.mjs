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
    await pop.locator('.fs-add option', { hasText: 'Status' }).waitFor({ state: 'attached' });
    await pop.locator('.fs-add').selectOption({ label: 'Status' });
    const row = pop.locator('.fs-filter').first();
    await row.locator('.fs-op').selectOption('is_not');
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

  console.log('Dashboard: create from the sidebar, a suggestion, the panel for five widget types, persistence, table navigation, live updates, no-access for a member, and Markdown export.');
});
