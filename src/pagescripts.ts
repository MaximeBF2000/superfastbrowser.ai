// Functions evaluated *inside* the page (serialized by Playwright).
// They must be self-contained: no references to anything outside their own body.

export interface RawEl {
  /** Index into window.__sfb.nodes for this frame. */
  i: number;
  /** Display role: link, button, textbox, searchbox, combobox, checkbox, radio, select, tab, option... */
  role: string;
  /** What you can do with it. */
  act: 'click' | 'type' | 'select' | 'upload';
  name: string;
  value?: string;
  placeholder?: string;
  href?: string;
  checked?: boolean;
  expanded?: boolean;
  selected?: boolean;
  /** Options for <select>. */
  options?: string[];
  /** Disambiguating context (row / card / section text) for duplicated names. */
  ctx?: string;
  /** Vertical position relative to the viewport: 0 = in view, 1 = below, -1 = above. */
  pos: number;
  inDialog?: boolean;
  focused?: boolean;
  /** Pagination / "load more" control: always worth offering, wherever it is on the page. */
  pager?: boolean;
  /** Link to an anchor on this same page (skip links, table of contents): only scrolls. */
  anchor?: boolean;
  /** y coordinate (page) for ordering. */
  y: number;
}

export interface RawSnapshot {
  url: string;
  title: string;
  els: RawEl[];
  scrollY: number;
  scrollMax: number;
  vh: number;
  dialog: boolean;
  excerpt: string;
  headings: string[];
  alerts: string[];
  focusedIsText: boolean;
  truncated: number;
}

export function snapshotInPage(opts: { below: number; above: number; maxEls: number; excerptChars: number }): RawSnapshot {
  const w = window as any;
  const store = (w.__sfb = w.__sfb || {});
  store.nodes = [];
  store.gen = (store.gen || 0) + 1;
  const vh = window.innerHeight || 800;
  const vw = window.innerWidth || 1200;
  const minY = -vh * opts.above;
  const maxY = vh * (1 + opts.below);

  const CLICK_ROLES = new Set([
    'button', 'link', 'checkbox', 'radio', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
    'option', 'switch', 'treeitem', 'gridcell', 'row', 'columnheader',
  ]);
  const TYPE_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton']);
  const clean = (s: string | null | undefined, max = 80) => {
    if (!s) return '';
    s = s.replace(/\s+/g, ' ').trim();
    return s.length > max ? s.slice(0, max - 1) + '…' : s;
  };

  // Active modal dialog: restrict interaction to it (that's what a human can reach).
  let modal: Element | null = null;
  const dialogs = document.querySelectorAll('dialog[open], [role="dialog"][aria-modal="true"], [role="alertdialog"], [aria-modal="true"]');
  for (const d of Array.from(dialogs)) {
    const r = (d as HTMLElement).getBoundingClientRect();
    if (r.width > 20 && r.height > 20 && (d as any).checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) !== false) modal = d;
  }

  const visible = (el: Element, r: DOMRect) => {
    if (r.width < 2 || r.height < 2) {
      // Visually-hidden native checkbox/radio inputs are often styled via a label: keep them.
      return false;
    }
    // Custom-styled checkboxes/radios are often opacity:0 but still receive the click.
    const t = (el as HTMLInputElement).type;
    const styledToggle = el.tagName === 'INPUT' && (t === 'checkbox' || t === 'radio');
    if ((el as any).checkVisibility && !(el as any).checkVisibility({ visibilityProperty: true, opacityProperty: !styledToggle })) return false;
    return true;
  };

  const labelText = (el: Element): string => {
    const aria = el.getAttribute('aria-label');
    if (aria && aria.trim()) return aria;
    const lb = el.getAttribute('aria-labelledby');
    if (lb) {
      const root = el.getRootNode() as Document;
      const t = lb.split(/\s+/).map((id) => (root.getElementById?.(id) || document.getElementById(id))?.textContent || '').join(' ');
      if (t.trim()) return t;
    }
    const labels = (el as HTMLInputElement).labels;
    if (labels && labels.length) {
      const t = Array.from(labels).map((l) => l.innerText || l.textContent || '').join(' ');
      if (t.trim()) return t;
    }
    return '';
  };

  const nameOf = (el: Element, role: string): string => {
    let n = labelText(el);
    const tag = el.tagName;
    if (!n && (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT')) {
      const inp = el as HTMLInputElement;
      if (['submit', 'button', 'reset'].includes(inp.type)) n = inp.value;
      n = n || inp.getAttribute('placeholder') || el.getAttribute('title') || inp.getAttribute('name') || inp.getAttribute('id') || '';
    }
    if (!n && (role === 'checkbox' || role === 'radio' || role === 'switch')) {
      // Unlabeled toggle: the text right next to it ("<input> checkbox 1"), else its row/item.
      let sib: Node | null = el.nextSibling;
      while (sib && sib.nodeType === 3 && !sib.textContent!.trim()) sib = sib.nextSibling;
      if (sib && (sib.nodeType === 3 || (sib.nodeType === 1 && /^(SPAN|LABEL|B|STRONG|EM|I|SMALL|A)$/.test((sib as Element).tagName)))) n = sib.textContent || '';
      if (!n.trim()) {
        let prev: Node | null = el.previousSibling;
        while (prev && prev.nodeType === 3 && !prev.textContent!.trim()) prev = prev.previousSibling;
        if (prev && prev.nodeType === 3) n = prev.textContent || '';
      }
      if (!n.trim()) {
        const box = el.closest('li, tr, [role="row"], [role="listitem"], label, div');
        n = box ? (box as HTMLElement).innerText || '' : '';
      }
    }
    if (!n) n = (el as HTMLElement).innerText || '';
    if (!n.trim()) {
      const img = el.querySelector('img[alt], [aria-label], svg title, title');
      n = img?.getAttribute('alt') || img?.getAttribute('aria-label') || img?.textContent || el.getAttribute('title') || '';
    }
    if (!n.trim() && tag === 'A') {
      const href = el.getAttribute('href') || '';
      n = href.replace(/^https?:\/\/[^/]+/, '').slice(0, 40);
    }
    if (!n.trim() && role === 'button') n = el.getAttribute('data-testid') || el.className?.toString?.().split(' ')[0] || '';
    return clean(n);
  };

  const classify = (el: Element): { role: string; act: RawEl['act'] } | null => {
    const tag = el.tagName;
    const role = el.getAttribute('role');
    if ((el as any).disabled || el.getAttribute('aria-disabled') === 'true') return null;
    if (tag === 'INPUT') {
      const t = ((el as HTMLInputElement).type || 'text').toLowerCase();
      if (t === 'hidden') return null;
      if (t === 'checkbox' || t === 'radio') return { role: role === 'switch' ? 'switch' : t, act: 'click' };
      if (['submit', 'button', 'reset', 'image'].includes(t)) return { role: 'button', act: 'click' };
      if (t === 'file') return { role: 'file', act: 'upload' };
      if (t === 'range' || t === 'color') return { role: t, act: 'type' };
      if (t === 'search') return { role: 'searchbox', act: 'type' };
      if (['date', 'time', 'datetime-local', 'month', 'week'].includes(t)) return { role: t, act: 'type' };
      if (role === 'combobox' || el.getAttribute('list')) return { role: 'combobox', act: 'type' };
      return { role: t === 'text' ? 'textbox' : t, act: 'type' };
    }
    if (tag === 'TEXTAREA') return { role: 'textbox', act: 'type' };
    if (tag === 'SELECT') return { role: 'select', act: 'select' };
    if ((el as HTMLElement).isContentEditable && (el.parentElement && !(el.parentElement as HTMLElement).isContentEditable)) return { role: 'textbox', act: 'type' };
    if (role && TYPE_ROLES.has(role)) return { role, act: role === 'combobox' && tag !== 'INPUT' ? 'click' : 'type' };
    if (role && CLICK_ROLES.has(role)) return { role: role === 'gridcell' || role === 'row' ? 'cell' : role, act: 'click' };
    if (tag === 'A' && (el.hasAttribute('href') || el.hasAttribute('onclick'))) return { role: 'link', act: 'click' };
    if (tag === 'BUTTON') return { role: 'button', act: 'click' };
    if (tag === 'SUMMARY') return { role: 'button', act: 'click' };
    if (tag === 'LABEL' && (el as HTMLLabelElement).control) {
      const c = (el as HTMLLabelElement).control as HTMLInputElement;
      // Label stands in for a visually hidden checkbox/radio.
      if (c && (c.type === 'checkbox' || c.type === 'radio')) {
        const cr = c.getBoundingClientRect();
        if (cr.width < 2 || cr.height < 2 || getComputedStyle(c).opacity === '0') return { role: c.type, act: 'click' };
      }
      return null;
    }
    return null;
  };

  const els: RawEl[] = [];
  let truncated = 0;
  const seen = new Set<Element>();
  const insideClickable = new WeakSet<Element>();

  const consider = (el: Element, parentClickable: boolean) => {
    let cls = classify(el);
    if (!cls && !parentClickable) {
      // Generic clickable: onclick / tabindex / cursor:pointer leaf-ish widgets (div-buttons).
      const tag = el.tagName;
      if (tag === 'DIV' || tag === 'SPAN' || tag === 'LI' || tag === 'IMG' || tag === 'TD' || tag === 'I' || tag === 'svg' || tag === 'P' || tag === 'H3' || tag === 'H2' || tag === 'H4') {
        const ti = el.getAttribute('tabindex');
        if (el.hasAttribute('onclick') || (ti !== null && +ti >= 0 && tag !== 'DIV') || el.hasAttribute('jsaction') || el.hasAttribute('ng-click') || el.hasAttribute('@click')) {
          cls = { role: 'button', act: 'click' };
        } else {
          const rr = el.getBoundingClientRect();
          if (rr.width < 2 || rr.height < 2 || rr.bottom < minY || rr.top > maxY || rr.width * rr.height > vw * vh * 0.3) return false;
          const p = el.parentElement;
          const cs = getComputedStyle(el);
          if (cs.cursor === 'pointer' && (!p || getComputedStyle(p).cursor !== 'pointer') && ((el as HTMLElement).innerText || '').length < 80 && el.children.length < 6) {
            cls = { role: 'button', act: 'click' };
          }
        }
      }
    }
    if (!cls) return false;
    const r = el.getBoundingClientRect();
    if (!visible(el, r)) return false;
    if (r.bottom < minY || r.top > maxY || r.right < 0 || r.left > vw) return false;
    if (seen.has(el)) return true;
    seen.add(el);
    if (els.length >= opts.maxEls * 3) {
      truncated++;
      return true;
    }
    // 0 = in view; k > 0 = k screens below; k < 0 = k screens above.
    const pos = r.bottom <= 0 ? -1 - Math.floor(-r.bottom / vh) : r.top >= vh ? 1 + Math.floor((r.top - vh) / vh) : 0;
    const e: RawEl = { i: store.nodes.length, role: cls.role, act: cls.act, name: nameOf(el, cls.role), pos, y: r.top + window.scrollY };
    // Occlusion check for in-view elements: skip things covered by an overlay.
    if (pos === 0 && !modal) {
      const cx = Math.min(vw - 1, Math.max(0, r.left + Math.min(r.width / 2, 20)));
      const cy = Math.min(vh - 1, Math.max(0, r.top + r.height / 2));
      let hit = document.elementFromPoint(cx, cy) as Element | null;
      while (hit && hit.shadowRoot) {
        const inner = hit.shadowRoot.elementFromPoint(cx, cy);
        if (!inner || inner === hit) break;
        hit = inner;
      }
      if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) {
        // Allow labels that point to this control.
        if (!(hit.tagName === 'LABEL' && (hit as HTMLLabelElement).control === el)) {
          const hs = getComputedStyle(hit);
          if (hs.position === 'fixed' || hs.position === 'sticky' || +hs.zIndex > 0) return true; // covered by an overlay
        }
      }
    }
    if (cls.act === 'type' || cls.act === 'select') {
      const inp = el as HTMLInputElement;
      if (el.tagName === 'SELECT') {
        const sel = el as HTMLSelectElement;
        e.value = clean(sel.selectedOptions[0]?.text || '', 40);
        e.options = Array.from(sel.options).slice(0, 60).map((o) => clean(o.text, 50));
      } else if ((el as HTMLElement).isContentEditable && el.tagName !== 'INPUT') {
        e.value = clean((el as HTMLElement).innerText, 60);
      } else {
        e.value = inp.type === 'password' ? (inp.value ? '••••' : '') : clean(inp.value, 60);
        const ph = inp.getAttribute?.('placeholder');
        if (ph && clean(ph) !== e.name) e.placeholder = clean(ph, 50);
      }
    }
    if (cls.role === 'checkbox' || cls.role === 'radio' || cls.role === 'switch') {
      const ctl = el.tagName === 'LABEL' ? ((el as HTMLLabelElement).control as HTMLInputElement) : (el as HTMLInputElement);
      e.checked = ctl?.checked ?? el.getAttribute('aria-checked') === 'true';
    }
    const exp = el.getAttribute('aria-expanded');
    if (exp !== null) e.expanded = exp === 'true';
    const sel = el.getAttribute('aria-selected') ?? el.getAttribute('aria-pressed') ?? el.getAttribute('aria-current');
    if (sel === 'true' || sel === 'page') e.selected = true;
    if (el.tagName === 'A') {
      const href = (el as HTMLAnchorElement).href;
      if (href && !href.startsWith('javascript:')) {
        try {
          const u = new URL(href);
          e.href = u.origin === location.origin ? u.pathname + u.search + u.hash : u.host + u.pathname;
          if (e.href.length > 60) e.href = e.href.slice(0, 59) + '…';
        } catch {}
      }
    }
    if (el.tagName === 'A') {
      const raw = el.getAttribute('href') || '';
      if (raw.startsWith('#') && !raw.startsWith('#/') && !raw.startsWith('#!') && raw.length > 1) e.anchor = true;
    }
    if (el.getAttribute('rel')?.split(/\s+/).includes('next') || /^(next( page)?|more|load more|show more|see more|older( posts)?|newer( posts)?|previous( page)?|prev|›|»|→|>|>>|\d{1,3})$/i.test(e.name) || /\b(next|more) (page|results|stories|posts|items)\b/i.test(e.name + ' ' + (el.getAttribute('aria-label') || ''))) e.pager = true;
    if (modal && modal.contains(el)) e.inDialog = true;
    if (document.activeElement === el) e.focused = true;
    store.nodes.push(el);
    els.push(e);
    if (cls.act === 'click') insideClickable.add(el);
    return true;
  };

  const walk = (root: Element | ShadowRoot | Document, parentClickable: boolean) => {
    const kids = (root as Element).children;
    for (let k = 0; k < kids.length; k++) {
      const el = kids[k];
      const tag = el.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE' || tag === 'HEAD' || tag === 'svg' && parentClickable) continue;
      if (modal && !modal.contains(el) && !el.contains(modal)) continue;
      const isCl = consider(el, parentClickable);
      const clickableHere = parentClickable || (isCl && insideClickable.has(el));
      if (el.shadowRoot) walk(el.shadowRoot, clickableHere);
      if (tag === 'SELECT' || tag === 'TEXTAREA') continue;
      // Do not descend into clickable leaves except to find real form controls.
      walk(el, clickableHere);
    }
  };
  walk(document.body || document.documentElement, false);

  // Too many? Keep the ones nearest to the viewport.
  if (els.length > opts.maxEls) {
    const keep = new Set(els.slice().sort((a, b) => Math.abs(a.pos) - Math.abs(b.pos) || a.y - b.y).slice(0, opts.maxEls));
    truncated += els.length - keep.size;
    els.splice(0, els.length, ...els.filter((e) => keep.has(e)));
  }
  // Disambiguate duplicate names with nearby context (card / row / section heading).
  const counts = new Map<string, number>();
  for (const e of els) counts.set(e.role + '|' + e.name, (counts.get(e.role + '|' + e.name) || 0) + 1);
  for (const e of els) {
    if ((counts.get(e.role + '|' + e.name) || 0) > 1 || e.name.length < 3) {
      const el = store.nodes[e.i] as Element;
      const box = el.closest('li, tr, article, [role="row"], [role="listitem"], [role="article"], .card, [class*="card"], [class*="item"], [class*="product"], [class*="result"], fieldset, form, section');
      if (box) {
        const h = box.querySelector('h1, h2, h3, h4, h5, h6, [role="heading"], legend, strong, b, a[href]');
        let t = (h && h !== el && !el.contains(h) ? (h as HTMLElement).innerText : '') || (box as HTMLElement).innerText || '';
        t = clean(t.replace(e.name, ''), 60);
        if (t) e.ctx = t;
      }
    }
  }

  // Short visible-text excerpt and headings: lets the decision model judge "is the goal done?".
  const headings: string[] = [];
  for (const h of Array.from(document.querySelectorAll('h1, h2, h3, [role="heading"]')).slice(0, 60)) {
    const r = h.getBoundingClientRect();
    if (r.width > 0 && r.bottom > 0 && r.top < vh * 1.5) {
      const t = clean((h as HTMLElement).innerText, 70);
      if (t) headings.push(t);
    }
    if (headings.length >= 8) break;
  }
  let excerpt = '';
  const isShown = (el: Element | null) => !!el && (el as HTMLElement).offsetHeight > 0 && ((el as any).checkVisibility?.({ visibilityProperty: true }) ?? true);
  const mains = Array.from(document.querySelectorAll('main, [role="main"]')).filter(isShown);
  const scope = modal || (mains.length === 1 ? mains[0] : null) || document.body;
  if (scope) {
    const tw = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    let last: Element | null = null;
    while ((node = tw.nextNode()) && excerpt.length < opts.excerptChars) {
      const t = node.textContent?.replace(/\s+/g, ' ').trim();
      if (!t) continue;
      const p = node.parentElement;
      if (!p || p.closest('script,style,noscript,nav,footer,header')) continue;
      if (p !== last) {
        const r = p.getBoundingClientRect();
        if (r.bottom < 0 || r.top > vh || r.width === 0) continue;
        if ((p as any).checkVisibility && !(p as any).checkVisibility({ visibilityProperty: true })) continue;
      }
      excerpt += (p !== last ? ' | ' : ' ') + t;
      last = p;
    }
  }
  // Status / alert / toast messages: the main feedback signal after an action.
  const alerts: string[] = [];
  for (const el of Array.from(document.querySelectorAll('[role="status"], [role="alert"], [aria-live="polite"], [aria-live="assertive"], .toast, .alert, .notification, .flash, .error, .success')).slice(0, 30)) {
    if (!isShown(el)) continue;
    const t = clean((el as HTMLElement).innerText, 140);
    if (t && !alerts.includes(t)) alerts.push(t);
    if (alerts.length >= 4) break;
  }
  const ae = document.activeElement as HTMLElement | null;
  const focusedIsText = !!ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable);
  const se = document.scrollingElement || document.documentElement;
  return {
    url: location.href,
    title: document.title,
    els,
    scrollY: Math.round(window.scrollY),
    scrollMax: Math.max(0, Math.round(se.scrollHeight - vh)),
    vh,
    dialog: !!modal,
    excerpt: excerpt.slice(0, opts.excerptChars).replace(/^ \| /, ''),
    headings,
    alerts,
    focusedIsText,
    truncated,
  };
}

/** Readable markdown-ish text of the page (for `read` / extraction). */
export function pageTextInPage(opts: { maxChars: number; viewportOnly: boolean; selector?: string }): string {
  const vh = window.innerHeight;
  let root: Element | null = null;
  if (opts.selector) root = document.querySelector(opts.selector);
  if (!root) {
    const dlg = Array.from(document.querySelectorAll('dialog[open], [role="dialog"][aria-modal="true"]')).find((d) => (d as HTMLElement).offsetHeight > 20);
    root = dlg || document.body;
  }
  const out: string[] = [];
  let len = 0;
  const BLOCK = /^(P|DIV|SECTION|ARTICLE|MAIN|ASIDE|HEADER|FOOTER|NAV|UL|OL|LI|TABLE|TR|H[1-6]|BLOCKQUOTE|PRE|FORM|FIELDSET|DL|DT|DD|FIGURE|FIGCAPTION|DETAILS|SUMMARY|BR|HR)$/;
  let line = '';
  const flush = (prefix = '') => {
    const t = line.replace(/\s+/g, ' ').trim();
    if (t) {
      const s = prefix + t;
      if (out[out.length - 1] !== s) {
        out.push(s);
        len += s.length + 1;
      }
    }
    line = '';
  };
  const visit = (el: Element, depth: number) => {
    if (len > opts.maxChars) return;
    const tag = el.tagName;
    if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SVG|svg|IFRAME|CANVAS)$/.test(tag)) return;
    if ((el as any).checkVisibility && !(el as any).checkVisibility({ visibilityProperty: true, opacityProperty: true })) return;
    if (opts.viewportOnly) {
      const r = el.getBoundingClientRect();
      if (r.bottom < 0 || r.top > vh) return;
    }
    if (/^H[1-6]$/.test(tag)) {
      flush();
      line = (el as HTMLElement).innerText;
      flush('#'.repeat(+tag[1]) + ' ');
      return;
    }
    if (tag === 'TR') {
      flush();
      const cells = Array.from((el as HTMLTableRowElement).cells).map((c) => (c as HTMLElement).innerText.replace(/\s+/g, ' ').trim());
      line = cells.join(' | ');
      flush('| ');
      return;
    }
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      const v = (el as HTMLInputElement).value;
      if (v && (el as HTMLInputElement).type !== 'password') line += ` [${v}] `;
      return;
    }
    if (tag === 'IMG') {
      const alt = el.getAttribute('alt');
      if (alt) line += ` [img: ${alt}] `;
      return;
    }
    const isBlock = BLOCK.test(tag);
    if (isBlock) flush(tag === 'LI' ? '' : '');
    const liPrefix = tag === 'LI' ? '- ' : '';
    if (liPrefix) line = '';
    const roots: (Element | ShadowRoot)[] = el.shadowRoot ? [el.shadowRoot] : [];
    roots.push(el);
    for (const r of roots) {
      for (const n of Array.from(r.childNodes)) {
        if (n.nodeType === 3) line += n.textContent;
        else if (n.nodeType === 1) visit(n as Element, depth + 1);
      }
    }
    if (isBlock) flush(liPrefix);
  };
  visit(root!, 0);
  flush();
  const text = out.join('\n');
  return text.length > opts.maxChars ? text.slice(0, opts.maxChars) + '\n…(truncated)' : text;
}

/** Wait until the DOM stops changing for `quietMs` (capped at `maxMs`). */
export function domQuietInPage(opts: { quietMs: number; maxMs: number }): Promise<number> {
  return new Promise((resolve) => {
    const t0 = performance.now();
    let last = t0;
    const mo = new MutationObserver(() => {
      last = performance.now();
    });
    mo.observe(document.documentElement || document, { subtree: true, childList: true, attributes: true, characterData: true });
    const tick = () => {
      const now = performance.now();
      if (now - last >= opts.quietMs || now - t0 >= opts.maxMs) {
        mo.disconnect();
        resolve(Math.round(now - t0));
      } else setTimeout(tick, 16);
    };
    setTimeout(tick, Math.min(opts.quietMs, 30));
  });
}

/** Scroll the page or, if the page itself does not scroll, the largest visible scroll container. */
export function scrollInPage(opts: { dy: number; index?: number }): { scrolled: number; target: string } {
  const w = window as any;
  let target: Element | null = null;
  if (opts.index !== undefined && w.__sfb?.nodes?.[opts.index]) {
    let el: Element | null = w.__sfb.nodes[opts.index];
    while (el && !(el.scrollHeight > el.clientHeight + 4 && /(auto|scroll)/.test(getComputedStyle(el).overflowY))) el = el.parentElement;
    target = el;
  }
  const se = document.scrollingElement || document.documentElement;
  if (!target && se.scrollHeight > window.innerHeight + 4) target = se;
  if (!target) {
    let best: Element | null = null;
    let area = 0;
    for (const el of Array.from(document.querySelectorAll('*'))) {
      if (el.scrollHeight > el.clientHeight + 20) {
        const oy = getComputedStyle(el).overflowY;
        if (oy !== 'auto' && oy !== 'scroll') continue;
        const r = el.getBoundingClientRect();
        const a = r.width * r.height;
        if (a > area) {
          area = a;
          best = el;
        }
      }
    }
    target = best || se;
  }
  const before = target.scrollTop;
  const dy = opts.dy === 0 ? 0 : opts.dy;
  if (target === se) window.scrollBy(0, dy);
  else target.scrollTop += dy;
  return { scrolled: Math.round(target.scrollTop - before), target: target === se ? 'page' : target.tagName.toLowerCase() };
}

/** Draw numbered boxes over indexed elements (set-of-mark) for screenshots. */
export function marksInPage(show: boolean): number {
  const w = window as any;
  document.getElementById('__sfb_marks')?.remove();
  if (!show) return 0;
  const host = document.createElement('div');
  host.id = '__sfb_marks';
  host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647';
  const nodes: Element[] = w.__sfb?.nodes || [];
  const off: number = w.__sfb?.offset || 0;
  nodes.forEach((el, i) => {
    const r = el.getBoundingClientRect();
    if (r.bottom < 0 || r.top > innerHeight || r.width < 2) return;
    const b = document.createElement('div');
    b.style.cssText = `position:fixed;left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px;outline:2px solid #e6007a;`;
    const l = document.createElement('span');
    l.textContent = String(i + 1 + off);
    l.style.cssText = 'position:absolute;left:-2px;top:-14px;background:#e6007a;color:#fff;font:bold 11px monospace;padding:0 3px;border-radius:2px';
    b.appendChild(l);
    host.appendChild(b);
  });
  document.documentElement.appendChild(host);
  return host.childElementCount;
}
