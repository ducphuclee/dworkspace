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

  // c. Empty state, then build five widgets in edit mode.
  await page.getByText('This dashboard has no widgets yet.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Edit dashboard', exact: true }).click();

  // Opens the editor from the toolbar's Add widget menu and saves it.
  const addWidget = async (menuName, fill) => {
    await page.getByRole('button', { name: 'Add widget', exact: true }).click();
    await page.locator('.add-menu').getByRole('button', { name: menuName, exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Edit widget' });
    await dialog.waitFor();
    await fill(dialog);
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
  };
  const pickSource = async (dialog, title) => {
    await dialog.locator('#dash-widget-title').fill(title);
    await dialog.locator('#dash-widget-source').selectOption({ label: 'Delivery tasks' });
  };
  // Schema loads after the source is chosen; the group-by options are the signal.
  const waitForStatus = (dialog) => dialog.locator('option', { hasText: 'Status' }).first().waitFor({ state: 'attached' });

  await addWidget('Metric', async (dialog) => {
    await pickSource(dialog, 'Open tasks');
    await dialog.getByRole('button', { name: 'Add filter', exact: true }).click();
    const row = dialog.locator('.dash-editor-row').first();
    await row.locator('select[aria-label="Property"] option', { hasText: 'Status' }).waitFor({ state: 'attached' });
    await row.getByRole('combobox', { name: 'Property', exact: true }).selectOption('status');
    await row.getByRole('combobox', { name: 'Condition', exact: true }).selectOption('is_not');
    await row.getByRole('combobox', { name: 'Value', exact: true }).selectOption({ label: 'Done' });
  });
  await addWidget('Bar chart', async (dialog) => {
    await pickSource(dialog, 'Tasks by status');
    await waitForStatus(dialog);
    await dialog.locator('#dash-widget-group').selectOption({ label: 'Status' });
  });
  await addWidget('Pie chart', async (dialog) => {
    await pickSource(dialog, 'Status mix');
    await waitForStatus(dialog);
    await dialog.locator('#dash-widget-group').selectOption({ label: 'Status' });
  });
  await addWidget('Table', async (dialog) => {
    await pickSource(dialog, 'Tasks');
    await dialog.getByRole('checkbox', { name: 'Status', exact: true }).waitFor();
    await dialog.getByRole('checkbox', { name: 'Status', exact: true }).check();
    await dialog.getByRole('checkbox', { name: 'Points', exact: true }).check();
  });
  await addWidget('Text', async (dialog) => {
    await dialog.locator('#dash-widget-title').fill('Note');
    await dialog.locator('#dash-widget-text').fill('Reviewed every Monday.');
  });
  await page.getByRole('button', { name: 'Done', exact: true }).click();

  // d. Checks on the rendered dashboard.
  const card = (title) => page.locator('.dash-widget').filter({ has: page.getByText(title, { exact: true }) });
  const metricText = async (title) =>
    (await card(title).locator('.dash-metric').textContent({ timeout: 1000 }).catch(() => '')).trim();

  await eventually(async () => await page.locator('.dash-widget').count() === 5);
  await eventually(async () => await metricText('Open tasks') === '2');
  await eventually(async () => (await card('Status mix').locator('.dash-legend-label').count()) === 3);
  const legend = (await card('Status mix').locator('.dash-legend-label').allTextContents()).map((s) => s.trim());
  assert.deepEqual(legend.sort(), ['Doing', 'Done', 'To do']);
  await eventually(async () => (await card('Tasks').locator('.dash-table-link').count()) === 3);
  const tableRows = (await card('Tasks').locator('.dash-table-link').allTextContents()).map((s) => s.trim());
  assert.deepEqual(tableRows.sort(), ['Task A', 'Task B', 'Task C']);
  await shot(page, '01-dashboard.png');

  // The layout and widgets were saved; a reload shows the same thing.
  await eventually(async () => (await api('GET', `/api/dashboards/${dashboardId}`)).widgets.length === 5);
  await page.reload();
  await eventually(async () => await page.locator('.dash-widget').count() === 5);
  await eventually(async () => await metricText('Open tasks') === '2');
  assert.equal((await api('GET', `/api/dashboards/${dashboardId}`)).widgets.length, 5);

  // e. Realtime: a new row and a changed row show up without a reload.
  await api('POST', '/api/pages', { parentId: collection.id, title: 'Task D', props: { status: 'todo', points: 2 } });
  await api('PATCH', `/api/pages/${taskC.id}`, { props: { status: 'todo', points: 8 } });
  await eventually(async () => await metricText('Open tasks') === '4');
  await eventually(async () => (await card('Tasks').locator('.dash-table-link', { hasText: 'Task D' }).count()) === 1);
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

  console.log('Dashboard: create from the sidebar, five widget types, persistence, live updates, no-access for a member, and Markdown export.');
});
