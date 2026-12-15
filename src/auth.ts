// HTTP basic auth credentials, scoped per origin.
//
// - Sent only to the origin they were given for (never to third parties, redirects elsewhere,
//   or other sites), as a preemptive `Authorization: Basic` header.
// - Kept in daemon memory by default (gone after `sfb off`); `--save` writes them to
//   ~/.superfastbrowser/auth.json with owner-only permissions.
// - Never printed back, logged or written to traces.
import { readFileSync, writeFileSync, chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { HOME } from './config.ts';

export const AUTH_FILE = join(HOME, 'auth.json');

interface Cred {
  user: string;
  pass: string;
  saved: boolean;
}

/**
 * Normalize what the user typed into a key: "https://host:port" when a scheme is given,
 * "*://host:port" (any scheme) for a bare host.
 */
export function authKey(input: string): string {
  const raw = input.trim();
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw);
  let u: URL;
  try {
    u = new URL(hasScheme ? raw : 'http://' + raw);
  } catch {
    throw new Error(`Not a URL or host: ${input}`);
  }
  if (!u.hostname) throw new Error(`Not a URL or host: ${input}`);
  const port = u.port ? ':' + u.port : '';
  return hasScheme ? `${u.protocol}//${u.hostname}${port}` : `*://${u.hostname}${port}`;
}

/** Splits `https://user:pass@host/…` into a clean URL and its credentials. */
export function splitUrlCreds(url: string): { url: string; key?: string; user?: string; pass?: string } {
  const m = /^([a-z][a-z0-9+.-]*:\/\/)([^/@\s]*)@/i.exec(url);
  if (!m) return { url };
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { url };
  }
  if (!u.username && !u.password) return { url };
  const user = decodeURIComponent(u.username);
  const pass = decodeURIComponent(u.password);
  u.username = '';
  u.password = '';
  return { url: u.toString(), key: `${u.protocol}//${u.host}`, user, pass };
}

export class AuthStore {
  private creds = new Map<string, Cred>();

  constructor() {
    try {
      if (existsSync(AUTH_FILE)) {
        const j = JSON.parse(readFileSync(AUTH_FILE, 'utf8'));
        for (const [k, v] of Object.entries(j as Record<string, { user: string; pass: string }>)) this.creds.set(k, { user: v.user, pass: v.pass, saved: true });
      }
    } catch {}
  }

  get size(): number {
    return this.creds.size;
  }

  set(input: string, user: string, pass: string, save = false): string {
    const key = authKey(input);
    this.creds.set(key, { user, pass, saved: save });
    this.persist();
    return key;
  }

  remove(input: string): boolean {
    const key = authKey(input);
    const had = this.creds.delete(key);
    this.persist();
    return had;
  }

  clear(): number {
    const n = this.creds.size;
    this.creds.clear();
    this.persist();
    return n;
  }

  list(): { origin: string; user: string; saved: boolean }[] {
    return [...this.creds].map(([origin, c]) => ({ origin, user: c.user, saved: c.saved }));
  }

  /** The Authorization header value for a request URL, or null. Exact origin first. */
  header(url: string): string | null {
    if (!this.creds.size) return null;
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return null;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const port = u.port ? ':' + u.port : '';
    const c = this.creds.get(`${u.protocol}//${u.hostname}${port}`) || this.creds.get(`*://${u.hostname}${port}`);
    return c ? 'Basic ' + Buffer.from(`${c.user}:${c.pass}`, 'utf8').toString('base64') : null;
  }

  private persist() {
    const saved = Object.fromEntries([...this.creds].filter(([, c]) => c.saved).map(([k, c]) => [k, { user: c.user, pass: c.pass }]));
    try {
      if (!Object.keys(saved).length) {
        if (existsSync(AUTH_FILE)) writeFileSync(AUTH_FILE, '{}', { mode: 0o600 });
        return;
      }
      writeFileSync(AUTH_FILE, JSON.stringify(saved, null, 2), { mode: 0o600 });
      chmodSync(AUTH_FILE, 0o600);
    } catch {}
  }
}
