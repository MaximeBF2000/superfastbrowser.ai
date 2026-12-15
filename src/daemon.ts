// The warm daemon: owns the browser and keeps models resident.
// `sfb on` starts it; every CLI call is one HTTP request over a unix socket.
import type { ProfileMeta } from './chromeimport.ts';
import { splitUrlCreds } from './auth.ts';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, mkdirSync, unlinkSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve as resolvePath } from 'node:path';
import { type Config, loadConfig, SOCKET, HOME, TRACE_DIR } from './config.ts';
import { BrowserManager, type Session, type Tab, type El, snapshot, goto, normalizeUrl, settle, clickEl, typeEl, selectEl, scrollPage, hoverEl, uploadEl, pageText, showMarks } from './browser.ts';
import { Agent, findElement, askPage, extract, type DoOptions } from './agent.ts';
import { warmup, write } from './models.ts';
import { formatSnapshot, describeEl, fmtMs } from './format.ts';

interface Req {
  cmd: string;
  args: string[];
  opts: Record<string, any>;
  session?: string;
}
interface Res {
  ok: boolean;
  text?: string;
  data?: unknown;
  error?: string;
}

const PID_FILE = join(HOME, 'daemon.json');

class Daemon {
  cfg: Config;
  bm: BrowserManager;
  started = Date.now();
  lastUsed = Date.now();
  warm: { decider?: number; writer?: number; errors: string[] } = { errors: [] };
  server = createServer((req, res) => this.handle(req, res));

  constructor(cfg: Config) {
    this.cfg = cfg;
    this.bm = new BrowserManager(cfg);
  }

  async start() {
    mkdirSync(HOME, { recursive: true });
    if (process.platform !== 'win32' && existsSync(SOCKET)) unlinkSync(SOCKET);
    // Launch the browser and load models in parallel.
    const [, w] = await Promise.all([this.bm.launch(), warmup(this.cfg)]);
    this.warm = w;
    await new Promise<void>((r) => this.server.listen(SOCKET, r));
    writeFileSync(PID_FILE, JSON.stringify({ pid: process.pid, started: this.started, headed: this.cfg.headed, cdp: this.cfg.cdpUrl, profile: this.cfg.profile }));
    // Keep models resident while "on"; exit when idle.
    setInterval(() => {
      if (Date.now() - this.lastUsed > this.cfg.idleTimeoutMin * 60000) this.shutdown(false);
      else warmup(this.cfg).catch(() => {});
    }, 10 * 60000).unref();
    for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => this.shutdown(false));
  }

  async shutdown(unload: boolean) {
    try {
      await this.bm.close();
    } catch {}
    if (unload) {
      // Free the RAM: ask Ollama to unload the models now.
      const base = this.cfg.ollamaUrl.replace(/\/$/, '');
      await Promise.all([
        fetch(`${base}/api/generate`, { method: 'POST', body: JSON.stringify({ model: this.cfg.deciderModel, keep_alive: 0 }) }).catch(() => {}),
        this.cfg.writerModel && this.cfg.writerProvider === 'ollama' ? fetch(`${base}/api/generate`, { method: 'POST', body: JSON.stringify({ model: this.cfg.writerModel, keep_alive: 0 }) }).catch(() => {}) : null,
      ]);
    }
    try {
      unlinkSync(SOCKET);
    } catch {}
    try {
      unlinkSync(PID_FILE);
    } catch {}
    process.exit(0);
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    let out: Res;
    try {
      const body: Req = JSON.parse(Buffer.concat(chunks).toString() || '{}');
      this.lastUsed = Date.now();
      out = await this.dispatch(body);
    } catch (e) {
      out = { ok: false, error: (e as Error).message?.split('\n').slice(0, 3).join('\n') || String(e) };
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(out));
    if ((out.data as any)?.__shutdown) setTimeout(() => this.shutdown(!!(out.data as any).unload), 20);
  }

  private cfgFor(opts: Record<string, any>): Config {
    const c = { ...this.cfg };
    if (opts.maxOptions) c.maxOptions = +opts.maxOptions;
    if (opts.minConfidence) c.minConfidence = +opts.minConfidence;
    if (opts.decider) c.deciderModel = opts.decider;
    if (opts.writer) c.writerModel = opts.writer;
    return c;
  }

  async dispatch(r: Req): Promise<Res> {
    const name = r.session || 'default';
    const o = r.opts || {};
    // `https://user:pass@host/…` → credentials for that origin (memory only), clean URL onward,
    // so the password never reaches traces, snapshots or history.
    const args = r.args || [];
    const strip = async (u: unknown): Promise<unknown> => {
      if (typeof u !== 'string') return u;
      const c = splitUrlCreds(u);
      if (c.key) {
        this.bm.auth.set(c.key, c.user || '', c.pass || '');
        await this.bm.enableAuth();
      }
      return c.url;
    };
    if (r.cmd === 'open') args[0] = (await strip(args[0])) as string;
    if (r.cmd === 'tab' && args[0] === 'new') args[1] = (await strip(args[1])) as string;
    if (o.url) o.url = await strip(o.url);
    // Daemon-level commands (no session lock).
    switch (r.cmd) {
      case 'ping':
        return { ok: true, data: { pid: process.pid } };
      case 'status': {
        const sessions = [...this.bm.sessions.values()].map((s) => ({ name: s.name, tabs: s.tabs.length, url: s.active?.page.url() }));
        const data = { imported: this.bm.meta ? { ...this.bm.meta, readable: this.bm.readableCookies } : null, pid: process.pid, uptime: Date.now() - this.started, headed: this.cfg.headed, cdp: this.cfg.cdpUrl || null, profile: this.cfg.profile, decider: this.cfg.deciderModel, writer: this.cfg.writerModel, warm: this.warm, sessions };
        const text = [
          `on · pid ${process.pid} · up ${fmtMs(Date.now() - this.started)} · ${this.cfg.cdpUrl ? 'attached to ' + this.cfg.cdpUrl : this.cfg.headed ? 'headed' : 'headless'} · profile ${this.cfg.profile}`,
          `decider ${this.cfg.deciderModel}${this.warm.decider !== undefined ? ` (warm, last ${fmtMs(this.warm.decider)})` : ''} · writer ${this.cfg.writerModel || '(none)'}${this.warm.writer !== undefined ? ` (warm, last ${fmtMs(this.warm.writer)})` : ''}`,
          ...(this.bm.meta ? [importLine(this.bm.meta, this.bm.readableCookies)] : []),
          ...this.warm.errors.map((e) => `⚠ ${e}`),
          ...sessions.map((s) => `session ${s.name}: ${s.tabs} tab(s) · ${s.url}`),
        ].join('\n');
        return { ok: true, data, text };
      }
      case 'stop':
        return { ok: true, data: { __shutdown: true, unload: !o.keepModels }, text: o.keepModels ? 'off (models stay loaded in Ollama)' : 'off (browser closed, models unloaded)' };
      case 'auth': {
        const sub = args[0] || 'list';
        const auth = this.bm.auth;
        if (sub === 'set' || sub === 'add') {
          if (!args[1] || !o.user || o.password === undefined) throw new Error('Usage: sfb auth set <origin> --user <name> (--password-env VAR | --password-stdin | --password <p>) [--save]');
          const key = auth.set(args[1], String(o.user), String(o.password), !!o.save);
          await this.bm.enableAuth();
          const http = key.startsWith('http://') || key.startsWith('*://');
          return { ok: true, data: { origin: key, user: o.user, saved: !!o.save }, text: `✓ basic auth for ${key} as "${o.user}" (${o.save ? 'saved to disk, owner-only' : 'until `sfb off`'}). Sent only to that origin.${http ? '\n⚠ Over plain http the password is readable on the network; prefer https.' : ''}` };
        }
        if (sub === 'remove' || sub === 'rm') {
          if (!args[1]) throw new Error('Usage: sfb auth remove <origin>');
          const had = auth.remove(args[1]);
          return { ok: true, data: { removed: had }, text: had ? `removed credentials for ${args[1]}` : `no credentials for ${args[1]}` };
        }
        if (sub === 'clear') {
          const n = auth.clear();
          return { ok: true, data: { removed: n }, text: `removed ${n} credential(s)` };
        }
        const list = auth.list();
        return { ok: true, data: list, text: list.map((c) => `${c.origin}  user "${c.user}"${c.saved ? '  (saved)' : ''}`).join('\n') || '(no basic auth credentials)' };
      }
      case 'sessions': {
        const data = [...this.bm.sessions.values()].map((s) => ({ name: s.name, tabs: s.tabs.map((t) => t.page.url()) }));
        return { ok: true, data, text: data.map((s) => `${s.name}: ${s.tabs.join(', ')}`).join('\n') || '(no sessions)' };
      }
    }
    const session = await this.bm.session(name);
    return session.run(() => this.sessionCmd(session, r));
  }

  private el(tab: Tab, ref: string | undefined): El {
    if (!ref) throw new Error('Missing element reference (an id from the snapshot, like 12).');
    const id = Number(String(ref).replace(/^[@\[e]+|\]$/g, ''));
    if (!tab.snap) throw new Error('No snapshot yet. Run `sfb snapshot` first.');
    const el = tab.snap.els.find((e) => e.id === id);
    if (!el) throw new Error(`No element [${ref}] in the last snapshot (1..${tab.snap.els.length}). Take a new snapshot.`);
    return el;
  }

  /** Accept an id ("12") or a natural-language description ("the search box"). */
  private async target(tab: Tab, ref: string | undefined, cfg: Config): Promise<{ el: El; note: string }> {
    if (ref && /^[@\[e]?\d+\]?$/.test(ref.trim())) return { el: this.el(tab, ref), note: '' };
    if (!ref) throw new Error('Missing target: an element id or a description in quotes.');
    const t0 = Date.now();
    const found = await findElement(cfg, tab, ref);
    if (!found.length) throw new Error(`Nothing matching "${ref}" on the page.`);
    const best = found[0];
    if (best.p < 0.3) {
      throw new Error(`Ambiguous target "${ref}". Candidates:\n${found.map((f) => `[${f.el.id}] ${describeEl(f.el)} (p=${f.p.toFixed(2)})`).join('\n')}`);
    }
    return { el: best.el, note: ` (matched [${best.el.id}] ${describeEl(best.el, { href: false })}, p=${best.p.toFixed(2)}, ${fmtMs(Date.now() - t0)})` };
  }

  /** Common tail for action commands: settle, snapshot, report. */
  private async after(tab: Tab, what: string, o: Record<string, any>, t0: number, settleMs = 3000): Promise<Res> {
    await settle(tab, { maxMs: settleMs });
    const snap = await snapshot(tab);
    const extras: string[] = [];
    if (tab.lastDialog) {
      extras.push(`dialog auto-accepted: ${tab.lastDialog}`);
      tab.lastDialog = undefined;
    }
    if (tab.downloads.length) extras.push(`downloaded: ${tab.downloads.splice(0).join(', ')}`);
    const head = `✓ ${what} · ${fmtMs(Date.now() - t0)}${extras.length ? '\n' + extras.join('\n') : ''}`;
    const text = o.noSnap ? `${head}\nPage: ${snap.title} — ${snap.url}` : `${head}\n${formatSnapshot(snap, { max: o.max ? +o.max : 150 })}`;
    return { ok: true, text, data: { url: snap.url, title: snap.title, ms: Date.now() - t0, elements: o.noSnap ? undefined : snap.els.map(({ frame, ...e }) => e) } };
  }

  private async sessionCmd(s: Session, r: Req): Promise<Res> {
    const o = r.opts || {};
    const a = r.args || [];
    const cfg = this.cfgFor(o);
    let tab = s.active;
    const t0 = Date.now();
    switch (r.cmd) {
      case 'open': {
        if (!a[0]) throw new Error('Usage: sfb open <url>');
        if (o.newTab) tab = await this.bm.newTab(s);
        const g = await goto(tab, a[0]);
        if (g.basicAuth) {
          const origin = new URL(normalizeUrl(a[0])).origin;
          const had = this.bm.auth.header(origin + '/') !== null;
          return {
            ok: false,
            error: had
              ? `401 at ${origin}: the basic auth credentials were rejected. Ask the user to check them, then \`sfb auth set ${origin} --user <name> --password-env <VAR>\` and open it again.`
              : `401 at ${origin}: this page needs HTTP basic auth. Ask the user for the credentials, then \`sfb auth set ${origin} --user <name> --password-env <VAR>\` (or --password-stdin) and open it again.`,
          };
        }
        return this.after(tab, `opened ${tab.page.url()}`, o, t0, 500);
      }
      case 'snapshot': {
        const snap = await snapshot(tab);
        return { ok: true, text: formatSnapshot(snap, { max: o.max ? +o.max : (o.all ? 600 : 200), offscreen: !o.viewport, all: !!o.all }), data: { url: snap.url, title: snap.title, ms: snap.ms, elements: snap.els.map(({ frame, ...e }) => e) } };
      }
      case 'click':
      case 'dblclick':
      case 'rightclick': {
        const { el, note } = await this.target(tab, a[0], cfg);
        const how = await clickEl(tab, el, { double: r.cmd === 'dblclick', right: r.cmd === 'rightclick' });
        s.active = s.active; // popup handler may have switched tabs
        return this.after(s.active, `${r.cmd === 'click' ? 'clicked' : r.cmd} [${el.id}] ${describeEl(el, { href: false })}${how === 'js-click' ? ' (via DOM click)' : ''}${note}`, o, t0);
      }
      case 'hover': {
        const { el, note } = await this.target(tab, a[0], cfg);
        await hoverEl(tab, el);
        return this.after(tab, `hovered [${el.id}]${note}`, o, t0, 800);
      }
      case 'type':
      case 'fill': {
        if (a.length < 2) throw new Error('Usage: sfb type <id|"description"> "<text>" [--enter]');
        const { el, note } = await this.target(tab, a[0], cfg);
        const text = a.slice(1).join(' ');
        await typeEl(tab, el, text, { enter: !!o.enter, append: !!o.append, slow: !!o.slow });
        return this.after(tab, `typed ${JSON.stringify(text)} into [${el.id}] ${el.role} "${el.name}"${o.enter ? ' + Enter' : ''}${note}`, o, t0, o.enter ? 3000 : 1000);
      }
      case 'select': {
        if (a.length < 2) throw new Error('Usage: sfb select <id|"description"> "<option>"');
        const { el, note } = await this.target(tab, a[0], cfg);
        const chosen = await selectEl(tab, el, a.slice(1).join(' '));
        return this.after(tab, `selected ${JSON.stringify(chosen)} in [${el.id}]${note}`, o, t0);
      }
      case 'check':
      case 'uncheck': {
        const { el, note } = await this.target(tab, a[0], cfg);
        if (el.checked === (r.cmd === 'check')) return this.after(tab, `[${el.id}] already ${r.cmd}ed${note}`, o, t0, 100);
        await clickEl(tab, el);
        return this.after(tab, `${r.cmd}ed [${el.id}] ${describeEl(el, { href: false })}${note}`, o, t0);
      }
      case 'upload': {
        const { el, note } = await this.target(tab, a[0], cfg);
        const files = a.slice(1).map((f) => resolvePath(o.cwd || process.cwd(), f));
        await uploadEl(tab, el, files);
        return this.after(tab, `uploaded ${files.length} file(s) to [${el.id}]${note}`, o, t0);
      }
      case 'press': {
        if (!a[0]) throw new Error('Usage: sfb press <key> (e.g. Enter, Escape, Tab, ArrowDown, Control+a)');
        for (const k of a) await tab.page.keyboard.press(k);
        return this.after(tab, `pressed ${a.join(' ')}`, o, t0);
      }
      case 'keys': {
        await tab.page.keyboard.type(a.join(' '));
        return this.after(tab, `typed keys ${JSON.stringify(a.join(' '))}`, o, t0, 1000);
      }
      case 'scroll': {
        const dir = (a[0] || 'down') as 'down' | 'up' | 'top' | 'bottom';
        if (!['down', 'up', 'top', 'bottom'].includes(dir)) throw new Error('Usage: sfb scroll [down|up|top|bottom] [pixels] [--in <id>]');
        const r2 = await scrollPage(tab, dir, a[1] ? +a[1] : undefined, o.in ? this.el(tab, o.in) : undefined);
        return this.after(tab, `scrolled ${dir} ${r2.scrolled}px (${r2.target})`, o, t0, 800);
      }
      case 'back':
        await tab.page.goBack({ waitUntil: 'domcontentloaded', timeout: 15000 });
        return this.after(tab, 'went back', o, t0);
      case 'forward':
        await tab.page.goForward({ waitUntil: 'domcontentloaded', timeout: 15000 });
        return this.after(tab, 'went forward', o, t0);
      case 'reload':
        await tab.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
        return this.after(tab, 'reloaded', o, t0);
      case 'wait': {
        const what = a.join(' ');
        if (!what) await settle(tab, { maxMs: 5000 });
        else if (/^\d+$/.test(what)) await new Promise((res) => setTimeout(res, +what));
        else if (o.gone) await tab.page.getByText(what).first().waitFor({ state: 'hidden', timeout: +(o.timeout || 15000) });
        else await tab.page.getByText(what).first().waitFor({ timeout: +(o.timeout || 15000) });
        return this.after(tab, `waited for ${what || 'page to settle'}`, o, t0, 500);
      }
      case 'do': {
        const goals = a.filter(Boolean);
        if (!goals.length) throw new Error('Usage: sfb do "<goal>" ["<next goal>" ...] [--url <start url>] [--data key=value ...]');
        const data: Record<string, string> = {};
        for (const kv of ([] as string[]).concat(o.data || [])) {
          const i = kv.indexOf('=');
          if (i > 0) data[kv.slice(0, i).trim()] = kv.slice(i + 1);
        }
        const dopt: DoOptions = { goals, task: o.task, data, maxSteps: o.maxSteps ? +o.maxSteps : cfg.maxSteps, allowRisky: !!o.allowRisky, cache: !o.noCache, url: o.url };
        const agent = new Agent(cfg, tab);
        const res = await agent.run(dopt);
        // The tab may have changed (popup).
        return { ok: true, data: res, text: renderDo(res, !!o.verbose) };
      }
      case 'find': {
        const desc = a.join(' ');
        const found = await findElement(cfg, tab, desc, o.n ? +o.n : 3);
        return { ok: true, data: found.map((f) => ({ id: f.el.id, p: f.p, element: describeEl(f.el) })), text: found.map((f) => `[${f.el.id}] ${describeEl(f.el)}  p=${f.p.toFixed(2)}`).join('\n') + `\n(${fmtMs(Date.now() - t0)})` };
      }
      case 'ask': {
        const choices = o.choices ? String(o.choices).split('|').map((x) => x.trim()) : undefined;
        const r2 = await askPage(cfg, tab, a.join(' '), choices);
        const text = choices ? `${r2.answer}  (p=${r2.p.toFixed(2)}; ${Object.entries(r2.probabilities!).map(([k, v]) => `${k}: ${v}`).join(', ')}) · ${fmtMs(Date.now() - t0)}` : `${r2.answer ? 'yes' : 'no'}  (p_yes=${r2.p.toFixed(3)}) · ${fmtMs(Date.now() - t0)}`;
        return { ok: true, data: r2, text };
      }
      case 'read': {
        const text = await pageText(tab, { maxChars: o.max ? +o.max : 8000, viewportOnly: !!o.viewport, selector: o.selector });
        return { ok: true, data: { url: tab.page.url(), title: await tab.page.title(), text }, text: `Page: ${await tab.page.title()} — ${tab.page.url()}\n${text}` };
      }
      case 'extract': {
        const r2 = await extract(cfg, tab, a.join(' '), o.schema, o.max ? +o.max : undefined);
        return { ok: true, data: r2.data ?? { raw: r2.raw }, text: JSON.stringify(r2.data ?? { raw: r2.raw }, null, 1) + `\n(${fmtMs(Date.now() - t0)})` };
      }
      case 'screenshot': {
        if (o.marks) {
          await snapshot(tab);
          await showMarks(tab, true);
        }
        const p = a[0] ? resolvePath(o.cwd || process.cwd(), a[0]) : join(HOME, 'shots', `${Date.now()}.png`);
        mkdirSync(join(p, '..'), { recursive: true });
        await tab.page.screenshot({ path: p, fullPage: !!o.full });
        if (o.marks) await showMarks(tab, false);
        return { ok: true, data: { path: p }, text: `screenshot saved: ${p}` };
      }
      case 'eval': {
        const v = await tab.page.evaluate(`(async () => (${a.join(' ')}))()`);
        return { ok: true, data: v, text: typeof v === 'string' ? v : JSON.stringify(v, null, 1) };
      }
      case 'url':
        return { ok: true, data: { url: tab.page.url(), title: await tab.page.title() }, text: `${await tab.page.title()} — ${tab.page.url()}` };
      case 'tabs': {
        const list = await Promise.all(s.tabs.map(async (t, i) => `${t === s.active ? '*' : ' '} ${i + 1}. ${await t.page.title().catch(() => '')} — ${t.page.url()}`));
        return { ok: true, data: s.tabs.map((t) => t.page.url()), text: list.join('\n') };
      }
      case 'tab': {
        const sub = a[0];
        if (sub === 'new') {
          const t = await this.bm.newTab(s, a[1]);
          return this.after(t, `new tab${a[1] ? ' ' + a[1] : ''}`, o, t0, 500);
        }
        if (sub === 'close') {
          const idx = a[1] ? +a[1] - 1 : s.tabs.indexOf(s.active);
          await s.tabs[idx]?.page.close();
          s.tabs = s.tabs.filter((t) => !t.page.isClosed());
          if (!s.tabs.length) await this.bm.newTab(s);
          s.active = s.tabs.includes(s.active) ? s.active : s.tabs[s.tabs.length - 1];
          return this.after(s.active, 'closed tab', o, t0, 100);
        }
        const idx = +sub - 1;
        if (!s.tabs[idx]) throw new Error(`No tab ${sub}. Use \`sfb tabs\`.`);
        s.active = s.tabs[idx];
        await s.active.page.bringToFront();
        return this.after(s.active, `switched to tab ${sub}`, o, t0, 100);
      }
      case 'close': {
        for (const t of s.tabs) await t.page.close().catch(() => {});
        this.bm.sessions.delete(s.name);
        return { ok: true, text: `closed session ${s.name}` };
      }
      case 'write': {
        const r2 = await write(cfg, 'You are a concise assistant.', a.join(' '));
        return { ok: true, text: r2.text };
      }
    }
    throw new Error(`Unknown command: ${r.cmd}. Run \`sfb help\`.`);
  }
}

export function renderDo(r: import('./agent.ts').DoResult, verbose: boolean): string {
  const icon = r.status === 'done' ? '✓' : r.status === 'needs_confirmation' ? '⚠' : '✗';
  const lines: string[] = [];
  lines.push(`${icon} ${r.status.toUpperCase()} · ${r.steps.length} steps · ${fmtMs(r.ms.total)} (decide ${fmtMs(r.ms.decide)}, write ${fmtMs(r.ms.write)}, browser ${fmtMs(r.ms.browser)}; ${r.decisions} decisions${r.cachedSteps ? `, ${r.cachedSteps} replayed from cache` : ''})`);
  lines.push(r.message);
  if (r.steps.length) {
    lines.push('Steps:');
    for (const s of r.steps) lines.push(`  ${s.n}. ${s.action}${s.source === 'cache' ? ' [cache]' : ` [p=${s.conf.toFixed(2)}]`}${s.effect ? ` (${s.effect})` : ''}${verbose ? ` ${s.decideMs ?? 0}ms+${s.writeMs ?? 0}ms+${s.actMs}ms` : ''}`);
  }
  if (r.pending) lines.push(`Pending (needs confirmation): [${r.pending.id}] ${r.pending.action}`);
  if (r.candidates && r.status !== 'done') {
    lines.push('Top candidates:');
    for (const c of r.candidates.slice(0, 5)) lines.push(`  ${c.id ? `[${c.id}] ` : ''}${c.action}  p=${c.p}`);
  }
  if (r.dialog) lines.push(`Dialog auto-accepted: ${r.dialog}`);
  if (r.downloads?.length) lines.push(`Downloads: ${r.downloads.join(', ')}`);
  if (r.snapshot) lines.push(r.snapshot);
  lines.push(`(trace: ${r.trace})`);
  return lines.join('\n');
}

export async function runDaemon(overrides: Partial<Config>) {
  const cfg = loadConfig(overrides);
  const d = new Daemon(cfg);
  process.on('uncaughtException', (e) => console.error('[sfb] uncaught', e));
  process.on('unhandledRejection', (e) => console.error('[sfb] unhandled', e));
  try {
    await d.start();
    console.error(`[sfb] daemon ready pid=${process.pid}`);
  } catch (e) {
    console.error(`[sfb] failed to start: ${(e as Error).message}`);
    try {
      writeFileSync(join(HOME, 'daemon.error'), (e as Error).message);
    } catch {}
    process.exit(1);
  }
}

export function listTraces(): string[] {
  try {
    return readdirSync(TRACE_DIR).filter((f) => f.endsWith('.jsonl')).sort();
  } catch {
    return [];
  }
}

export function readTrace(id: string): string {
  return readFileSync(join(TRACE_DIR, id.endsWith('.jsonl') ? id : id + '.jsonl'), 'utf8');
}

function importLine(m: ProfileMeta, readable?: number): string {
  const base = `chrome sessions imported ${m.importedAt.slice(0, 10)} · ${m.sites} site(s)${m.domains.length ? ' (' + m.domains.join(', ') + ')' : ''}`;
  if (readable === undefined) return base;
  // Chrome silently drops cookies it cannot decrypt (wrong Chrome build, keychain denied).
  if (m.cookies > 0 && readable < m.cookies * 0.5) return `⚠ ${base} · only ${readable}/${m.cookies} cookies readable: Chrome could not decrypt them. Use the same Google Chrome install you imported from (\`sfb config set browser <path>\`), allow keychain access if asked, then re-run \`sfb import chrome\`.`;
  return `${base} · ${readable}/${m.cookies} cookies readable`;
}
