// Import the user's Chrome sessions (cookies, optionally site storage) into an sfb profile.
//
// Safety model:
// - Read-only on the user's Chrome: we take a consistent snapshot copy, never write to it.
// - Never copies saved passwords, autofill, payment methods or history (Login Data, Web Data,
//   History are not touched).
// - `--domains` limits the copy to the sites you name (recommended).
// - Cookies stay encrypted. Only the real Google Chrome on this machine can decrypt them (it uses
//   the OS keychain / DPAPI key), so the imported profile is launched with that same Chrome.
//
// Kept free of Playwright so the CLI stays fast.
import { homedir, platform } from 'node:os';
import { join, relative, dirname } from 'node:path';
import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync, cpSync, chmodSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { PROFILES_DIR } from './config.ts';

export const PROFILE_META = 'sfb-profile.json';

export interface ProfileMeta {
  source: 'chrome-import';
  from: string;
  chromeProfile: string;
  domains: string[];
  storage: boolean;
  cookies: number;
  sites: number;
  importedAt: string;
}

/** Default Chrome user-data directories for this OS, most common first. */
export function defaultChromeDirs(): string[] {
  const h = homedir();
  switch (platform()) {
    case 'darwin':
      return [join(h, 'Library/Application Support/Google/Chrome')];
    case 'win32': {
      const local = process.env.LOCALAPPDATA || join(h, 'AppData', 'Local');
      return [join(local, 'Google', 'Chrome', 'User Data')];
    }
    default:
      return [join(h, '.config/google-chrome'), join(h, '.var/app/com.google.Chrome/config/google-chrome')];
  }
}

export function findChromeDir(from?: string): string {
  const dirs = from ? [from] : defaultChromeDirs();
  const hit = dirs.find((d) => existsSync(join(d, 'Local State')));
  if (hit) return hit;
  throw new Error(from ? `No Chrome user data found at ${from} (expected a "Local State" file there). Point --from at Chrome's "User Data" directory, the parent of "Default".` : `Chrome user data not found (looked in ${dirs.join(', ')}). Pass --from <Chrome user data dir>, see chrome://version → "Profile Path" (use its parent folder).`);
}

export interface ChromeProfile {
  dir: string;
  name: string;
  account?: string;
}

export function listChromeProfiles(chromeDir: string): ChromeProfile[] {
  const st = JSON.parse(readFileSync(join(chromeDir, 'Local State'), 'utf8'));
  const cache = st?.profile?.info_cache || {};
  const out = Object.entries(cache).map(([dir, v]: [string, any]) => ({ dir, name: v?.name || dir, account: v?.user_name || undefined }));
  return out.length ? out : [{ dir: 'Default', name: 'Default' }];
}

function resolveProfile(chromeDir: string, want?: string): ChromeProfile {
  const all = listChromeProfiles(chromeDir);
  if (!want) {
    const st = JSON.parse(readFileSync(join(chromeDir, 'Local State'), 'utf8'));
    const last = st?.profile?.last_used;
    return all.find((p) => p.dir === last) || all.find((p) => p.dir === 'Default') || all[0];
  }
  const w = want.toLowerCase();
  const p = all.find((x) => x.dir.toLowerCase() === w) || all.find((x) => x.name.toLowerCase() === w) || all.find((x) => x.account?.toLowerCase() === w);
  if (!p) throw new Error(`Chrome profile "${want}" not found. Available: ${all.map((x) => `"${x.name}" (${x.dir}${x.account ? ', ' + x.account : ''})`).join(', ')}`);
  return p;
}

function cookieDb(profileDir: string): string | null {
  for (const p of [join(profileDir, 'Network', 'Cookies'), join(profileDir, 'Cookies')]) if (existsSync(p)) return p;
  return null;
}

const sqlStr = (s: string) => `'${s.replace(/'/g, "''")}'`;

export function normDomains(list: string[]): string[] {
  return [...new Set(list.flatMap((d) => d.split(',')).map((d) => d.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^\*?\./, '')).filter(Boolean))];
}

export interface ImportOpts {
  from?: string;
  chromeProfile?: string;
  domains?: string[];
  storage?: boolean;
  into: string;
}

export interface ImportResult {
  chromeDir: string;
  chromeProfile: ChromeProfile;
  into: string;
  cookies: number;
  sites: string[];
  storage: boolean;
}

export function importChrome(o: ImportOpts): ImportResult {
  const chromeDir = findChromeDir(o.from);
  const prof = resolveProfile(chromeDir, o.chromeProfile);
  const srcProfile = join(chromeDir, prof.dir);
  const src = cookieDb(srcProfile);
  if (!src) throw new Error(`No cookie database in ${srcProfile}.`);
  const domains = normDomains(o.domains || []);

  const dest = join(PROFILES_DIR, o.into);
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(join(dest, 'Default'), { recursive: true });
  try {
    chmodSync(dest, 0o700);
  } catch {}

  // Local State carries the key that wraps cookie encryption (Windows DPAPI / app-bound, Linux).
  // Copy only that part; nothing else from the user's browser state.
  const ls = JSON.parse(readFileSync(join(chromeDir, 'Local State'), 'utf8'));
  writeFileSync(join(dest, 'Local State'), JSON.stringify({ os_crypt: ls.os_crypt || {} }));

  // Consistent snapshot, works while Chrome is running (sqlite reads through its WAL).
  // Same relative location as the source (Chrome has used both Default/Cookies and
  // Default/Network/Cookies across versions).
  const out = join(dest, 'Default', relative(srcProfile, src));
  mkdirSync(dirname(out), { recursive: true });
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(src, { readOnly: true });
    db.exec(`VACUUM INTO ${sqlStr(out)}`);
    db.close();
  } catch (e) {
    rmSync(dest, { recursive: true, force: true });
    const msg = String((e as Error).message || e);
    if (/locked|busy|unable to open/i.test(msg)) throw new Error(`Chrome's cookie database is locked${platform() === 'win32' ? ' (Windows locks it while Chrome runs)' : ''}. Quit Chrome and run the import again.`);
    throw e;
  }

  const w = new DatabaseSync(out);
  if (domains.length) {
    const cond = domains.map((d) => `(ltrim(host_key,'.') = ${sqlStr(d)} OR host_key LIKE ${sqlStr('%.' + d)})`).join(' OR ');
    w.exec(`DELETE FROM cookies WHERE NOT (${cond})`);
  }
  // Session cookies are dropped by Chrome at startup unless the session is "restored".
  // Keep them by giving them a short expiry, as if the browser had stayed open.
  try {
    const now = BigInt(Date.now()) * 1000n + 11644473600000000n; // Chrome epoch, µs since 1601
    const day = 86400n * 1000000n;
    w.exec(`UPDATE cookies SET has_expires = 1, is_persistent = 1, expires_utc = ${now + day} WHERE has_expires = 0 OR is_persistent = 0`);
  } catch {}
  const cookies = Number((w.prepare('SELECT COUNT(*) AS n FROM cookies').get() as any).n);
  const sites = (w.prepare(`SELECT DISTINCT ltrim(host_key,'.') AS h FROM cookies ORDER BY h`).all() as any[]).map((r) => r.h as string);
  w.exec('VACUUM');
  w.close();

  // Optional: site storage (localStorage, IndexedDB). Cannot be filtered per site, so it is opt-in.
  if (o.storage) {
    for (const d of ['Local Storage', 'IndexedDB', 'Session Storage']) {
      const p = join(srcProfile, d);
      if (existsSync(p)) {
        try {
          cpSync(p, join(dest, 'Default', d), { recursive: true, filter: (f) => !/LOCK$/.test(f) });
        } catch {}
      }
    }
  }

  const meta: ProfileMeta = { source: 'chrome-import', from: chromeDir, chromeProfile: prof.dir, domains, storage: !!o.storage, cookies, sites: sites.length, importedAt: new Date().toISOString() };
  writeFileSync(join(dest, PROFILE_META), JSON.stringify(meta, null, 2));
  return { chromeDir, chromeProfile: prof, into: o.into, cookies, sites, storage: !!o.storage };
}

export function readProfileMeta(profile: string): ProfileMeta | null {
  try {
    return JSON.parse(readFileSync(join(PROFILES_DIR, profile, PROFILE_META), 'utf8'));
  } catch {
    return null;
  }
}
