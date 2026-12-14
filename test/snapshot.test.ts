// Offline tests: no models needed. Uses a headless browser on the fixture shop.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser } from 'playwright-core';
import { Tab, snapshot, clickEl, typeEl, selectEl, settle, pageText } from '../src/browser.ts';
import { formatSnapshot, describeEl } from '../src/format.ts';
import { shellSplit } from '../examples/ollama-agent.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let server: Server;
let browser: Browser;
let url = '';

before(async () => {
  const html = readFileSync(join(ROOT, 'test', 'fixtures', 'shop.html'));
  server = createServer((_, res) => res.end(html));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as any).port}/shop.html`;
  for (const opts of [{ channel: 'chrome' }, {}]) {
    try {
      browser = await chromium.launch(opts);
      break;
    } catch {}
  }
  assert.ok(browser, 'needs Chrome or Playwright Chromium (sfb install)');
});

after(async () => {
  await browser?.close();
  server?.close();
});

async function freshTab(): Promise<Tab> {
  const page = await browser.newPage();
  const tab = new Tab(page);
  await page.goto(url + '?t=' + Math.random());
  await settle(tab);
  return tab;
}

test('modal dialog restricts the snapshot to its controls', async () => {
  const tab = await freshTab();
  const s = await snapshot(tab);
  assert.equal(s.dialog, true);
  assert.deepEqual(s.els.map((e) => e.name), ['Accept all', 'Reject non-essential']);
  await tab.page.close();
});

test('controls, states, shadow DOM, select options, duplicate-name context', async () => {
  const tab = await freshTab();
  await clickEl(tab, (await snapshot(tab)).els[0]);
  await settle(tab);
  const s = await snapshot(tab);
  const by = (n: string) => s.els.find((e) => e.name === n)!;
  assert.equal(by('Search products').role, 'searchbox');
  assert.equal(by('Laptops').checked, false);
  assert.equal(by('Live chat').role, 'button', 'button inside an open shadow root is found');
  assert.ok(by('Sort by').options!.includes('Price: low to high'));
  const details = s.els.filter((e) => e.name === 'View details');
  assert.equal(details.length, 9);
  assert.ok(details.every((e) => e.ctx), 'repeated links get context');
  assert.ok(s.els.some((e) => e.name === 'Returns policy' && e.pos > 0), 'far elements are indexed with their position');
  const text = formatSnapshot(s);
  assert.match(text, /\[\d+\] checkbox "Laptops" \[unchecked\]/);
  assert.match(text, /\(in: Aero 13 Laptop\)/);
  await tab.page.close();
});

test('type, select, check and read back', async () => {
  const tab = await freshTab();
  await clickEl(tab, (await snapshot(tab)).els[0]);
  let s = await snapshot(tab);
  await typeEl(tab, s.els.find((e) => e.name === 'Search products')!, 'zen', { enter: true });
  await settle(tab);
  s = await snapshot(tab);
  assert.match(s.headings.join(' '), /Results for "zen" \(2\)/);
  await selectEl(tab, s.els.find((e) => e.name === 'Sort by')!, 'price: low');
  await settle(tab);
  s = await snapshot(tab);
  assert.equal(s.els.find((e) => e.name === 'Sort by')!.value, 'Price: low to high');
  const text = await pageText(tab);
  assert.match(text, /# Results for "zen"/);
  assert.ok(text.indexOf('Zen Phone Mini') < text.indexOf('Zen Phone X'), 'sorted by price');
  await tab.page.close();
});

test('iframe controls and text are included', async () => {
  const tab = await freshTab();
  await clickEl(tab, (await snapshot(tab)).els[0]);
  await tab.page.evaluate(() => (location.hash = '#/account'));
  await settle(tab);
  const s = await snapshot(tab);
  const email = s.els.find((e) => e.name === 'Your email');
  assert.ok(email, 'input inside the iframe is indexed');
  await typeEl(tab, email!, 'x@y.z');
  await clickEl(tab, s.els.find((e) => e.name === 'Subscribe')!);
  await settle(tab);
  assert.equal(await tab.page.evaluate(() => (window as any).APP.newsletter), 'x@y.z');
  await tab.page.close();
});

test('stale ids are re-resolved after a re-render', async () => {
  const tab = await freshTab();
  await clickEl(tab, (await snapshot(tab)).els[0]);
  const s = await snapshot(tab);
  const audio = s.els.find((e) => e.name === 'Audio')!;
  await tab.page.evaluate(() => {
    // Re-render the filter list: old nodes are detached.
    const fs = document.querySelector('fieldset')!;
    fs.outerHTML = fs.outerHTML;
  });
  await clickEl(tab, audio);
  assert.equal(await tab.page.evaluate(() => (document.querySelector('input[value=audio]') as HTMLInputElement).checked), true);
  await tab.page.close();
});

test('describeEl and shellSplit', () => {
  assert.equal(describeEl({ role: 'textbox', name: 'Email', value: '' }), 'textbox "Email" (empty)');
  assert.deepEqual(shellSplit(`do "Search for 'x y'" --data a=b\\ c ''`), ['do', "Search for 'x y'", '--data', 'a=b c', '']);
});
