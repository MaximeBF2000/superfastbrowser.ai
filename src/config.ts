// Configuration: defaults < ~/.superfastbrowser/config.json < environment variables.
// Kept dependency-free so the CLI client stays fast to start.
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

export const HOME = process.env.SFB_HOME || join(homedir(), '.superfastbrowser');
// Unix socket on macOS/Linux; a named pipe on Windows (unique per SFB_HOME).
export const SOCKET =
  process.env.SFB_SOCKET ||
  (process.platform === 'win32' ? `\\\\.\\pipe\\superfastbrowser-${createHash('md5').update(HOME).digest('hex').slice(0, 10)}` : join(HOME, 'daemon.sock'));
export const CONFIG_FILE = join(HOME, 'config.json');
export const LOG_FILE = join(HOME, 'daemon.log');
export const TRACE_DIR = join(HOME, 'traces');
export const CACHE_FILE = join(HOME, 'workflows.json');
export const PROFILES_DIR = join(HOME, 'profiles');

export interface Config {
  ollamaUrl: string;
  /** Decision model (Ollama, needs the "decision" capability). */
  deciderModel: string;
  /** Optional bigger decision model used when the fast one is unsure. Empty = disabled. */
  deciderFallbackModel: string;
  /** Small generative model used only to write text into fields / extract data. */
  writerModel: string;
  /** "ollama" (native /api/chat) or "openai" (any OpenAI-compatible /chat/completions). */
  writerProvider: 'ollama' | 'openai';
  writerUrl: string;
  writerApiKey: string;
  headed: boolean;
  /** Attach to an existing Chrome over CDP instead of launching one (e.g. http://localhost:9222). */
  cdpUrl: string;
  /** Browser profile name (persistent cookies/logins live in ~/.superfastbrowser/profiles/<name>). */
  profile: string;
  /** Chrome user data dir to import sessions from (empty = the OS default location). */
  chromeUserDataDir: string;
  /** "chrome" (system Chrome), "chromium" (Playwright's), "msedge", or an absolute executable path. */
  browser: string;
  viewport: { width: number; height: number };
  /** Resource types to block for speed, e.g. ["image","media","font"]. */
  block: string[];
  /** Below this confidence the agent asks the fallback model / returns needs_help. */
  minConfidence: number;
  /** Max candidate actions offered to the decision model per step (latency is ~linear in this). */
  maxOptions: number;
  maxSteps: number;
  idleTimeoutMin: number;
  /** Replay cached successful trajectories before calling models. */
  cache: boolean;
}

export const DEFAULTS: Config = {
  ollamaUrl: 'http://127.0.0.1:11434',
  deciderModel: 'pplx-decider-flash',
  deciderFallbackModel: '',
  writerModel: 'qwen3.5:4b',
  writerProvider: 'ollama',
  writerUrl: '',
  writerApiKey: '',
  headed: false,
  cdpUrl: '',
  profile: 'default',
  chromeUserDataDir: '',
  browser: 'auto',
  viewport: { width: 1280, height: 900 },
  block: [],
  minConfidence: 0.45,
  maxOptions: 50,
  maxSteps: 25,
  idleTimeoutMin: 30,
  cache: true,
};

const ENV: Record<string, keyof Config> = {
  SFB_OLLAMA_URL: 'ollamaUrl',
  OLLAMA_HOST: 'ollamaUrl',
  SFB_DECIDER_MODEL: 'deciderModel',
  SFB_DECIDER_FALLBACK_MODEL: 'deciderFallbackModel',
  SFB_WRITER_MODEL: 'writerModel',
  SFB_WRITER_PROVIDER: 'writerProvider',
  SFB_WRITER_URL: 'writerUrl',
  SFB_WRITER_API_KEY: 'writerApiKey',
  SFB_HEADED: 'headed',
  SFB_CDP_URL: 'cdpUrl',
  SFB_PROFILE: 'profile',
  SFB_BROWSER: 'browser',
  SFB_CHROME_USER_DATA_DIR: 'chromeUserDataDir',
  SFB_BLOCK: 'block',
  SFB_MIN_CONFIDENCE: 'minConfidence',
  SFB_MAX_OPTIONS: 'maxOptions',
  SFB_MAX_STEPS: 'maxSteps',
  SFB_IDLE_TIMEOUT_MIN: 'idleTimeoutMin',
  SFB_CACHE: 'cache',
};

export function coerce(key: keyof Config, raw: string): unknown {
  const def = DEFAULTS[key];
  if (typeof def === 'boolean') return /^(1|true|yes|on)$/i.test(raw);
  if (typeof def === 'number') {
    const n = Number(raw);
    if (Number.isNaN(n)) throw new Error(`${key} must be a number`);
    return n;
  }
  if (Array.isArray(def)) return raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (key === 'viewport') {
    const [w, h] = raw.split(/[x,]/).map(Number);
    return { width: w, height: h };
  }
  return raw;
}

export function readFileConfig(): Partial<Config> {
  try {
    return JSON.parse(readFileSync(CONFIG_FILE, 'utf8'));
  } catch {
    return {};
  }
}

export function writeFileConfig(cfg: Partial<Config>): void {
  mkdirSync(HOME, { recursive: true });
  writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2) + '\n');
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const cfg: Config = { ...DEFAULTS, ...readFileConfig() };
  for (const [env, key] of Object.entries(ENV)) {
    const v = process.env[env];
    if (v !== undefined && v !== '') {
      let val = coerce(key, v);
      if (key === 'ollamaUrl' && typeof val === 'string' && !/^https?:\/\//.test(val)) val = `http://${val}`;
      (cfg as unknown as Record<string, unknown>)[key] = val;
    }
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== undefined) (cfg as unknown as Record<string, unknown>)[k] = v;
  }
  return cfg;
}
