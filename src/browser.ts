// Browser layer: one warm browser, named sessions (each with its own tabs),
// atomic multi-frame snapshots, fast settle detection and element actions.
import { chromium, type BrowserContext, type Page, type Frame, type ElementHandle, type Request, type Browser } from 'playwright-core';
import { existsSync, mkdirSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { readProfileMeta, type ProfileMeta } from './chromeimport.ts';
import { AuthStore } from './auth.ts';
import { type Config, PROFILES_DIR, HOME } from './config.ts';
import { snapshotInPage, pageTextInPage, domQuietInPage, scrollInPage, marksInPage, type RawEl } from './pagescripts.ts';

export interface El extends RawEl {
  /** 1-based id shown to agents. */
  id: number;
  frame: Frame;
}

export interface Snapshot {
  url: string;
  title: string;
  els: El[];
  scrollY: number;
  scrollMax: number;
  vh: number;
  dialog: boolean;
  excerpt: string;
  headings: string[];
  alerts: string[];
  focusedIsText: boolean;
  truncated: number;
  ms: number;
}

export class Tab {
  page: Page;
  snap?: Snapshot;
  inflight = new Map<Request, number>();
  lastDialog?: string;
  downloads: string[] = [];
  constructor(page: Page) {
    this.page = page;
    page.on('request', (r) => {
      const t = r.resourceType();
      if (t === 'document' || t === 'xhr' || t === 'fetch' || t === 'script') this.inflight.set(r, Date.now());
    });
    const done = (r: Request) => this.inflight.delete(r);
    page.on('requestfinished', done);
    page.on('requestfailed', done);
    page.on('dialog', async (d) => {
      this.lastDialog = `${d.type()}: ${d.message()}`.slice(0, 300);
      await d.accept().catch(() => {});
    });
    page.on('download', async (dl) => {
      const dir = join(HOME, 'downloads');
      mkdirSync(dir, { recursive: true });
      const p = join(dir, `${Date.now()}-${dl.suggestedFilename()}`);
      await dl.saveAs(p).catch(() => {});
      this.downloads.push(p);
    });
  }
}

export class Session {
  name: string;
  tabs: Tab[] = [];
  active!: Tab;
  /** Serializes commands per session (parallel agents should use separate sessions). */
  private chain: Promise<unknown> = Promise.resolve();
  constructor(name: string) {
    this.name = name;
  }
  run<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.chain.then(fn, fn);
    this.chain = p.catch(() => {});
    return p;
  }
}

const AD_FRAME = /doubleclick|googlesyndication|adservice|amazon-adsystem|adnxs|taboola|outbrain|criteo|facebook\.com\/plugins|platform\.twitter|youtube\.com\/embed/i;

export class BrowserManager {
  cfg: Config;
  context!: BrowserContext;
  browser?: Browser | null;
  sessions = new Map<string, Session>();
  ua?: string;
  /** HTTP basic auth credentials, per origin. */
  auth = new AuthStore();
  private authRoute = false;
  /** Set when the profile holds sessions imported from Chrome. */
  meta: ProfileMeta | null = null;
  /** Imported cookies Chrome could actually decrypt (checked at launch). */
  readableCookies?: number;
  private claimed = new WeakSet<Page>();

  constructor(cfg: Config) {
    this.cfg = cfg;
  }

  async launch(): Promise<void> {
    const cfg = this.cfg;
    if (cfg.cdpUrl) {
      this.browser = await chromium.connectOverCDP(cfg.cdpUrl);
      this.context = this.browser.contexts()[0] || (await this.browser.newContext());
    } else {
      const dir = join(PROFILES_DIR, cfg.profile);
      mkdirSync(dir, { recursive: true });
      this.meta = readProfileMeta(cfg.profile);
      const imported = !!this.meta;
      const base = {
        headless: !cfg.headed,
        viewport: cfg.viewport,
        acceptDownloads: true,
        args: [`--window-size=${cfg.viewport.width},${cfg.viewport.height + 85}`, '--disable-blink-features=AutomationControlled', '--no-first-run', '--no-default-browser-check', '--disable-features=Translate,MediaRouter', '--disable-renderer-backgrounding', '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows'],
        // Imported Chrome sessions are encrypted with the OS keychain/keyring key: Playwright's
        // mock keychain and basic password store would make Chrome unable to read them.
        ignoreDefaultArgs: imported ? ['--enable-automation', '--use-mock-keychain', '--password-store=basic'] : ['--enable-automation'],
      };
      const attempts: Record<string, unknown>[] = [];
      if (isAbsolute(cfg.browser)) attempts.push({ executablePath: cfg.browser });
      // Only the user's Google Chrome holds the key for imported cookies.
      else if (imported) attempts.push({ channel: 'chrome' });
      else if (cfg.browser === 'auto') attempts.push({ channel: 'chrome' }, { channel: 'chromium' }, {}, { channel: 'msedge' });
      else attempts.push(cfg.browser === 'chromium' ? {} : { channel: cfg.browser });
      let lastErr: unknown;
      for (const a of attempts) {
        try {
          this.context = await chromium.launchPersistentContext(dir, { ...base, ...a });
          lastErr = undefined;
          break;
        } catch (e) {
          lastErr = e;
          if (String(e).includes('ProcessSingleton') || String(e).includes('already in use')) break;
        }
      }
      if (lastErr) {
        const msg = String((lastErr as Error).message || lastErr);
        if (/ProcessSingleton|already in use|SingletonLock/.test(msg)) throw new Error(`Browser profile "${cfg.profile}" is locked by another browser process. Run \`sfb stop\` or use --profile <other>.`);
        if (imported) throw new Error(`Profile "${cfg.profile}" holds sessions imported from Chrome and needs Google Chrome to run (set \`sfb config set browser <path to chrome>\` for a custom install).\n${msg.split('\n')[0]}`);
        throw new Error(`Could not launch a browser. Install Google Chrome, or run \`sfb install\` to download Chromium.\n${msg.split('\n')[0]}`);
      }
    }
    if (this.meta) this.readableCookies = (await this.context.cookies().catch(() => [])).length;
    if (cfg.block.length) {
      const block = new Set(cfg.block);
      await this.context.route('**/*', (route) => (block.has(route.request().resourceType()) ? route.abort() : route.fallback()));
    }
    await this.enableAuth();
    // Headless Chrome advertises itself in the UA; many sites then degrade or block. Patch it.
    const probe = this.context.pages()[0] || (await this.context.newPage());
    this.ua = await probe.evaluate(() => navigator.userAgent).catch(() => '');
    if (this.ua && this.ua.includes('HeadlessChrome')) {
      const ua = this.ua.replace('HeadlessChrome', 'Chrome');
      // Client hints (navigator.userAgentData, Sec-CH-UA headers) also say "HeadlessChrome".
      const hints: any = await probe
        .evaluate(async () => {
          const d = (navigator as any).userAgentData;
          if (!d) return null;
          const h = await d.getHighEntropyValues(['architecture', 'bitness', 'model', 'platformVersion', 'fullVersionList']);
          return { ...h, brands: d.brands, mobile: d.mobile, platform: d.platform };
        })
        .catch(() => null);
      const fix = (l: any[] | undefined) => (l || []).map((b) => ({ brand: String(b.brand).replace('HeadlessChrome', 'Google Chrome'), version: b.version }));
      // The probe page is about:blank (not a secure context: no userAgentData), so build the
      // hints from the browser version when they can't be read.
      const full = (ua.match(/Chrome\/([\d.]+)/) || [])[1] || '';
      const major = full.split('.')[0];
      const plat = process.platform === 'darwin' ? 'macOS' : process.platform === 'win32' ? 'Windows' : 'Linux';
      const own = [
        { brand: 'Google Chrome', version: major },
        { brand: 'Chromium', version: major },
        { brand: 'Not_A Brand', version: '24' },
      ];
      const meta = hints?.brands?.length
        ? { brands: fix(hints.brands), fullVersionList: fix(hints.fullVersionList), platform: hints.platform, platformVersion: hints.platformVersion || '', architecture: hints.architecture || '', model: hints.model || '', mobile: !!hints.mobile, bitness: hints.bitness || '' }
        : major
          ? { brands: own, fullVersionList: own.map((b) => ({ ...b, version: b.brand === 'Not_A Brand' ? '24.0.0.0' : full })), platform: plat, platformVersion: '', architecture: process.arch.startsWith('arm') ? 'arm' : 'x86', model: '', mobile: false, bitness: '64' }
          : undefined;
      const apply = async (p: Page) => {
        try {
          const s = await this.context.newCDPSession(p);
          await s.send('Network.setUserAgentOverride', { userAgent: ua, ...(meta ? { userAgentMetadata: meta } : {}) });
        } catch {}
      };
      for (const p of this.context.pages()) await apply(p);
      this.context.on('page', apply);
      this.ua = ua;
    }
  }

  /**
   * Adds `Authorization: Basic …` to requests for origins that have credentials, and only those.
   * Installed on first use: request interception has a small per-request cost.
   */
  async enableAuth(): Promise<void> {
    if (this.authRoute || !this.auth.size) return;
    this.authRoute = true;
    await this.context.route(
      (u) => this.auth.header(u.href) !== null,
      (route) => {
        const h = this.auth.header(route.request().url());
        if (!h) return route.fallback();
        return route.fallback({ headers: { ...route.request().headers(), authorization: h } });
      },
    );
  }

  get pid(): number | undefined {
    return undefined;
  }

  async session(name: string): Promise<Session> {
    let s = this.sessions.get(name);
    if (s) {
      // Drop closed tabs.
      s.tabs = s.tabs.filter((t) => !t.page.isClosed());
      if (s.tabs.length && !s.tabs.includes(s.active)) s.active = s.tabs[s.tabs.length - 1];
      if (s.tabs.length) return s;
    }
    s = s || new Session(name);
    let page: Page | undefined;
    // Reuse the initial blank page for the first session.
    for (const p of this.context.pages()) {
      if (!this.claimed.has(p) && (p.url() === 'about:blank' || p.url() === 'chrome://newtab/')) {
        page = p;
        break;
      }
    }
    page = page || (await this.context.newPage());
    this.adopt(s, page);
    this.sessions.set(name, s);
    return s;
  }

  adopt(s: Session, page: Page): Tab {
    this.claimed.add(page);
    const tab = new Tab(page);
    s.tabs.push(tab);
    s.active = tab;
    page.on('popup', (p) => {
      // Links opening a new tab: follow them, like a user would.
      if (!this.claimed.has(p)) {
        const t = this.adopt(s, p);
        s.active = t;
      }
    });
    page.on('close', () => {
      s.tabs = s.tabs.filter((t) => t.page !== page);
      if (s.active?.page === page && s.tabs.length) s.active = s.tabs[s.tabs.length - 1];
    });
    return tab;
  }

  async newTab(s: Session, url?: string): Promise<Tab> {
    const page = await this.context.newPage();
    const t = this.adopt(s, page);
    if (url) await goto(t, url);
    return t;
  }

  async close(): Promise<void> {
    try {
      if (this.cfg.cdpUrl) {
        // Do not close the user's browser; just our tabs.
        for (const s of this.sessions.values()) for (const t of s.tabs) await t.page.close().catch(() => {});
        await this.browser?.close().catch(() => {});
      } else await this.context.close();
    } catch {}
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function normalizeUrl(url: string): string {
  if (/^[a-z]+:/i.test(url)) return url;
  if (/^(localhost|127\.|\[::1\]|0\.0\.0\.0)/.test(url)) return 'http://' + url;
  if (existsSync(url)) return 'file://' + (url.startsWith('/') ? url : join(process.cwd(), url));
  return 'https://' + url;
}

export async function goto(tab: Tab, url: string): Promise<{ status?: number; basicAuth?: boolean }> {
  let info: { status?: number; basicAuth?: boolean } = {};
  try {
    const r = await tab.page.goto(normalizeUrl(url), { waitUntil: 'domcontentloaded', timeout: 30000 });
    if (r) info = { status: r.status(), basicAuth: r.status() === 401 && /basic/i.test((await r.allHeaders().catch(() => ({}) as Record<string, string>))['www-authenticate'] || '') };
  } catch (e) {
    const m = String((e as Error).message);
    // Headless Chrome cancels HTTP auth challenges: report it as a 401 instead of failing.
    if (/ERR_INVALID_AUTH_CREDENTIALS/.test(m)) return { status: 401, basicAuth: true };
    // Downloads / aborted navigations are not fatal.
    if (!/ERR_ABORTED|Download is starting/.test(m)) throw new Error(m.split('\n')[0]);
  }
  await settle(tab, { maxMs: 3000 });
  return info;
}

/**
 * Wait until the page is "useful": navigation committed, fetch/xhr quiet, DOM quiet.
 * Every wait is capped so constantly-animating pages never block.
 */
export async function settle(tab: Tab, o: { maxMs?: number; quietMs?: number } = {}): Promise<number> {
  const t0 = Date.now();
  const maxMs = o.maxMs ?? 2500;
  const quietMs = o.quietMs ?? 80;
  const page = tab.page;
  await sleep(15);
  // Network quiet (ignore long-polling: requests older than 2.5s don't count).
  let quietSince = Date.now();
  while (Date.now() - t0 < maxMs) {
    const now = Date.now();
    let busy = 0;
    for (const [r, t] of tab.inflight) {
      if (now - t > 2500) tab.inflight.delete(r);
      else busy++;
    }
    if (busy === 0) {
      if (now - quietSince >= 40) break;
    } else quietSince = now;
    await sleep(15);
  }
  // DOM quiet.
  for (let attempt = 0; attempt < 3; attempt++) {
    const left = Math.max(150, maxMs - (Date.now() - t0));
    try {
      await page.evaluate(domQuietInPage, { quietMs, maxMs: Math.min(left, 1500) });
      break;
    } catch {
      // Navigation in progress: wait for the new document.
      await page.waitForLoadState('domcontentloaded', { timeout: Math.max(1000, maxMs) }).catch(() => {});
    }
  }
  return Date.now() - t0;
}

const SNAP_OPTS = { below: 60, above: 30, maxEls: 500, excerptChars: 700 };

export async function snapshot(tab: Tab, opts: Partial<typeof SNAP_OPTS> = {}): Promise<Snapshot> {
  const t0 = Date.now();
  const page = tab.page;
  const o = { ...SNAP_OPTS, ...opts };
  let main;
  for (let attempt = 0; ; attempt++) {
    try {
      main = await page.mainFrame().evaluate(snapshotInPage, o);
      break;
    } catch (e) {
      if (attempt >= 3) throw e;
      await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
      await sleep(50);
    }
  }
  const els: El[] = main.els.map((e) => ({ ...e, id: 0, frame: page.mainFrame() }));
  // Child frames (including cross-origin iframes), in parallel, each capped.
  const frames = page.frames().filter((f) => f !== page.mainFrame() && !f.isDetached() && !AD_FRAME.test(f.url()) && f.url() !== 'about:blank');
  if (frames.length) {
    const results = await Promise.all(
      frames.slice(0, 8).map(async (f) => {
        try {
          const fe = await f.frameElement();
          const bb = await fe.boundingBox();
          if (!bb || bb.width < 40 || bb.height < 30) return null;
          const r = await Promise.race([f.evaluate(snapshotInPage, { ...o, maxEls: 120 }), sleep(800).then(() => null)]);
          return r ? { f, r } : null;
        } catch {
          return null;
        }
      }),
    );
    for (const x of results) {
      if (!x) continue;
      for (const e of x.r.els) els.push({ ...e, id: 0, frame: x.f });
      // Frame text and messages count as page content (embedded forms, widgets).
      if (x.r.excerpt) main.excerpt = (main.excerpt + ' | ' + x.r.excerpt).slice(0, SNAP_OPTS.excerptChars + 300);
      main.alerts.push(...x.r.alerts);
    }
  }
  els.forEach((e, k) => (e.id = k + 1));
  const snap: Snapshot = {
    url: main.url,
    title: main.title,
    els,
    scrollY: main.scrollY,
    scrollMax: main.scrollMax,
    vh: main.vh,
    dialog: main.dialog,
    excerpt: main.excerpt,
    headings: main.headings,
    alerts: main.alerts.slice(0, 5),
    focusedIsText: main.focusedIsText,
    truncated: main.truncated,
    ms: Date.now() - t0,
  };
  tab.snap = snap;
  return snap;
}

export function signature(e: Pick<El, 'role' | 'name' | 'ctx'>): string {
  return `${e.role}|${e.name}|${e.ctx || ''}`;
}

/** Get a live handle for an element; if the node went stale, re-snapshot and re-match by role+name+context. */
export async function resolve(tab: Tab, el: El): Promise<{ handle: ElementHandle<Element>; el: El }> {
  const live = async (e: El) => {
    const h = (await e.frame.evaluateHandle((i: number) => {
      const n = (window as any).__sfb?.nodes?.[i];
      return n && n.isConnected ? n : null;
    }, e.i)) as ElementHandle<Element>;
    const ok = await h.evaluate((n) => !!n).catch(() => false);
    return ok ? h : null;
  };
  let h = await live(el).catch(() => null);
  if (h) return { handle: h, el };
  const sig = signature(el);
  const snap = await snapshot(tab);
  const same = snap.els.filter((e) => signature(e) === sig);
  const cand = same.length ? same : snap.els.filter((e) => e.role === el.role && e.name === el.name);
  if (cand.length >= 1) {
    const best = cand.length === 1 ? cand[0] : cand.reduce((a, b) => (Math.abs(a.y - el.y) <= Math.abs(b.y - el.y) ? a : b));
    h = await live(best).catch(() => null);
    if (h) return { handle: h, el: best };
  }
  throw new Error(`Element [${el.id}] ${el.role} "${el.name}" is gone from the page. Take a new snapshot.`);
}

export async function clickEl(tab: Tab, el: El, o: { double?: boolean; right?: boolean } = {}): Promise<string> {
  const { handle } = await resolve(tab, el);
  try {
    await handle.click({ timeout: 1500, clickCount: o.double ? 2 : 1, button: o.right ? 'right' : 'left' });
    return 'click';
  } catch (e) {
    const msg = String((e as Error).message);
    // Covered / animating / not "stable": fall back to a DOM click, which most apps handle.
    if (/intercepts pointer events|not stable|Timeout|outside of the viewport|not visible/.test(msg)) {
      await handle.evaluate((n) => {
        (n as HTMLElement).scrollIntoView({ block: 'center' });
        (n as HTMLElement).click();
      });
      return 'js-click';
    }
    throw e;
  }
}

export async function hoverEl(tab: Tab, el: El): Promise<void> {
  const { handle } = await resolve(tab, el);
  await handle.hover({ timeout: 1500 }).catch(() => handle.evaluate((n) => n.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))));
}

export async function typeEl(tab: Tab, el: El, text: string, o: { enter?: boolean; append?: boolean; slow?: boolean } = {}): Promise<void> {
  const { handle, el: e } = await resolve(tab, el);
  const page = tab.page;
  const keyed = o.slow || e.role === 'combobox' || e.role === 'searchbox';
  if (e.role === 'range' || e.role === 'color' || ['date', 'time', 'datetime-local', 'month', 'week'].includes(e.role)) {
    await handle.fill(text, { timeout: 1500 });
  } else if (keyed) {
    // Autocomplete widgets often only react to real key events.
    // Fast path: fill all but the last char, then one real keystroke so listeners fire.
    await handle.click({ timeout: 1500 }).catch(() => handle.focus());
    let rest = text;
    if (!o.append && !o.slow) {
      const ok = await handle.fill(text.slice(0, -1), { timeout: 1500 }).then(() => true, () => false);
      if (ok) rest = text.slice(-1);
      else {
        await page.keyboard.press('ControlOrMeta+A');
        await page.keyboard.press('Backspace');
      }
    } else if (!o.append) {
      await handle.fill('', { timeout: 1500 }).catch(async () => {
        await page.keyboard.press('ControlOrMeta+A');
        await page.keyboard.press('Backspace');
      });
    }
    await page.keyboard.type(rest, { delay: o.slow ? 30 : 0 });
  } else {
    try {
      if (o.append) {
        await handle.focus();
        await page.keyboard.press('End');
        await page.keyboard.type(text);
      } else await handle.fill(text, { timeout: 1500 });
    } catch {
      await handle.click({ timeout: 1500 }).catch(() => handle.focus());
      if (!o.append) {
        await page.keyboard.press('ControlOrMeta+A');
        await page.keyboard.press('Backspace');
      }
      await page.keyboard.type(text);
    }
  }
  if (o.enter) await page.keyboard.press('Enter');
}

export async function selectEl(tab: Tab, el: El, option: string): Promise<string> {
  const { handle } = await resolve(tab, el);
  const opts = await handle.evaluate((s) => Array.from((s as HTMLSelectElement).options).map((o) => ({ v: o.value, t: o.text.trim() })));
  const want = option.trim().toLowerCase();
  const m = opts.find((o) => o.t.toLowerCase() === want) || opts.find((o) => o.v.toLowerCase() === want) || opts.find((o) => o.t.toLowerCase().includes(want)) || opts.find((o) => want.includes(o.t.toLowerCase()) && o.t);
  if (!m) throw new Error(`No option matching "${option}". Options: ${opts.map((o) => o.t).join(' | ')}`);
  await handle.selectOption({ value: m.v }, { timeout: 1500 });
  return m.t;
}

export async function uploadEl(tab: Tab, el: El, files: string[]): Promise<void> {
  const { handle } = await resolve(tab, el);
  await handle.setInputFiles(files, { timeout: 3000 });
}

export async function scrollPage(tab: Tab, dir: 'down' | 'up' | 'top' | 'bottom', amount?: number, el?: El): Promise<{ scrolled: number; target: string }> {
  const vh = tab.snap?.vh || 800;
  const dy = dir === 'top' ? -1e7 : dir === 'bottom' ? 1e7 : (dir === 'down' ? 1 : -1) * (amount ?? Math.round(vh * 0.8));
  const frame = el ? el.frame : tab.page.mainFrame();
  return frame.evaluate(scrollInPage, { dy, index: el?.i });
}

export async function pageText(tab: Tab, o: { maxChars?: number; viewportOnly?: boolean; selector?: string } = {}): Promise<string> {
  const opts = { maxChars: o.maxChars ?? 8000, viewportOnly: !!o.viewportOnly, selector: o.selector };
  let text = await tab.page.mainFrame().evaluate(pageTextInPage, opts);
  // Append same-size iframes' text (e.g. embedded apps).
  for (const f of tab.page.frames()) {
    if (f === tab.page.mainFrame() || AD_FRAME.test(f.url()) || f.url() === 'about:blank') continue;
    if (text.length >= opts.maxChars) break;
    try {
      const bb = await (await f.frameElement()).boundingBox();
      if (!bb || bb.width < 200 || bb.height < 100) continue;
      const t = await Promise.race([f.evaluate(pageTextInPage, { ...opts, maxChars: opts.maxChars - text.length }), sleep(800).then(() => '')]);
      if (t) text += `\n[frame ${new URL(f.url()).host}]\n` + t;
    } catch {}
  }
  return text;
}

export async function showMarks(tab: Tab, show: boolean): Promise<void> {
  await tab.page.mainFrame().evaluate(marksInPage, show).catch(() => 0);
}
