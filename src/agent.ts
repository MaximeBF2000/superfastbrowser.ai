// The fast autonomous loop behind `sfb do`.
//
// Each step: 1 atomic snapshot → 1 decision request (action-target pairs + "is the goal done?"
// + speculative value pick) → execute → settle. A small generative model is called only when
// text must be invented. When the decision model is unsure, the loop stops and hands control back
// to the parent agent with ranked candidates ("needs_help"): the parent LLM is the escalation tier.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { type Config, TRACE_DIR, CACHE_FILE } from './config.ts';
import { type El, type Snapshot, type Tab, snapshot, settle, clickEl, typeEl, selectEl, scrollPage, signature, goto, pageText } from './browser.ts';
import { decide, write, parseJsonLoose, type ChoiceAnswer, type NoulAnswer, type Question, ModelError } from './models.ts';
import { describeEl, formatSnapshot } from './format.ts';

export interface DoOptions {
  goals: string[];
  task?: string;
  data: Record<string, string>;
  maxSteps: number;
  allowRisky: boolean;
  cache: boolean;
  url?: string;
  /** Internal: this goal is a sub-goal followed by more. */
  intermediate?: boolean;
}

export interface StepLog {
  n: number;
  action: string;
  conf: number;
  source: 'decider' | 'fallback' | 'cache' | 'parent';
  decideMs?: number;
  writeMs?: number;
  actMs: number;
  effect?: string;
}

export type DoStatus = 'done' | 'needs_help' | 'needs_confirmation' | 'blocked' | 'max_steps' | 'error';

export interface DoResult {
  status: DoStatus;
  goal: string;
  message: string;
  steps: StepLog[];
  url: string;
  title: string;
  ms: { total: number; decide: number; write: number; browser: number };
  decisions: number;
  cachedSteps: number;
  candidates?: { id: number; action: string; p: number }[];
  pending?: { id: number; action: string };
  doneConfidence?: number;
  snapshot?: string;
  trace: string;
  dialog?: string;
  downloads?: string[];
}

type OpKind = 'click' | 'type' | 'select' | 'scroll_down' | 'scroll_up' | 'back' | 'enter' | 'wait' | 'done' | 'stuck';
interface Opt {
  key: string;
  kind: OpKind;
  label: string;
  el?: El;
}

interface StepDecision {
  chosen?: Opt;
  conf: number;
  confident: boolean;
  pDone: number;
  candidates: { id: number; action: string; p: number }[];
  res: import('./models.ts').DecideResult;
}

interface Hist {
  text: string;
  kind: OpKind;
  sig?: string;
  value?: string;
  dataKey?: string;
  effect: boolean;
  navigated?: boolean;
}

const RISKY = /\b(pay( now)?|purchase|buy( it)? now|place (your |the )?order|complete (your |the )?(order|purchase|payment)|confirm (and pay|order|payment|purchase|booking)|book now|delete|remove (my )?account|close (my )?account|deactivate|transfer( money)?|send money|submit payment|donate|unsubscribe)\b/i;

const STOP = new Set('the a an to of and or in on for with at by from into is are be it this that then go open find click page site web website please your my me i you get show search look up using use via as about all any some its it\'s should'.split(' '));

function tokens(s: string): string[] {
  return (s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').match(/[\p{L}\p{N}$€£]+/gu) || []).filter((w) => w.length > 1 && !STOP.has(w));
}

function relevance(goalToks: string[], e: El): number {
  const hay = tokens(`${e.name} ${e.ctx || ''} ${e.placeholder || ''} ${e.href || ''} ${e.value || ''}`);
  if (!hay.length) return 0;
  let s = 0;
  for (const g of goalToks) {
    for (const h of hay) {
      if (h === g) {
        s += 1;
        break;
      }
      if (g.length >= 4 && h.length >= 4 && (h.startsWith(g.slice(0, 4)) || g.startsWith(h.slice(0, 4)))) {
        s += 0.5;
        break;
      }
    }
  }
  return s;
}

/** Values the agent may need to type: explicit --data plus quoted strings in the goal. */
function candidateValues(goal: string, data: Record<string, string>): Record<string, string> {
  const vals: Record<string, string> = { ...data };
  const re = /"([^"]{1,120})"|“([^”]{1,120})”|«\s?([^»]{1,120}?)\s?»|'([^']{2,120})'(?![a-z])/g;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(goal))) {
    const v = m[1] || m[2] || m[3] || m[4];
    if (v && !Object.values(vals).includes(v)) vals[`quoted_${++k}`] = v;
  }
  return vals;
}

function stateSig(s: Snapshot): string {
  const h = createHash('md5');
  h.update(s.url + '\n' + s.title + '\n' + s.scrollY + '\n' + s.excerpt.slice(0, 600) + '\n' + s.alerts.join('\n'));
  for (const e of s.els.slice(0, 80)) h.update(`${signature(e)}|${e.value ?? ''}|${e.checked ?? ''}|${e.expanded ?? ''}\n`);
  return h.digest('hex');
}

/** Human-readable summary of what an action changed: new page, new text, changed controls. */
function describeChange(a: Snapshot, b: Snapshot): string {
  const parts: string[] = [];
  if (a.url !== b.url || a.title !== b.title) parts.push(`now on "${b.title.slice(0, 50)}"`);
  if (b.dialog && !a.dialog) parts.push('a dialog opened');
  if (a.dialog && !b.dialog) parts.push('the dialog closed');
  const newAlerts = b.alerts.filter((x) => !a.alerts.includes(x));
  if (newAlerts.length) parts.push(`message: ${newAlerts.slice(0, 2).map((x) => JSON.stringify(x.slice(0, 80))).join(', ')}`);
  const oldSeg = new Set(a.excerpt.split(' | '));
  const fresh = b.excerpt.split(' | ').filter((x) => x.length > 2 && !oldSeg.has(x));
  if (fresh.length && a.url === b.url) parts.push(`new text: ${fresh.slice(0, 3).map((x) => JSON.stringify(x.slice(0, 50))).join(', ')}`);
  if (a.url === b.url) {
    const oldNames = new Set(a.els.map((e) => `${e.role}|${e.name}|${e.value ?? ''}|${e.checked ?? ''}`));
    const changed = b.els.filter((e) => Math.abs(e.pos) <= 1 && !oldNames.has(`${e.role}|${e.name}|${e.value ?? ''}|${e.checked ?? ''}`));
    if (changed.length && changed.length <= 6) parts.push(`changed: ${changed.slice(0, 3).map((e) => `${e.role} "${e.name.slice(0, 30)}"${e.checked !== undefined ? (e.checked ? ' [checked]' : ' [unchecked]') : ''}${e.value ? ` = "${e.value.slice(0, 20)}"` : ''}`).join(', ')}`);
    else if (changed.length > 6) parts.push(`${changed.length} elements changed`);
  }
  return parts.join('; ') || 'page updated';
}

function cacheKey(origin: string, goal: string, data: Record<string, string>): string {
  return createHash('sha1').update(`${origin}\n${goal.trim().toLowerCase()}\n${Object.keys(data).sort().join(',')}`).digest('hex').slice(0, 16);
}

interface CachedStep {
  kind: OpKind;
  sig?: string;
  role?: string;
  name?: string;
  value?: string;
  dataKey?: string;
}

export function loadCache(): Record<string, { goal: string; origin: string; steps: CachedStep[]; hits: number; confirmations?: number; saved: string }> {
  try {
    return JSON.parse(readFileSync(CACHE_FILE, 'utf8'));
  } catch {
    return {};
  }
}

export class Agent {
  cfg: Config;
  tab: Tab;
  trace: string;
  private traceFile: string;
  ms = { decide: 0, write: 0, browser: 0 };
  /** Actions from earlier sub-goals, shown to the model so it knows what was already done. */
  private prior: Hist[] = [];
  private lastHist: Hist[] = [];
  private doneGoals: string[] = [];
  private goalText = '';
  private values: Record<string, string> = {};
  decisions = 0;

  constructor(cfg: Config, tab: Tab) {
    this.cfg = cfg;
    this.tab = tab;
    this.trace = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + '-' + randomBytes(2).toString('hex');
    mkdirSync(TRACE_DIR, { recursive: true });
    this.traceFile = join(TRACE_DIR, `${this.trace}.jsonl`);
  }

  private log(ev: Record<string, unknown>) {
    try {
      appendFileSync(this.traceFile, JSON.stringify({ t: Date.now(), ...ev }) + '\n');
    } catch {}
  }

  async run(o: DoOptions): Promise<DoResult> {
    const t0 = Date.now();
    this.log({ ev: 'start', ...o });
    if (o.url) {
      const tb = Date.now();
      await goto(this.tab, o.url);
      this.ms.browser += Date.now() - tb;
    }
    let last: DoResult | undefined;
    const allSteps: StepLog[] = [];
    let cached = 0;
    for (let g = 0; g < o.goals.length; g++) {
      const goal = o.goals[g];
      // Show only completed sub-goals (never upcoming ones: the model would jump ahead).
      const task = o.task;
      this.doneGoals = o.goals.slice(0, g);
      last = await this.runGoal(goal, task, { ...o, intermediate: g < o.goals.length - 1 }, allSteps);
      this.prior.push(...this.lastHist.map((h) => ({ ...h, navigated: false, text: `${h.text} [sub-goal ${g + 1}]` })));
      cached += last.cachedSteps;
      if (last.status !== 'done') {
        if (o.goals.length > 1) last.message = `Sub-goal ${g + 1}/${o.goals.length} ("${goal}") stopped: ${last.message}`;
        break;
      }
    }
    const r = last!;
    r.steps = allSteps;
    r.cachedSteps = cached;
    r.ms = { total: Date.now() - t0, ...this.ms };
    r.decisions = this.decisions;
    r.trace = this.trace;
    if (this.tab.lastDialog) r.dialog = this.tab.lastDialog;
    if (this.tab.downloads.length) r.downloads = this.tab.downloads;
    if (o.goals.length > 1) r.goal = o.goals.join(' → ');
    this.log({ ev: 'end', status: r.status, message: r.message, ms: r.ms });
    return r;
  }

  private async snap(): Promise<Snapshot> {
    const tb = Date.now();
    const s = await snapshot(this.tab);
    this.ms.browser += Date.now() - tb;
    return s;
  }

  private result(status: DoStatus, goal: string, message: string, snap: Snapshot, extra: Partial<DoResult> = {}): DoResult {
    return {
      status,
      goal,
      message,
      steps: [],
      url: snap.url,
      title: snap.title,
      ms: { total: 0, ...this.ms },
      decisions: this.decisions,
      cachedSteps: 0,
      snapshot: formatSnapshot(snap, { max: 80 }),
      trace: this.trace,
      ...extra,
    };
  }

  private async runGoal(goal: string, task: string | undefined, o: DoOptions, steps: StepLog[]): Promise<DoResult> {
    const values = candidateValues(goal + ' ' + (task || ''), o.data);
    const hist: Hist[] = [];
    this.lastHist = hist;
    this.goalText = goal;
    this.values = values;
    const dead = new Set<string>();
    let noEffectStreak = 0;
    // Cycle detection: the same page state seen again means the agent is going in circles.
    const seenStates = new Map<string, number>();
    let bestDone = { p: 0, sig: '' };
    let snap = await this.snap();
    const origin = (() => {
      try {
        return new URL(snap.url).origin;
      } catch {
        return snap.url;
      }
    })();
    const key = cacheKey(origin, goal, o.data);
    let cachedSteps = 0;

    // L0: replay a previously successful trajectory without any model call.
    if (o.cache && this.cfg.cache) {
      const entry = loadCache()[key];
      // Replay only trajectories that succeeded the same way at least twice (one lucky or
      // wrongly-judged run must not become a permanent macro).
      if (entry && (entry.confirmations ?? 1) >= 2) {
        for (const cs of entry.steps) {
          const ok = await this.replayStep(cs, values, snap, hist, steps);
          if (!ok) break;
          cachedSteps++;
          snap = await this.snap();
        }
        this.log({ ev: 'replay', key, replayed: cachedSteps, of: entry.steps.length });
      }
    }

    const goalToks = tokens(goal + ' ' + Object.values(values).join(' '));
    for (let step = 0; step < o.maxSteps; step++) {
      const opts = this.buildOptions(snap, goalToks, hist, dead);
      const state = this.buildState(goal, task, values, snap, hist, opts);
      let d: StepDecision;
      try {
        d = await this.decideStep(state, opts, values);
      } catch (e) {
        return this.result('error', goal, (e as Error).message, snap, { cachedSteps });
      }
      let source: StepLog['source'] = 'decider';
      const pDone = d.pDone;
      const sigNow = stateSig(snap);
      const arrived = hist.length === 0 || hist[hist.length - 1].effect;
      const visits = (seenStates.get(sigNow) || 0) + (arrived ? 1 : 0);
      seenStates.set(sigNow, visits);
      if (pDone > bestDone.p) bestDone = { p: pDone, sig: sigNow };
      if (visits >= 2 && hist.length >= 2) {
        // Back on a page we already acted on. If it was the most "complete"-looking page, accept it.
        if (bestDone.sig === sigNow && pDone >= 0.6) return this.result('done', goal, `Goal looks complete (p=${pDone.toFixed(2)}; stopped a navigation loop here).`, snap, { cachedSteps, doneConfidence: pDone });
        return this.result('needs_help', goal, 'The agent is going in circles between the same pages. Give a more specific goal or act directly.', snap, { candidates: d.candidates, cachedSteps, doneConfidence: pDone });
      }
      // Goal reached?
      // Stop when "done" is the top action and the completion check agrees. A strong completion
      // score alone is not enough: when a concrete action (e.g. "Send") still dominates, the
      // goal is usually only half done (text typed, not submitted).
      const pDoneAct = (d.res.answers.action as ChoiceAnswer).probabilities['done'] ?? 0;
      // Intermediate sub-goals are checklist items: advance as soon as the completion check agrees
      // (the model often already works on the next item, which is fine).
      const intermediate = !!o.intermediate;
      // High completion + no confident next action = done. High completion + a confident next
      // action (e.g. "Send") = keep going.
      if ((d.chosen?.kind === 'done' && pDone >= 0.5) || (pDone >= 0.97 && pDoneAct >= 0.1) || (intermediate && hist.length > 0 && pDone >= 0.8) || (hist.length > 0 && pDone >= 0.8 && !d.confident)) {
        if (o.cache && hist.length && this.cfg.cache) this.saveTrajectory(key, goal, origin, hist);
        return this.result('done', goal, `Goal complete (p=${pDone.toFixed(2)}).`, snap, { cachedSteps, doneConfidence: pDone });
      }
      // Unsure? Try the bigger decision model, then hand back to the parent agent.
      if (!d.confident && this.cfg.deciderFallbackModel) {
        try {
          const d2 = await this.decideStep(state, opts, values, this.cfg.deciderFallbackModel);
          if (d2.confident || d2.conf > d.conf) {
            d = d2;
            source = 'fallback';
          }
        } catch {}
      }
      const res = d.res;
      const chosen = d.chosen;
      const q1 = d.conf;
      const candidates = d.candidates;
      if (!chosen || !d.confident) {
        return this.result('needs_help', goal, `Not confident about the next action (top p=${q1.toFixed(2)}). Pick one of the candidates (e.g. \`sfb click <id>\`) or give a more specific goal, then run \`sfb do\` again.`, snap, { candidates, cachedSteps, doneConfidence: pDone });
      }
      if (chosen.kind === 'stuck') {
        return this.result('blocked', goal, 'The page does not allow progress toward the goal (login wall, captcha, missing information or wrong page?).', snap, { candidates, cachedSteps, doneConfidence: pDone });
      }
      if (chosen.kind === 'done') {
        return this.result('needs_help', goal, `The model leans "complete" but is unsure (p=${pDone.toFixed(2)}). Verify with \`sfb read\`.`, snap, { candidates, cachedSteps, doneConfidence: pDone });
      }
      if (chosen.kind === 'click' && chosen.el && !o.allowRisky && RISKY.test(chosen.el.name)) {
        return this.result('needs_confirmation', goal, `Next action looks irreversible: ${chosen.label}. Ask the user, then run \`sfb click ${chosen.el.id}\` or re-run with --allow-risky.`, snap, { pending: { id: chosen.el.id, action: chosen.label }, candidates, cachedSteps });
      }

      // Execute.
      const before = stateSig(snap);
      const beforeUrl = snap.url;
      const prevSnap = snap;
      const ta = Date.now();
      let text: string | undefined;
      let dataKey: string | undefined;
      let writeMs: number | undefined;
      let histText = '';
      try {
        switch (chosen.kind) {
          case 'click':
            await clickEl(this.tab, chosen.el!);
            histText = `clicked ${describeEl(chosen.el!, { href: false })}`;
            break;
          case 'type': {
            const v = await this.pickText(goal, task, values, chosen.el!, snap, hist, res.answers.value as ChoiceAnswer | undefined);
            if (v.text == null) return this.result('needs_help', goal, `Need a value to type into ${describeEl(chosen.el!)}. Re-run with --data name=value or type it yourself: \`sfb type ${chosen.el!.id} "..."\`.`, snap, { candidates, cachedSteps });
            text = v.text;
            dataKey = v.dataKey;
            writeMs = v.ms;
            await typeEl(this.tab, chosen.el!, text);
            histText = `typed ${JSON.stringify(text)} into ${describeEl({ ...chosen.el!, value: undefined }, { href: false })}`;
            break;
          }
          case 'select': {
            const opt = await this.pickOption(state, chosen.el!);
            if (!opt) return this.result('needs_help', goal, `Unsure which option to pick in ${describeEl(chosen.el!, { options: true })}. Use \`sfb select ${chosen.el!.id} "<option>"\`.`, snap, { candidates, cachedSteps });
            text = await selectEl(this.tab, chosen.el!, opt);
            histText = `selected ${JSON.stringify(text)} in ${describeEl({ ...chosen.el!, value: undefined }, { href: false })}`;
            break;
          }
          case 'scroll_down':
          case 'scroll_up':
            await scrollPage(this.tab, chosen.kind === 'scroll_down' ? 'down' : 'up');
            histText = chosen.kind === 'scroll_down' ? 'scrolled down' : 'scrolled up';
            break;
          case 'back':
            await this.tab.page.goBack({ waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => {});
            histText = 'went back to the previous page';
            break;
          case 'enter':
            await this.tab.page.keyboard.press('Enter');
            histText = 'pressed Enter';
            break;
          case 'wait':
            await new Promise((r) => setTimeout(r, 700));
            histText = 'waited for the page';
            break;
        }
      } catch (e) {
        const msg = (e as Error).message.split('\n')[0];
        histText = `FAILED to ${chosen.label}: ${msg.slice(0, 120)}`;
        if (chosen.el) dead.add(signature(chosen.el));
      }
      const settleMs = await settle(this.tab, { maxMs: chosen.kind === 'type' ? 1200 : 3000 });
      // Autocomplete suggestions need a moment after typing.
      this.ms.browser += Date.now() - ta;
      snap = await this.snap();
      const effect = stateSig(snap) !== before;
      let effectNote = '';
      if (!effect) effectNote = ' → no visible change';
      else effectNote = ' → ' + describeChange(prevSnap, snap);
      hist.push({ text: histText + effectNote, kind: chosen.kind, sig: chosen.el ? signature(chosen.el) : undefined, value: text, dataKey, effect, navigated: snap.url !== beforeUrl });
      steps.push({ n: steps.length + 1, action: chosen.label.replace(/^(\w+)/, '$1') + (text && chosen.kind === 'type' ? ` ← ${JSON.stringify(text)}` : '') + (text && chosen.kind === 'select' ? ` ← ${JSON.stringify(text)}` : ''), conf: +q1.toFixed(3), source, decideMs: res.ms, writeMs, actMs: Date.now() - ta, effect: effect ? undefined : 'no change' });
      this.log({ ev: 'act', step, action: histText, effect, settleMs, actMs: Date.now() - ta });

      // Same click 3 times in a row: stop offering it (quantity steppers rarely need more).
      const last3 = hist.slice(-3);
      if (chosen.el && last3.length === 3 && last3.every((h) => h.sig === signature(chosen.el!) && h.kind === chosen.kind)) dead.add(signature(chosen.el));
      const scrolls = hist.slice(-4).filter((h) => h.kind === 'scroll_down' || h.kind === 'scroll_up').length;
      if (scrolls >= 4) {
        dead.add('scroll_down');
        dead.add('scroll_up');
      }
      if (!effect) {
        noEffectStreak++;
        if (chosen.el && chosen.kind !== 'type') dead.add(signature(chosen.el));
        if (chosen.kind === 'scroll_down' || chosen.kind === 'scroll_up' || chosen.kind === 'wait') dead.add(chosen.kind);
        if (noEffectStreak >= 3) return this.result('needs_help', goal, 'The last 3 actions had no visible effect; the agent seems stuck.', snap, { cachedSteps });
      } else {
        noEffectStreak = 0;
        if (chosen.kind !== 'scroll_down' && chosen.kind !== 'scroll_up') {
          dead.delete('scroll_down');
          dead.delete('scroll_up');
        }
        dead.delete('wait');
      }
    }
    return this.result('max_steps', goal, `Stopped after ${o.maxSteps} steps without reaching the goal.`, snap, { cachedSteps });
  }

  /**
   * One decision request: a single choice over every valid action-target pair (the full element
   * table is in the shared state, options stay short), plus "is the goal complete?" and, when
   * values are known, "which value to type?". A/B tests showed this beats factored op/target heads:
   * an operation head that cannot weigh concrete targets drifts toward scrolling.
   */
  private async decideStep(state: string, opts: Opt[], values: Record<string, string>, model?: string): Promise<StepDecision> {
    const short = (x: Opt) => {
      if (!x.el) return x.label;
      const e = x.el;
      const n = e.name.length > 40 ? e.name.slice(0, 39) + '…' : e.name;
      const verb = x.kind === 'type' ? 'type into' : x.kind === 'select' ? 'choose an option in' : 'click';
      let st = '';
      if (e.checked !== undefined) st += e.checked ? ' [checked]' : ' [unchecked]';
      if (e.expanded !== undefined) st += e.expanded ? ' [expanded]' : '';
      if (e.value !== undefined && e.role !== 'button') st += e.value ? ` (has "${e.value.slice(0, 25)}")` : ' (empty)';
      return `${verb} [${e.id}] ${e.role} "${n}"${st}${e.ctx ? ` (${e.ctx.slice(0, 30)})` : ''}`;
    };
    const questions: Record<string, Question> = {
      action: { type: 'choice', instructions: 'A browser agent works toward the goal. Which action should it take next?', criteria: Object.fromEntries(opts.map((x) => [x.key, short(x)])) },
      complete: { type: 'noul', instructions: 'Is every part of the goal already done (forms submitted, messages sent, items added, the right page open), so the agent can stop now?' },
    };
    const valKeys = Object.keys(values);
    if (valKeys.length && opts.some((x) => x.kind === 'type')) {
      questions.value = { type: 'choice', instructions: 'If text has to be typed into a field next, which value should be typed?', criteria: { ...Object.fromEntries(valKeys.map((k, i) => [`v${i}`, values[k]])), none: 'none of these / something else' } };
    }
    const res = await decide(this.cfg, state, questions, model ? { model } : {});
    this.decisions++;
    this.ms.decide += res.ms;
    const a = res.answers.action as ChoiceAnswer;
    const pDone = (res.answers.complete as NoulAnswer).noul;
    let ranked = opts.map((x) => [x, a.probabilities[x.key] ?? 0] as [Opt, number]).sort((x, y) => y[1] - x[1]);
    // "done" without the completion check agreeing: drop it and renormalize.
    if (ranked[0]?.[0].kind === 'done' && pDone < 0.5) {
      const rest = ranked.filter(([x]) => x.kind !== 'done');
      const z = rest.reduce((s, [, p]) => s + p, 0) || 1;
      ranked = rest.map(([x, p]) => [x, p / z] as [Opt, number]);
    }
    const [p1, p2] = [ranked[0]?.[1] ?? 0, ranked[1]?.[1] ?? 0];
    const confident = p1 >= this.cfg.minConfidence || (p1 >= 0.3 && p1 >= 1.25 * p2) || (p1 >= 0.2 && p1 >= 2 * p2);
    const candidates = ranked.slice(0, 6).map(([x, p]) => ({ id: x.el?.id ?? 0, action: x.label, p: +p.toFixed(3) }));
    this.log({ ev: 'decide', state, questions, ms: res.ms, tokens: res.tokens, nOpts: opts.length, pDone, top: candidates.map((c) => [c.action, c.p]), model: res.model });
    return { chosen: ranked[0]?.[0], conf: p1, confident, pDone, candidates, res };
  }

  private buildOptions(s: Snapshot, goalToks: string[], hist: Hist[], dead: Set<string>): Opt[] {
    const globals: Opt[] = [];
    const lastKind = hist[hist.length - 1]?.kind;
    if (s.focusedIsText && lastKind === 'type') globals.push({ key: 'enter', kind: 'enter', label: 'press Enter to submit the text just typed' });
    if (s.scrollY < s.scrollMax - 20 && !dead.has('scroll_down')) globals.push({ key: 'sd', kind: 'scroll_down', label: 'scroll down to see more of the page' });
    if (s.scrollY > 20 && !dead.has('scroll_up')) globals.push({ key: 'su', kind: 'scroll_up', label: 'scroll up' });
    if (hist.some((h) => h.navigated)) globals.push({ key: 'back', kind: 'back', label: 'go back to the previous page' });
    if (!dead.has('wait') && s.els.length < 3) globals.push({ key: 'wait', kind: 'wait', label: 'wait for the page to finish loading' });
    globals.push({ key: 'done', kind: 'done', label: 'goal is complete (stop)' });
    globals.push({ key: 'stuck', kind: 'stuck', label: 'cannot make progress (login required, captcha, error or missing information)' });

    // Links to the page we are already on are never useful moves.
    const here = (() => {
      try {
        const u = new URL(s.url);
        return new Set([u.pathname + u.search + u.hash, u.pathname + u.search, u.host + u.pathname]);
      } catch {
        return new Set<string>();
      }
    })();
    const lastH = hist[hist.length - 1];
    const toggled = lastH && lastH.kind === 'click' && lastH.sig && /^(checkbox|radio|switch)\|/.test(lastH.sig) ? lastH.sig : '';
    const wantsUncheck = /\b(un-?check|untick|de-?select|unselect|unmark|disable|turn off|switch off|opt[- ]out|clear|remove|toggle|uncomplete|not completed)\b/i.test(goalToks.join(' ') + ' ' + this.goalText);
    let els = s.els.filter((e) => !e.anchor && !(e.checked === true && !wantsUncheck && (e.role === 'checkbox' || e.role === 'radio' || e.role === 'switch')) && signature(e) !== toggled && !(e.role === 'link' && e.href && here.has(e.href)) && !dead.has(signature(e)) && e.act !== 'upload' && (Math.abs(e.pos) <= 1 || e.pager || relevance(goalToks, e) > 0));
    const budget = Math.max(10, this.cfg.maxOptions - globals.length);
    if (els.length > budget) {
      // Relevance to the goal dominates; proximity to the viewport breaks ties. Far-away
      // elements only make it in when they match the goal (clicking scrolls them into view).
      const scored = els.map((e, k) => {
        const rel = relevance(goalToks, e);
        const near = e.pos === 0 ? 1.5 : e.pos === 1 ? 0.6 : e.pos === -1 ? 0.3 : 0;
        return { e, k, s: rel * 3 + near + (e.pager ? 1 : 0) + (e.act !== 'click' && Math.abs(e.pos) <= 1 ? 0.8 : 0) + (e.inDialog ? 2 : 0) + (e.focused ? 1 : 0) - (rel === 0 && !e.pager && Math.abs(e.pos) > 1 ? 5 : 0) };
      });
      scored.sort((a, b) => b.s - a.s || Math.abs(a.e.pos) - Math.abs(b.e.pos) || a.k - b.k);
      const keep = new Set(scored.slice(0, budget).map((x) => x.e));
      els = els.filter((e) => keep.has(e));
    }
    const elOpts: Opt[] = els.map((e) => {
      const where = e.pos > 0 ? ' (further down)' : e.pos < 0 ? ' (above)' : '';
      const d = describeEl(e, { options: e.act === 'select' });
      if (e.act === 'type') return { key: `e${e.id}`, kind: 'type', label: `type into ${d}${where}`, el: e };
      if (e.act === 'select') return { key: `e${e.id}`, kind: 'select', label: `choose an option in ${d}${where}`, el: e };
      return { key: `e${e.id}`, kind: 'click', label: `click ${d}${where}`, el: e };
    });
    return [...elOpts, ...globals];
  }

  private buildState(goal: string, task: string | undefined, values: Record<string, string>, s: Snapshot, hist: Hist[], opts: Opt[] = []): string {
    const lines: string[] = [];
    if (task && task !== goal) lines.push(`Overall task: ${task}`);
    if (this.doneGoals.length) lines.push(`Already completed: ${this.doneGoals.join('; ')}`);
    lines.push(`Goal: ${goal}`);
    const vals = Object.entries(values).filter(([k]) => !k.startsWith('quoted_'));
    if (vals.length) lines.push(`Known values: ${vals.map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(', ')}`);
    // Deterministic bookkeeping the classifier cannot do itself: which values were typed already.
    const allVals = Object.values(values);
    if (allVals.length > 1) {
      const typed = new Set([...this.prior, ...hist].filter((h) => h.kind === 'type' && h.value !== undefined).map((h) => h.value));
      const used = allVals.filter((v) => typed.has(v));
      const unused = allVals.filter((v) => !typed.has(v));
      if (used.length) lines.push(`Values already typed: ${used.map((v) => JSON.stringify(v)).join(', ')}${unused.length ? ` · not typed yet: ${unused.map((v) => JSON.stringify(v)).join(', ')}` : ' · all values typed'}`);
    }
    lines.push(`Current page: "${s.title}" — ${s.url}`);
    if (s.dialog) lines.push('A modal dialog/popup is open.');
    if (s.headings.length) lines.push(`Headings: ${s.headings.join(' | ')}`);
    if (s.alerts.length) lines.push(`Messages on the page: ${s.alerts.map((a) => JSON.stringify(a)).join(' | ')}`);
    if (s.excerpt) lines.push(`Visible text: ${s.excerpt}`);
    const elOpts = opts.filter((x) => x.el);
    if (elOpts.length) {
      lines.push('Interactive elements on the page:');
      for (const x of elOpts) {
        const e = x.el!;
        lines.push(`[${e.id}] ${describeEl({ ...e, ctx: e.ctx?.slice(0, 40), href: e.href?.slice(0, 48) }, { options: e.act === 'select' })}${e.pos > 0 ? ' (further down)' : e.pos < 0 ? ' (above)' : ''}`);
      }
    }
    const all = [...this.prior, ...hist];
    if (all.length) {
      lines.push('Previous actions (oldest first):');
      all.slice(-12).forEach((h, i) => lines.push(`${i + 1}. ${h.text}`));
    } else lines.push('Previous actions: none yet.');
    return lines.join('\n');
  }

  private async pickText(goal: string, task: string | undefined, values: Record<string, string>, el: El, snap: Snapshot, hist: Hist[], ans?: ChoiceAnswer): Promise<{ text: string | null; dataKey?: string; ms?: number }> {
    const keys = Object.keys(values);
    // The step-level value question is asked before the field is known, so it can put a
    // value in the wrong field (seen: a comment typed into "Customer name"). When a writer
    // model is configured it sees the actual field and copies known values verbatim.
    if (!this.cfg.writerModel && ans && ans.choice !== 'none' && (ans.probabilities[ans.choice] ?? 0) >= 0.5) {
      const k = keys[+ans.choice.slice(1)];
      if (k !== undefined) return { text: values[k], dataKey: k.startsWith('quoted_') ? undefined : k };
    }
    if (!this.cfg.writerModel) return { text: keys.length === 1 ? values[keys[0]] : null };
    const system = 'You fill exactly one field of a web page for a browser automation agent. Reply ONLY with JSON {"text": "<exact text the field should contain>"}. The field\'s current value may be wrong or a default; output the value the goal requires (e.g. a quantity of 2 → "2"). Copy values from the goal or known values verbatim. Keep it minimal: a search field gets a short query, a city field gets a city name. Never explain.';
    const user = [
      task && task !== goal ? `Overall task: ${task}` : '',
      `Goal: ${goal}`,
      keys.length ? `Known values: ${keys.map((k) => `${k}=${JSON.stringify(values[k])}`).join(', ')}` : '',
      `Page: "${snap.title}" — ${snap.url}`,
      `Field to fill: ${describeEl(el)}`,
      hist.length ? `Previous actions:\n${hist.slice(-6).map((h) => '- ' + h.text).join('\n')}` : '',
    ]
      .filter(Boolean)
      .join('\n');
    try {
      const r = await write(this.cfg, system, user, { json: true, maxTokens: 80 });
      this.ms.write += r.ms;
      const j = parseJsonLoose(r.text);
      const t = j && (typeof j.text === 'string' || typeof j.text === 'number') ? String(j.text) : null;
      const k = t === null ? undefined : keys.find((x) => values[x] === t && !x.startsWith('quoted_'));
      return { text: t, dataKey: k, ms: r.ms };
    } catch (e) {
      if (e instanceof ModelError) return { text: keys.length === 1 ? values[keys[0]] : null };
      throw e;
    }
  }

  private async pickOption(state: string, el: El): Promise<string | null> {
    const options = (el.options || []).filter(Boolean);
    if (!options.length) return null;
    // A focused state: the full page state dilutes narrow sub-questions (measured: the right
    // option went from p=0.23 with the page state to p=0.97 with this one).
    const vals = Object.entries(this.values).filter(([k]) => !k.startsWith('quoted_'));
    const focused = [`Goal: ${this.goalText}`, vals.length ? `Known values: ${vals.map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(', ')}` : '', `Field: ${el.role} "${el.name}" (current: ${el.value || 'none'})`].filter(Boolean).join('\n');
    const r = await decide(this.cfg, focused, {
      opt: { type: 'choice', instructions: `The goal says: "${this.goalText}". Which option of the "${el.name}" ${el.role === 'select' ? 'dropdown' : 'field'} matches what the goal asks for?`, criteria: Object.fromEntries(options.slice(0, 200).map((t, i) => [`s${i}`, t])) },
    });
    void state;
    this.decisions++;
    this.ms.decide += r.ms;
    const a = r.answers.opt as ChoiceAnswer;
    this.log({ ev: 'option', el: el.name, chosen: options[+a.choice.slice(1)], p: a.probabilities[a.choice], via: 'decider', focused, options });
    if ((a.probabilities[a.choice] ?? 0) < 0.3) return null;
    return options[+a.choice.slice(1)];
  }

  private async replayStep(cs: CachedStep, values: Record<string, string>, snap: Snapshot, hist: Hist[], steps: StepLog[]): Promise<boolean> {
    const ta = Date.now();
    let el: El | undefined;
    if (cs.sig) {
      const m = snap.els.filter((e) => signature(e) === cs.sig);
      el = m.length === 1 ? m[0] : m[0] ?? (snap.els.filter((e) => e.role === cs.role && e.name === cs.name).length === 1 ? snap.els.find((e) => e.role === cs.role && e.name === cs.name) : undefined);
      if (!el) return false;
    }
    const before = stateSig(snap);
    try {
      let text: string | undefined;
      if (cs.kind === 'click') await clickEl(this.tab, el!);
      else if (cs.kind === 'type') {
        text = cs.dataKey && values[cs.dataKey] !== undefined ? values[cs.dataKey] : cs.value;
        if (text === undefined) return false;
        await typeEl(this.tab, el!, text);
      } else if (cs.kind === 'select') await selectEl(this.tab, el!, cs.value || '');
      else if (cs.kind === 'enter') await this.tab.page.keyboard.press('Enter');
      else if (cs.kind === 'scroll_down' || cs.kind === 'scroll_up') await scrollPage(this.tab, cs.kind === 'scroll_down' ? 'down' : 'up');
      else if (cs.kind === 'back') await this.tab.page.goBack({ waitUntil: 'domcontentloaded' });
      else return false;
      await settle(this.tab, { maxMs: 3000 });
      this.ms.browser += Date.now() - ta;
      const label = el ? `${cs.kind} ${describeEl(el, { href: false })}` : cs.kind;
      hist.push({ text: `${label}${text ? ` ← ${JSON.stringify(text)}` : ''} (replayed)`, kind: cs.kind, sig: cs.sig, value: text, dataKey: cs.dataKey, effect: true });
      steps.push({ n: steps.length + 1, action: label + (text ? ` ← ${JSON.stringify(text)}` : ''), conf: 1, source: 'cache', actMs: Date.now() - ta });
      return true;
    } catch {
      return false;
    } finally {
      void before;
    }
  }

  private saveTrajectory(key: string, goal: string, origin: string, hist: Hist[]) {
    // Only clean runs: no dead ends, no undone toggles, no going back, nothing replayed.
    if (hist.some((h) => !h.effect || h.kind === 'back' || h.text.endsWith('(replayed)'))) return;
    const sigs = hist.filter((h) => h.kind === 'click' && h.sig).map((h) => h.sig);
    if (new Set(sigs).size !== sigs.length && hist.some((h) => h.sig && /^(checkbox|radio|switch)\|/.test(h.sig))) return;
    const steps: CachedStep[] = hist
      .filter((h) => h.effect && h.kind !== 'wait')
      .map((h) => {
        const [role, name] = h.sig ? h.sig.split('|') : [];
        return { kind: h.kind, sig: h.sig, role, name, value: h.value, dataKey: h.dataKey };
      });
    if (!steps.length) return;
    try {
      const all = loadCache();
      const prev = all[key];
      const same = prev && JSON.stringify(prev.steps.map((x) => [x.kind, x.sig, x.dataKey ?? x.value])) === JSON.stringify(steps.map((x) => [x.kind, x.sig, x.dataKey ?? x.value]));
      all[key] = { goal, origin, steps, hits: (prev?.hits || 0) + 1, confirmations: same ? (prev.confirmations ?? 1) + 1 : 1, saved: new Date().toISOString() };
      writeFileSync(CACHE_FILE, JSON.stringify(all, null, 1));
    } catch {}
  }
}

// ---------- Single-shot helpers used by find / ask / extract ----------

export async function findElement(cfg: Config, tab: Tab, description: string, n = 3): Promise<{ el: El; p: number }[]> {
  const snap = await snapshot(tab);
  if (!snap.els.length) return [];
  const toks = tokens(description);
  let els = snap.els;
  if (els.length > cfg.maxOptions) {
    const scored = els.map((e, k) => ({ e, k, s: relevance(toks, e) * 3 + (e.pos === 0 ? 1 : 0) }));
    scored.sort((a, b) => b.s - a.s || a.k - b.k);
    const keep = new Set(scored.slice(0, cfg.maxOptions).map((x) => x.e));
    els = els.filter((e) => keep.has(e));
  }
  const r = await decide(cfg, `Page: "${snap.title}" — ${snap.url}\nLooking for: ${description}`, {
    el: { type: 'choice', instructions: `Which element best matches this description: ${description}?`, criteria: Object.fromEntries(els.map((e) => [`e${e.id}`, describeEl(e)])) },
  });
  const a = r.answers.el as ChoiceAnswer;
  return Object.entries(a.probabilities)
    .sort((x, y) => y[1] - x[1])
    .slice(0, n)
    .map(([k, p]) => ({ el: snap.els.find((e) => `e${e.id}` === k)!, p }))
    .filter((x) => x.el);
}

export async function askPage(cfg: Config, tab: Tab, question: string, choices?: string[]): Promise<{ answer: string | boolean; p: number; probabilities?: Record<string, number>; ms: number }> {
  const snap = await snapshot(tab);
  const text = await pageText(tab, { maxChars: 6000 });
  const state = `Page: "${snap.title}" — ${snap.url}\n${snap.dialog ? 'A modal dialog is open.\n' : ''}Page text:\n${text}`;
  if (choices && choices.length) {
    const r = await decide(cfg, state, { q: { type: 'choice', instructions: question, criteria: Object.fromEntries(choices.map((c, i) => [`c${i}`, c])) } });
    const a = r.answers.q as ChoiceAnswer;
    const probs = Object.fromEntries(Object.entries(a.probabilities).map(([k, p]) => [choices[+k.slice(1)], +p.toFixed(3)]));
    return { answer: choices[+a.choice.slice(1)], p: a.probabilities[a.choice], probabilities: probs, ms: r.ms };
  }
  const r = await decide(cfg, state, { q: { type: 'noul', instructions: question } });
  const p = (r.answers.q as NoulAnswer).noul;
  return { answer: p >= 0.5, p, ms: r.ms };
}

export async function extract(cfg: Config, tab: Tab, instruction: string, schema?: string, maxChars = 14000): Promise<{ data: unknown; ms: number; raw?: string }> {
  const snap = tab.snap && tab.snap.url === tab.page.url() ? tab.snap : await snapshot(tab);
  const text = await pageText(tab, { maxChars });
  const system = `You extract information from a web page. Reply ONLY with JSON${schema ? ' matching this schema/shape: ' + schema : ' (an object; use arrays for lists)'}. Copy values verbatim from the page. Use null for anything not present. Never invent data.`;
  const user = `Page: "${snap.title}" — ${snap.url}\nWhat to extract: ${instruction}\n\nPage text:\n${text}`;
  const r = await write(cfg, system, user, { json: true, maxTokens: 1500, timeoutMs: 120000, ctx: 16384 });
  const data = parseJsonLoose(r.text);
  return data === null ? { data: null, ms: r.ms, raw: r.text } : { data, ms: r.ms };
}
