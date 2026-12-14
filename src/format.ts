// Compact, token-efficient text renderings for agents.
import type { El, Snapshot } from './browser.ts';

const q = (s: string) => JSON.stringify(s);

/** One-line description of an element, e.g. `searchbox "Search" value="laptop"`. */
export function describeEl(e: Pick<El, 'role' | 'name' | 'value' | 'placeholder' | 'href' | 'checked' | 'expanded' | 'selected' | 'ctx' | 'options'>, o: { href?: boolean; ctx?: boolean; options?: boolean } = {}): string {
  let s = `${e.role} ${q(e.name || '')}`;
  if (e.value !== undefined && e.role !== 'button') s += e.value ? ` value=${q(e.value)}` : ' (empty)';
  if (e.placeholder) s += ` placeholder=${q(e.placeholder)}`;
  if (e.checked !== undefined) s += e.checked ? ' [checked]' : ' [unchecked]';
  if (e.expanded !== undefined) s += e.expanded ? ' [expanded]' : ' [collapsed]';
  if (e.selected) s += ' [selected]';
  if (o.options && e.options?.length) s += ` options: ${e.options.slice(0, 12).join(' | ')}${e.options.length > 12 ? ` …+${e.options.length - 12}` : ''}`;
  if (o.href !== false && e.href) s += ` → ${e.href}`;
  if (o.ctx !== false && e.ctx) s += ` (in: ${e.ctx})`;
  return s;
}

/** Default view: the visible screen plus one screen below. `all` lists the whole page. */
export function formatSnapshot(s: Snapshot, o: { max?: number; offscreen?: boolean; all?: boolean } = {}): string {
  const lines: string[] = [];
  lines.push(`Page: ${s.title || '(untitled)'} — ${s.url}`);
  if (s.dialog) lines.push('⚠ A modal dialog is open; only its elements are listed.');
  const max = o.max ?? 200;
  let shown = 0;
  let hiddenBelow = 0;
  for (const e of s.els) {
    const range = o.offscreen === false ? 0 : o.all ? 1e9 : 1;
    if (e.pos > range || e.pos < -range || (!o.all && e.pos < 0)) {
      if (e.pos > 0) hiddenBelow++;
      continue;
    }
    if (shown >= max) {
      hiddenBelow++;
      continue;
    }
    const mark = e.pos > 0 ? '↓' : e.pos < 0 ? '↑' : '';
    lines.push(`[${e.id}]${mark} ${describeEl(e, { options: true })}${e.focused ? ' *focused*' : ''}`);
    shown++;
  }
  if (!s.els.length) lines.push('(no interactive elements found)');
  const more = hiddenBelow + s.truncated;
  const scroll = s.scrollMax > 0 ? `scroll ${s.scrollY}/${s.scrollMax}px` : 'no scroll';
  lines.push(`(${scroll}${more ? `; ${more} more elements further down — \`sfb snapshot --all\` lists them` : ''}; ↓ = below the fold, ↑ = above)`);
  return lines.join('\n');
}

export function fmtMs(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`;
}
