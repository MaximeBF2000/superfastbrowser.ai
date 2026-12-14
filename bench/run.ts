// Benchmark: runs `sfb do` on a local test shop and verifies the resulting app state.
//   node bench/run.ts [--only 3,4] [--repeat 2] [--verbose]
import { createServer } from 'node:http';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = process.env.SFB_BIN ? [process.env.SFB_BIN] : [process.execPath, join(ROOT, 'src', 'cli.ts')];

interface Task {
  name: string;
  goals: string[];
  data?: Record<string, string>;
  check: string; // JS expression evaluated in the page; must be truthy
  path?: string;
  allowRisky?: boolean;
}

const TASKS: Task[] = [
  { name: 'cookie-accept', goals: ['Accept the cookies'], check: `APP.cookie === 'accepted'` },
  { name: 'reject-and-search', goals: ["Reject non-essential cookies, then search the store for 'phone'"], check: `APP.cookie === 'rejected' && /phone/i.test(document.getElementById('results-title').textContent)` },
  { name: 'filter-sort', goals: ['Dismiss the cookie banner', 'Show only laptops, sorted by price from low to high'], check: `document.querySelector('input[value=laptop]').checked && document.getElementById('sort').value === 'price-asc'` },
  { name: 'cheapest-in-stock', goals: ['Close the cookie popup', 'Find the cheapest laptop that is in stock and add it to the cart'], check: `APP.cart.length === 1 && APP.cart[0].id === 1` },
  { name: 'qty', goals: ['Accept cookies', 'Add 2 Pulse Earbuds to the cart'], check: `APP.cart.some(c => c.id === 6 && c.qty === 2)` },
  { name: 'custom-dropdown', goals: ['Accept cookies', 'Open the Zen Phone X product page', 'Pick the Ocean blue color and add it to the cart'], check: `APP.cart.some(c => c.id === 4 && c.color === 'Ocean blue')` },
  {
    name: 'checkout-long',
    goals: ['Accept cookies', 'Add the Pulse Earbuds to the cart', 'Go to the cart and proceed to checkout', 'Fill in the checkout form with express shipping, accept the terms and place the order'],
    data: { full_name: 'Ada Lovelace', email: 'ada@example.com', city: 'London' },
    allowRisky: true,
    check: `APP.orders.length === 1 && APP.orders[0].ship.startsWith('Express') && APP.orders[0].email === 'ada@example.com' && APP.orders[0].items.some(i => i.id === 6)`,
  },
  { name: 'login', goals: ['Accept cookies', 'Sign in to the account'], data: { username: 'alice', password: 'test-pass-123' }, check: `APP.login === 'alice' && /Welcome/.test(document.getElementById('login-msg').textContent)` },
  { name: 'iframe-newsletter', goals: ['Accept cookies', 'Subscribe to the newsletter with bob@example.com'], check: `APP.newsletter === 'bob@example.com'` },
  { name: 'shadow-chat', goals: ['Accept cookies', "Open the live chat and send the message 'Where is my order?'"], check: `APP.chat === 'Where is my order?'` },
  { name: 'find-info-page', goals: ['Accept cookies', 'Open the page that explains the returns policy'], check: `location.hash === '#/returns'` },
];

// Held-out real-world tasks: never used for tuning. Live sites change; failures are informative.
const REAL: (Task & { url: string })[] = [
  { name: 'wiki-hop', url: 'https://en.wikipedia.org/wiki/Main_Page', goals: ["Search Wikipedia for 'Ada Lovelace'", 'From her article, open the article about the Analytical Engine'], check: `/analytical.engine/i.test(location.pathname)` },
  { name: 'hn-more', url: 'https://news.ycombinator.com/', goals: ['Go to the next page of stories'], check: `/[?&]p=2/.test(location.search)` },
  { name: 'gh-issues', url: 'https://github.com/microsoft/playwright', goals: ["Open the repository's Issues tab"], check: `location.pathname.includes('/issues') || /^Issues/.test(document.title)` },
  { name: 'py-json', url: 'https://docs.python.org/3/', goals: ['Open the Library Reference', 'Open the page documenting the json module'], check: `location.pathname.endsWith('/library/json.html')` },
  { name: 'herokuapp-dropdown', url: 'https://the-internet.herokuapp.com/dropdown', goals: ['Select Option 2 in the dropdown'], check: `document.getElementById('dropdown').value === '2'` },
  { name: 'herokuapp-checkboxes', url: 'https://the-internet.herokuapp.com/checkboxes', goals: ['Check checkbox 1 and uncheck checkbox 2'], check: `(() => { const c = document.querySelectorAll('#checkboxes input'); return c[0].checked && !c[1].checked; })()` },
  { name: 'herokuapp-add', url: 'https://the-internet.herokuapp.com/add_remove_elements/', goals: ['Add three elements'], check: `document.querySelectorAll('#elements button').length === 3` },
  { name: 'demoqa-form', url: 'https://demoqa.com/text-box', goals: ['Fill in the form and submit it'], data: { full_name: 'Grace Hopper', email: 'grace@example.com', current_address: '1 Navy Way', permanent_address: '2 Cobol St' }, check: `/Grace Hopper/.test(document.getElementById('output')?.innerText || '')` },
  { name: 'mdn-search', url: 'https://developer.mozilla.org/en-US/', goals: ["Search MDN for 'flexbox'", "Open the guide 'Basic concepts of flexbox'"], check: `/basic concepts of flexbox/i.test(document.title)` },
  { name: 'todomvc-fresh', url: 'https://todomvc.com/examples/react/dist/', goals: ["Add a todo 'call mom'", "Add a todo 'pay rent'", "Mark 'call mom' as completed"], check: `(() => { const li = [...document.querySelectorAll('.todo-list li')]; return li.length === 2 && li.find(l => l.innerText.includes('call mom'))?.classList.contains('completed') && !li.find(l => l.innerText.includes('pay rent'))?.classList.contains('completed'); })()` },
];

function sfb(args: string[], env: Record<string, string> = {}): Promise<{ out: string; code: number }> {
  // Async on purpose: the test server lives in this process and must keep serving.
  return new Promise((resolve) => {
    execFile(CLI[0], [...CLI.slice(1), ...args], { encoding: 'utf8', env: { ...process.env, ...env }, maxBuffer: 1 << 26 }, (err, stdout, stderr) => {
      resolve({ out: err ? (stdout || '') + (stderr || '') : stdout, code: err ? ((err as any).code ?? 1) : 0 });
    });
  });
}

async function main() {
  const argv = process.argv.slice(2);
  const only = argv.includes('--only') ? argv[argv.indexOf('--only') + 1].split(',') : null;
  const repeat = argv.includes('--repeat') ? +argv[argv.indexOf('--repeat') + 1] : 1;
  const verbose = argv.includes('--verbose');
  const real = argv.includes('--real');
  const suite: (Task & { url?: string })[] = real ? REAL : TASKS;
  const html = readFileSync(join(ROOT, 'test', 'fixtures', 'shop.html'));
  const server = createServer((_, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(html);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as any).port;
  const results: any[] = [];
  let n = 0;
  for (let rep = 0; rep < repeat; rep++) {
    for (const [i, t] of suite.entries()) {
      if (only && !only.includes(String(i + 1)) && !only.includes(t.name)) continue;
      const url = t.url || `http://127.0.0.1:${port}/shop.html?run=${Date.now()}-${n++}`;
      await sfb(['open', url, '-q']);
      // Fresh state for sites that keep it in storage.
      if (t.url) {
        await sfb(['eval', 'localStorage.clear(), sessionStorage.clear(), 1']);
        await sfb(['reload', '-q']);
      }
      const args = ['do', ...t.goals, '--json', '--no-cache'];
      for (const [k, v] of Object.entries(t.data || {})) args.push('--data', `${k}=${v}`);
      if (t.allowRisky) args.push('--allow-risky');
      const t0 = Date.now();
      const r = await sfb(args);
      const wall = Date.now() - t0;
      let res: any = {};
      try {
        res = JSON.parse(r.out);
      } catch {
        res = { status: 'crash', message: r.out.slice(0, 300) };
      }
      const chk = await sfb(['eval', `!!(${t.check})`, '--json']);
      const pass = chk.out.trim() === 'true';
      const row = { task: t.name, pass, status: res.status, steps: res.steps?.length, ms: wall, decide: res.ms?.decide, write: res.ms?.write, browser: res.ms?.browser, decisions: res.decisions, msg: pass ? '' : res.message };
      results.push(row);
      console.log(`${pass ? '✓' : '✗'} ${t.name.padEnd(20)} ${String(res.status).padEnd(18)} ${String(res.steps?.length ?? '-').padStart(2)} steps ${(wall / 1000).toFixed(2).padStart(6)}s  (decide ${res.ms?.decide}ms, write ${res.ms?.write}ms, browser ${res.ms?.browser}ms)${pass ? '' : '  ' + (res.message || '').slice(0, 140)}`);
      if (verbose || !pass) for (const s of res.steps || []) console.log(`      ${s.n}. ${s.action.slice(0, 110)} [${s.source} p=${s.conf}]${s.effect ? ' (' + s.effect + ')' : ''}`);
      if (!pass && verbose && res.candidates) for (const c of res.candidates) console.log(`      ? ${c.action.slice(0, 100)} p=${c.p}`);
    }
  }
  const passed = results.filter((r) => r.pass);
  const med = (a: number[]) => a.sort((x, y) => x - y)[Math.floor(a.length / 2)] ?? 0;
  console.log(`\n${passed.length}/${results.length} passed · median ${(med(results.map((r) => r.ms)) / 1000).toFixed(2)}s · total ${(results.reduce((a, r) => a + r.ms, 0) / 1000).toFixed(1)}s · ${results.reduce((a, r) => a + (r.steps || 0), 0)} steps`);
  mkdirSync(join(ROOT, 'bench', 'results'), { recursive: true });
  writeFileSync(join(ROOT, 'bench', 'results', `${new Date().toISOString().replace(/[:.]/g, '-')}.json`), JSON.stringify(results, null, 1));
  server.close();
}

main();
