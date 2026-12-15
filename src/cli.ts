#!/usr/bin/env node
// superfastbrowser / sfb — thin client. Heavy modules load only inside the daemon.
import { request } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, readFileSync, mkdirSync, writeFileSync, openSync, unlinkSync, copyFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { SOCKET, HOME, LOG_FILE, CONFIG_FILE, DEFAULTS, type Config, loadConfig, readFileConfig, writeFileConfig, coerce } from './config.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
  } catch {
    return '0.0.0';
  }
})();

const BOOL = new Set(['enter', 'append', 'slow', 'json', 'headed', 'headless', 'new-tab', 'no-snap', 'viewport', 'full', 'marks', 'allow-risky', 'no-cache', 'verbose', 'gone', 'keep-models', 'help', 'claude', 'codex', 'project', 'print', 'force', 'models', 'all', 'storage', 'list', 'no-use', 'password-stdin', 'save']);
const MULTI = new Set(['data']);

interface Parsed {
  cmd: string;
  args: string[];
  opts: Record<string, any>;
}

function parse(argv: string[]): Parsed {
  const args: string[] = [];
  const opts: Record<string, any> = {};
  let cmd = '';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      args.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--') && a.length > 2) {
      let [k, v] = a.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
      if (v === undefined && !BOOL.has(k)) {
        v = argv[++i];
        if (v === undefined) throw new Error(`--${k} needs a value`);
      }
      const key = k.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      const val = v === undefined ? true : v;
      if (MULTI.has(k)) (opts[key] ||= []).push(val);
      else opts[key] = val;
    } else if (a === '-q') opts.noSnap = true;
    else if (a === '-s') opts.session = argv[++i];
    else if (a === '-h') opts.help = true;
    else if (!cmd) cmd = a;
    else args.push(a);
  }
  return { cmd, args, opts };
}

const HELP = `superfastbrowser (sfb) ${VERSION} — fast browser automation for AI agents

  sfb on [--headed] [--cdp <url>] [--profile <name>]   start the warm daemon (browser + models loaded)
  sfb off [--keep-models]                               stop it and unload the models
  sfb status | doctor | install                         state · health check · download Chromium + models

Autonomous (decision model drives the browser, ~100-300ms per step):
  sfb do "<goal>" ["<next goal>" ...]   run goals in order; returns status + steps + final snapshot
      --url <url>  start page   --data key=value (repeatable) values to type
      --max-steps N  --allow-risky (purchases/deletes/sends)  --no-cache  --verbose

Direct control (ids come from the latest snapshot; a "description" also works):
  sfb open <url> [--new-tab]            sfb snapshot [--viewport]
  sfb click <id|"desc">                 sfb type <id|"desc"> "<text>" [--enter] [--append]
  sfb select <id|"desc"> "<option>"     sfb check|uncheck <id|"desc">
  sfb hover <id>   sfb press <Key>...   sfb scroll [down|up|top|bottom] [px]
  sfb back | forward | reload           sfb wait [ms | "text"] [--gone]
  sfb upload <id> <file>...             sfb tabs | tab <n|new [url]|close>

Understanding the page:
  sfb read [--viewport] [--max N] [--selector css]   page text as markdown
  sfb find "<description>"                           best matching element ids
  sfb ask "<yes/no question>" [--choices "a|b|c"]    decision model answers about the page (~100ms)
  sfb extract "<what>" [--schema '<json shape>']     structured data via the small writer LLM
  sfb screenshot [path] [--marks] [--full]           sfb eval "<js expression>"

Your Chrome sessions (logged-in, fewer bot walls; read-only, no passwords copied):
  sfb import chrome --domains a.com,b.com [--chrome-profile <name>] [--from <user data dir>] [--storage]
  sfb import chrome --list               your Chrome profiles

HTTP basic auth (sent only to that origin; kept in memory until \`sfb off\` unless --save):
  sfb auth set <origin> --user <name> --password-env <VAR>   (or --password-stdin / --password <p>)
  sfb open <url> --user <name> --password-env <VAR>          same, then open
  sfb auth list | remove <origin> | clear                    passwords are never printed

Global: --session <name> (or SFB_SESSION) isolates tabs per agent · --json machine output · -q no snapshot
Setup:  sfb config [get|set <key> <value>|path] · sfb skill [install --claude|--codex|--project|--dir <d>]
        sfb trace [id]  show the decision trace of a \`do\` run · sfb cache [list|clear]  learned workflows
Docs: README.md · skill: \`sfb skill\``;

function send(body: unknown, timeoutMs = 0): Promise<any> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = request({ socketPath: SOCKET, path: '/', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString()));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('error', reject);
    if (timeoutMs) req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.end(data);
  });
}

async function alive(): Promise<boolean> {
  if (process.platform !== 'win32' && !existsSync(SOCKET)) return false;
  try {
    const r = await send({ cmd: 'ping' }, 1500);
    return !!r.ok;
  } catch {
    return false;
  }
}

function daemonEntry(): string[] {
  // Run the compiled JS when installed; the TS source in development.
  const self = fileURLToPath(import.meta.url);
  return [self, '__daemon'];
}

async function startDaemon(opts: Record<string, any>, quiet = false): Promise<void> {
  mkdirSync(HOME, { recursive: true });
  const errFile = join(HOME, 'daemon.error');
  try {
    unlinkSync(errFile);
  } catch {}
  const env: Record<string, string | undefined> = { ...process.env };
  if (opts.headed) env.SFB_HEADED = '1';
  if (opts.headless) env.SFB_HEADED = '0';
  if (opts.cdp) env.SFB_CDP_URL = opts.cdp;
  if (opts.profile) env.SFB_PROFILE = opts.profile;
  if (opts.browser) env.SFB_BROWSER = opts.browser;
  const log = openSync(LOG_FILE, 'a');
  const child = spawn(process.execPath, daemonEntry(), { detached: true, stdio: ['ignore', log, log], env });
  child.unref();
  const t0 = Date.now();
  if (!quiet) process.stderr.write('sfb: starting browser + loading models… ');
  while (Date.now() - t0 < 90000) {
    await new Promise((r) => setTimeout(r, 60));
    if (existsSync(errFile)) {
      if (!quiet) process.stderr.write('failed\n');
      throw new Error(readFileSync(errFile, 'utf8'));
    }
    if (await alive()) {
      if (!quiet) process.stderr.write(`ready in ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);
      return;
    }
  }
  throw new Error(`Daemon did not start within 90s. See ${LOG_FILE}`);
}

async function ensureDaemon(opts: Record<string, any>) {
  if (await alive()) return;
  await startDaemon(opts);
}

function out(res: any, json: boolean) {
  if (json) process.stdout.write(JSON.stringify(res.ok ? (res.data ?? { ok: true }) : { error: res.error }) + '\n');
  else if (res.ok) process.stdout.write((res.text ?? JSON.stringify(res.data, null, 1)) + '\n');
  else process.stderr.write(`sfb: ${res.error}\n`);
}

function skillPath(): string {
  return join(ROOT, 'skill', 'SKILL.md');
}

async function readPassword(opts: Record<string, any>): Promise<string | undefined> {
  if (opts.passwordEnv) {
    const v = process.env[String(opts.passwordEnv)];
    if (v === undefined) throw new Error(`environment variable ${opts.passwordEnv} is not set`);
    return v;
  }
  if (opts.passwordStdin) {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
  }
  return opts.password === undefined ? undefined : String(opts.password);
}

async function importCmd(args: string[], opts: Record<string, any>, json: boolean): Promise<number> {
  const what = args[0] || 'chrome';
  if (what !== 'chrome') {
    console.error(`sfb: only "sfb import chrome" is supported`);
    return 1;
  }
  const ci = await import('./chromeimport.ts');
  const from = opts.from || loadConfig().chromeUserDataDir || undefined;
  if (opts.list) {
    const dir = ci.findChromeDir(from);
    const profiles = ci.listChromeProfiles(dir);
    if (json) console.log(JSON.stringify({ dir, profiles }));
    else console.log([`Chrome user data: ${dir}`, ...profiles.map((p) => `  ${p.dir.padEnd(12)} "${p.name}"${p.account ? ' · ' + p.account : ''}`), 'Import one with: sfb import chrome --chrome-profile "<name>" --domains <site,…>'].join('\n'));
    return 0;
  }
  const into = opts.into || 'chrome';
  if (into === 'default' && !opts.force) {
    console.error('sfb: importing into the "default" profile would replace its cookies; pick another --into name or pass --force');
    return 1;
  }
  // The daemon holds the profile open; release it before replacing its cookies.
  if (await alive()) {
    const st = await send({ cmd: 'status' });
    if (st.data?.profile === into) {
      await send({ cmd: 'stop', opts: { keepModels: true } }).catch(() => {});
      for (let i = 0; i < 60 && (await alive()); i++) await new Promise((r) => setTimeout(r, 100));
      process.stderr.write(`sfb: stopped the daemon to refresh profile "${into}" (it restarts on the next command)\n`);
    }
  }
  const r = ci.importChrome({ from, chromeProfile: opts.chromeProfile, domains: opts.domains ? [String(opts.domains)] : [], storage: !!opts.storage, into });
  const use = !opts.noUse;
  if (use) writeFileConfig({ ...readFileConfig(), profile: into });
  if (json) {
    console.log(JSON.stringify({ ...r, used: use }));
    return 0;
  }
  const sites = r.sites.length > 12 ? r.sites.slice(0, 12).join(', ') + `, … (+${r.sites.length - 12})` : r.sites.join(', ');
  console.log(
    [
      `✓ Imported ${r.cookies} cookies for ${r.sites.length} site(s) from Chrome profile "${r.chromeProfile.name}"${r.chromeProfile.account ? ' (' + r.chromeProfile.account + ')' : ''} into sfb profile "${into}"${r.storage ? ' (+ site storage)' : ''}.`,
      sites ? `  sites: ${sites}` : '  (no cookies matched — check --domains)',
      '  Your Chrome was only read: nothing was changed there. Passwords, autofill, payment methods and history were not copied.',
      use ? `  sfb now uses profile "${into}" by default (back to the clean one: sfb config set profile default).` : `  Use it with: sfb on --profile ${into}`,
      '  `sfb status` confirms how many cookies Chrome could decrypt. Re-run this command to refresh sessions.',
    ].join('\n'),
  );
  if (!r.sites.length) return 2;
  return 0;
}

async function doctor(): Promise<number> {
  const cfg = loadConfig();
  let bad = 0;
  const ok = (m: string) => console.log(`✓ ${m}`);
  const no = (m: string) => {
    bad++;
    console.log(`✗ ${m}`);
  };
  console.log(`node ${process.version} · sfb ${VERSION} · home ${HOME}`);
  let models: any[] = [];
  try {
    const r = await fetch(`${cfg.ollamaUrl}/api/tags`);
    models = ((await r.json()) as any).models || [];
    ok(`Ollama reachable at ${cfg.ollamaUrl}`);
  } catch {
    no(`Ollama not reachable at ${cfg.ollamaUrl} — install from https://ollama.com and run \`ollama serve\``);
  }
  const has = (m: string) => models.some((x) => x.name === m || x.name === `${m}:latest`);
  if (models.length) {
    if (has(cfg.deciderModel)) ok(`decision model ${cfg.deciderModel}`);
    else no(`decision model ${cfg.deciderModel} missing — run: ollama pull ${cfg.deciderModel}`);
    if (!cfg.writerModel) console.log('· no writer model (text fields need --data values)');
    else if (cfg.writerProvider !== 'ollama') ok(`writer ${cfg.writerModel} via ${cfg.writerUrl || 'OpenAI'}`);
    else if (has(cfg.writerModel)) ok(`writer model ${cfg.writerModel}`);
    else no(`writer model ${cfg.writerModel} missing — run: ollama pull ${cfg.writerModel}  (or: sfb config set writerModel <model>)`);
    if (cfg.deciderFallbackModel) {
      if (has(cfg.deciderFallbackModel)) ok(`fallback decision model ${cfg.deciderFallbackModel}`);
      else no(`fallback decision model ${cfg.deciderFallbackModel} missing — ollama pull ${cfg.deciderFallbackModel}`);
    }
    if (has(cfg.deciderModel)) {
      try {
        const t = Date.now();
        const r = await fetch(`${cfg.ollamaUrl}/v1/systemone`, { method: 'POST', body: JSON.stringify({ model: cfg.deciderModel, state: 'The sky is blue.', questions: { q: { type: 'noul', instructions: 'Is the sky blue?' } }, keep_alive: '60m' }) });
        const j: any = await r.json();
        if (j.error) no(`decision endpoint error: ${j.error}`);
        else ok(`decision endpoint /v1/systemone answers (${Date.now() - t}ms incl. load; p=${j.answers.q.noul.toFixed(2)})`);
      } catch (e) {
        no(`decision endpoint failed: ${(e as Error).message}`);
      }
    }
  }
  const chrome = ['/Applications/Google Chrome.app', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'].find((p) => existsSync(p));
  const pwCache = [join(homedir(), 'Library/Caches/ms-playwright'), join(homedir(), '.cache/ms-playwright'), join(homedir(), 'AppData/Local/ms-playwright')].find((p) => existsSync(p));
  if (chrome) ok(`Chrome found (${chrome})`);
  else if (pwCache) ok(`Playwright Chromium cache found (${pwCache})`);
  else no('No Chrome/Chromium found — run `sfb install`');
  if (await alive()) {
    const r = await send({ cmd: 'status' });
    ok(`daemon on — ${r.text.split('\n')[0]}`);
  } else console.log('· daemon off (starts automatically on first command, or `sfb on`)');
  return bad ? 1 : 0;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv[0] === '__daemon') {
    const { runDaemon } = await import('./daemon.ts');
    await runDaemon({});
    return -1; // keep running
  }
  let p: Parsed;
  try {
    p = parse(argv);
  } catch (e) {
    console.error(`sfb: ${(e as Error).message}`);
    return 1;
  }
  const { cmd, args, opts } = p;
  const json = !!opts.json;
  if (!cmd || cmd === 'help' || opts.help) {
    console.log(HELP);
    return 0;
  }
  switch (cmd) {
    case 'version':
    case '--version':
      console.log(VERSION);
      return 0;
    case 'on':
    case 'start': {
      if (await alive()) {
        const st = await send({ cmd: 'status' });
        const wantHeaded = opts.headed ? true : opts.headless ? false : undefined;
        if ((wantHeaded !== undefined && st.data.headed !== wantHeaded) || (opts.cdp && st.data.cdp !== opts.cdp) || (opts.profile && st.data.profile !== opts.profile)) {
          await send({ cmd: 'stop', opts: { keepModels: true } }).catch(() => {});
          await new Promise((r) => setTimeout(r, 300));
        } else {
          console.log(st.text);
          return 0;
        }
      }
      await startDaemon(opts);
      const st = await send({ cmd: 'status' });
      console.log(st.text);
      return 0;
    }
    case 'off':
    case 'stop': {
      if (!(await alive())) {
        console.log('off');
        return 0;
      }
      const r = await send({ cmd: 'stop', opts: { keepModels: !!opts.keepModels } });
      out(r, json);
      for (let i = 0; i < 50 && existsSync(SOCKET); i++) await new Promise((res) => setTimeout(res, 50));
      return 0;
    }
    case 'status': {
      if (!(await alive())) {
        console.log(json ? JSON.stringify({ on: false }) : 'off');
        return 0;
      }
      out(await send({ cmd: 'status' }), json);
      return 0;
    }
    case 'doctor':
      return doctor();
    case 'import':
      return importCmd(args, opts, json);
    case 'install': {
      const req = createRequire(import.meta.url);
      const pw = join(dirname(req.resolve('playwright-core/package.json')), 'cli.js');
      const chrome = existsSync('/Applications/Google Chrome.app') || existsSync('/usr/bin/google-chrome');
      if (!chrome || opts.force) {
        console.log('Downloading Chromium…');
        execFileSync(process.execPath, [pw, 'install', 'chromium'], { stdio: 'inherit' });
      } else console.log('✓ Google Chrome is installed (used by default). Use --force to also download Chromium.');
      const cfg = loadConfig();
      for (const m of [cfg.deciderModel, cfg.writerProvider === 'ollama' ? cfg.writerModel : '', cfg.deciderFallbackModel].filter(Boolean)) {
        console.log(`ollama pull ${m}`);
        try {
          execFileSync('ollama', ['pull', m], { stdio: 'inherit' });
        } catch {
          console.log(`  (could not pull ${m}; is ollama installed?)`);
        }
      }
      return 0;
    }
    case 'config': {
      const sub = args[0] || 'get';
      if (sub === 'path') {
        console.log(CONFIG_FILE);
        return 0;
      }
      if (sub === 'get') {
        const cfg = loadConfig();
        if (args[1]) console.log(JSON.stringify((cfg as any)[args[1]]));
        else console.log(JSON.stringify(cfg, null, 2));
        return 0;
      }
      if (sub === 'set' || sub === 'unset') {
        const key = args[1] as keyof Config;
        if (!(key in DEFAULTS)) {
          console.error(`Unknown key ${key}. Keys: ${Object.keys(DEFAULTS).join(', ')}`);
          return 1;
        }
        const fc = readFileConfig() as Record<string, unknown>;
        if (sub === 'unset') delete fc[key];
        else fc[key] = coerce(key, args.slice(2).join(' '));
        writeFileConfig(fc as Partial<Config>);
        console.log(`${key} = ${JSON.stringify(sub === 'unset' ? DEFAULTS[key] : fc[key])}${(await alive()) ? '  (run `sfb off` then `sfb on` to apply)' : ''}`);
        return 0;
      }
      console.error('Usage: sfb config [get [key] | set <key> <value> | unset <key> | path]');
      return 1;
    }
    case 'skill': {
      const src = skillPath();
      if (args[0] !== 'install') {
        process.stdout.write(readFileSync(src, 'utf8'));
        return 0;
      }
      const targets: string[] = [];
      if (opts.claude) targets.push(join(homedir(), '.claude', 'skills', 'superfastbrowser'));
      if (opts.codex) targets.push(join(homedir(), '.codex', 'skills', 'superfastbrowser'));
      if (opts.project) targets.push(join(process.cwd(), '.claude', 'skills', 'superfastbrowser'));
      if (opts.dir) targets.push(join(opts.dir, 'superfastbrowser'));
      if (!targets.length) {
        console.error('Usage: sfb skill install --claude | --codex | --project | --dir <skills dir>');
        return 1;
      }
      for (const t of targets) {
        mkdirSync(t, { recursive: true });
        copyFileSync(src, join(t, 'SKILL.md'));
        console.log(`✓ installed ${join(t, 'SKILL.md')}`);
      }
      return 0;
    }
    case 'cache': {
      const { CACHE_FILE } = await import('./config.ts');
      if (args[0] === 'clear') {
        try {
          unlinkSync(CACHE_FILE);
        } catch {}
        console.log('workflow cache cleared');
        return 0;
      }
      let all: Record<string, any> = {};
      try {
        all = JSON.parse(readFileSync(CACHE_FILE, 'utf8'));
      } catch {}
      const rows = Object.entries(all);
      if (json) console.log(JSON.stringify(all));
      else if (!rows.length) console.log('(no cached workflows)');
      else for (const [k, v] of rows) console.log(`${k}  ${v.confirmations >= 2 ? 'active ' : 'pending'}  ${v.steps.length} steps  ${v.origin}  "${v.goal}"`);
      return 0;
    }
    case 'trace': {
      const { TRACE_DIR } = await import('./config.ts');
      const { readdirSync } = await import('node:fs');
      let all: string[] = [];
      try {
        all = readdirSync(TRACE_DIR).filter((f) => f.endsWith('.jsonl')).sort();
      } catch {}
      const readTrace = (id: string) => readFileSync(join(TRACE_DIR, id.endsWith('.jsonl') ? id : id + '.jsonl'), 'utf8');
      const id = args[0] || all[all.length - 1];
      if (!id) {
        console.log('(no traces yet)');
        return 0;
      }
      const lines = readTrace(id).trim().split('\n').map((l) => JSON.parse(l));
      if (json) {
        console.log(JSON.stringify(lines));
        return 0;
      }
      for (const ev of lines) {
        if (ev.ev === 'start') console.log(`goal: ${ev.goals.join(' → ')}`);
        else if (ev.ev === 'decide') {
          console.log(`decision${ev.model ? ' ' + ev.model : ''}: ${ev.ms}ms, ${ev.tokens} tok, ${ev.nOpts} options, p(done)=${ev.pDone.toFixed(2)}${ev.op ? ' · op ' + Object.entries(ev.op).sort((a: any, b: any) => b[1] - a[1]).slice(0, 3).map(([k, v]: any) => `${k}=${v}`).join(' ') : ''}`);
          for (const [l, pr] of ev.top.slice(0, 4)) console.log(`    ${pr.toFixed(3)}  ${l}`);
        } else if (ev.ev === 'act') console.log(`  → ${ev.action}${ev.effect ? '' : ' (no effect)'} [${ev.actMs}ms]`);
        else if (ev.ev === 'replay') console.log(`replayed ${ev.replayed}/${ev.of} cached steps`);
        else if (ev.ev === 'end') console.log(`end: ${ev.status} — ${ev.message} (${ev.ms.total}ms)`);
      }
      return 0;
    }
  }
  // Everything else runs in the daemon.
  try {
    await ensureDaemon(opts);
  } catch (e) {
    console.error(`sfb: ${(e as Error).message}`);
    return 1;
  }
  // Basic auth: resolve the password here so it never sits in the daemon's argv or logs.
  // Prefer --password-env / --password-stdin: --password ends up in shell history and `ps`.
  if (cmd === 'auth' || ((cmd === 'open' || cmd === 'do') && opts.user)) {
    try {
      opts.password = await readPassword(opts);
    } catch (e) {
      console.error(`sfb: ${(e as Error).message}`);
      return 1;
    }
    delete opts.passwordEnv;
    delete opts.passwordStdin;
    if (cmd !== 'auth') {
      const target = cmd === 'open' ? args[0] : opts.url;
      if (!target) {
        console.error(`sfb: --user needs a URL (${cmd === 'open' ? 'sfb open <url>' : '--url <url>'})`);
        return 1;
      }
      const r = await send({ cmd: 'auth', args: ['set', String(target)], opts: { user: opts.user, password: opts.password, save: opts.save } });
      if (!r.ok) {
        out(r, json);
        return 1;
      }
      delete opts.user;
      delete opts.password;
      delete opts.save;
    }
  }
  const session = opts.session || process.env.SFB_SESSION || 'default';
  delete opts.session;
  opts.cwd = process.cwd();
  if (opts.data) opts.data = opts.data.map(String);
  let res: any;
  try {
    res = await send({ cmd, args, opts, session });
  } catch (e) {
    console.error(`sfb: lost connection to daemon (${(e as Error).message}). See ${LOG_FILE}`);
    return 1;
  }
  out(res, json);
  if (!res.ok) return 1;
  if (cmd === 'do') return res.data.status === 'done' ? 0 : 2;
  return 0;
}

main().then(
  (code) => {
    // Exit only once stdout is flushed (pipes are async; large outputs would be cut).
    if (code >= 0) process.stdout.write('', () => process.exit(code));
  },
  (e) => {
    console.error(`sfb: ${e?.message || e}`);
    process.exit(1);
  },
);
