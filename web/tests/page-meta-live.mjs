import assert from 'node:assert/strict';
import { eventually, withFixture } from './fixture.mjs';

// "The task does not update — its description and body" (Stockbook, 25/12).
// Reproduced on a row page left open in a browser while an agent writes:
//
//   1. the row is open, its description reads v1;
//   2. the agent sets it to v2 over MCP and reads v2 back;
//   3. the open page still showed v1 — nothing told it;
//   4. the person edited the description there and the browser saved its edit
//      of v1: the agent's v2 was gone, after a reload too.
//
// Covered here: that scenario, the agent's body / title / property reaching the
// open page, a second tab, and a tab that never heard of the change (its save
// is refused and it shows the current value instead of overwriting it).
await withFixture(async ({ page, context, api, base, path }) => {
  page.setDefaultTimeout(15000);
  const collectionId = path.split('/').pop();
  const { token } = await api('POST', '/api/tokens', { name: 'agent', scope: 'write' });
  const workspaceId = (await api('GET', `/api/pages/${collectionId}`)).workspaceId;
  async function tool(name, args) {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert(!body.error && !body.result?.isError, `${name}: ${JSON.stringify(body)}`);
    return body.result.content.map((c) => c.text).join('\n');
  }
  const row = await api('POST', '/api/pages', {
    parentId: collectionId, title: 'Live task', props: { status: 'todo' },
  });
  await api('PATCH', `/api/pages/${row.id}`, { description: 'v1' });
  const stored = () => api('GET', `/api/pages/${row.id}`);

  await page.goto(`${base}/p/${row.id}`);
  const desc = page.locator('.page-description textarea');
  await desc.waitFor();
  assert.equal(await desc.inputValue(), 'v1');

  // 2. The agent writes v2 and reads it back.
  await tool('update_page', { page_id: row.id, description: 'v2' });
  assert.equal((await stored()).description, 'v2');

  // 3. The open page shows it without a reload.
  await eventually(async () => (await desc.inputValue()) === 'v2');

  // 4. An edit made there builds on v2 and keeps it.
  await desc.click();
  await desc.press('End');
  await desc.pressSequentially(' edited');
  await eventually(async () => (await stored()).description === 'v2 edited');
  await page.reload();
  await desc.waitFor();
  assert.equal(await desc.inputValue(), 'v2 edited');
  assert.equal((await stored()).description, 'v2 edited');

  // The agent's title and property reach the open page too.
  await tool('update_page', { page_id: row.id, title: 'Renamed by the agent' });
  await eventually(async () => (await page.locator('textarea.page-title').inputValue()) === 'Renamed by the agent');
  await tool('set_properties', { page_id: row.id, properties: { status: 'done' } });
  await eventually(async () => (await page.locator('.row-props').innerText()).includes('Done'));
  assert.equal((await stored()).props.status, 'done');

  // The body: write_content in all three modes reaches the open editor.
  const editor = page.locator('.bn-editor');
  await tool('write_content', { page_id: row.id, workspace_id: workspaceId, mode: 'replace', markdown: 'Body from the agent' });
  await eventually(async () => (await editor.innerText()).includes('Body from the agent'));
  await tool('write_content', { page_id: row.id, workspace_id: workspaceId, mode: 'append', markdown: 'Appended line' });
  await tool('write_content', { page_id: row.id, workspace_id: workspaceId, mode: 'prepend', markdown: 'Prepended line' });
  await eventually(async () => {
    const text = await editor.innerText();
    return text.includes('Appended line') && text.includes('Prepended line') && text.includes('Body from the agent');
  });
  const md = await tool('get_page', { page_id: row.id });
  for (const line of ['Prepended line', 'Body from the agent', 'Appended line']) assert(md.includes(line), `get_page lacks ${line}`);
  assert(JSON.stringify((await stored()).content).includes('Appended line'));

  // A second tab follows the first one's edit.
  const second = await context.newPage();
  await second.goto(`${base}/p/${row.id}`);
  const desc2 = second.locator('.page-description textarea');
  await desc2.waitFor();
  await desc.fill('from tab one');
  await eventually(async () => (await stored()).description === 'from tab one');
  await eventually(async () => (await desc2.inputValue()) === 'from tab one');

  // A tab that never hears of a change (its event stream cut) must not save
  // its stale copy over the newer value: refused, told, and shown the current.
  const deaf = await context.newPage();
  await deaf.route('**/api/events', (route) => route.abort());
  await deaf.goto(`${base}/p/${row.id}`);
  const desc3 = deaf.locator('.page-description textarea');
  await desc3.waitFor();
  assert.equal(await desc3.inputValue(), 'from tab one');
  await tool('update_page', { page_id: row.id, description: 'agent v3' });
  await desc3.click();
  await desc3.press('End');
  await desc3.pressSequentially(' stale');
  await deaf.locator('.toast').filter({ hasText: 'This page was changed elsewhere' }).waitFor();
  await eventually(async () => (await desc3.inputValue()) === 'agent v3');
  assert.equal((await stored()).description, 'agent v3');

  console.log('Live page header: agent description/title/property/body, two tabs and a stale tab passed.');
});
