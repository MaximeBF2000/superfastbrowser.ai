// Model clients: decision models (Ollama /v1/systemone) and a small generative "writer".
import type { Config } from './config.ts';

export type Question =
  | { type: 'choice'; instructions: string; criteria: Record<string, string> }
  | { type: 'noul'; instructions: string }
  | { type: 'score'; instructions: string; criteria: string[] };

export interface ChoiceAnswer {
  type: 'choice';
  choice: string;
  probabilities: Record<string, number>;
  confidence: number;
}
export interface NoulAnswer {
  type: 'noul';
  noul: number;
}
export interface ScoreAnswer {
  type: 'score';
  score: number;
  probabilities: Record<string, number>;
  confidence: number;
}
export type Answer = ChoiceAnswer | NoulAnswer | ScoreAnswer;

export interface DecideResult {
  answers: Record<string, Answer>;
  ms: number;
  tokens: number;
  model: string;
}

export class ModelError extends Error {}

async function postJson(url: string, body: unknown, timeoutMs: number, headers: Record<string, string> = {}): Promise<any> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: ctl.signal,
    });
    const text = await res.text();
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      throw new ModelError(`${url} returned non-JSON (${res.status}): ${text.slice(0, 200)}`);
    }
    if (!res.ok || json.error) throw new ModelError(`${url}: ${typeof json.error === 'string' ? json.error : JSON.stringify(json.error || json).slice(0, 300)}`);
    return json;
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw new ModelError(`${url} timed out after ${timeoutMs}ms`);
    if (e instanceof ModelError) throw e;
    throw new ModelError(`Cannot reach ${url}: ${(e as Error).message}. Is Ollama running? (ollama serve)`);
  }
}

/** One decision request: many questions over one shared state, answered in a single forward pass. */
export async function decide(cfg: Config, state: string, questions: Record<string, Question>, o: { model?: string; images?: string[]; timeoutMs?: number } = {}): Promise<DecideResult> {
  const model = o.model || cfg.deciderModel;
  const t0 = performance.now();
  const body: Record<string, unknown> = { model, state, questions, keep_alive: '60m' };
  if (o.images?.length) body.images = o.images;
  const json = await postJson(`${cfg.ollamaUrl.replace(/\/$/, '')}/v1/systemone`, body, o.timeoutMs ?? 30000);
  return { answers: json.answers, ms: Math.round(performance.now() - t0), tokens: json.usage?.input_tokens ?? 0, model };
}

/** Small generative model for free text (field values, extraction). Returns raw text. */
export async function write(cfg: Config, system: string, user: string, o: { json?: boolean; maxTokens?: number; timeoutMs?: number; ctx?: number } = {}): Promise<{ text: string; ms: number }> {
  const t0 = performance.now();
  if (!cfg.writerModel) throw new ModelError('No writer model configured (sfb config set writerModel <model>).');
  let text: string;
  if (cfg.writerProvider === 'openai') {
    const base = (cfg.writerUrl || 'https://api.openai.com/v1').replace(/\/$/, '');
    const json = await postJson(
      `${base}/chat/completions`,
      {
        model: cfg.writerModel,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        temperature: 0,
        max_tokens: o.maxTokens ?? 200,
        ...(o.json ? { response_format: { type: 'json_object' } } : {}),
      },
      o.timeoutMs ?? 60000,
      cfg.writerApiKey ? { authorization: `Bearer ${cfg.writerApiKey}` } : {},
    );
    text = json.choices?.[0]?.message?.content ?? '';
  } else {
    const base = (cfg.writerUrl || cfg.ollamaUrl).replace(/\/$/, '');
    const json = await postJson(
      `${base}/api/chat`,
      {
        model: cfg.writerModel,
        stream: false,
        think: false,
        keep_alive: '60m',
        options: { temperature: 0, num_predict: o.maxTokens ?? 200, num_ctx: o.ctx ?? 8192 },
        ...(o.json ? { format: 'json' } : {}),
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      },
      o.timeoutMs ?? 60000,
    );
    text = json.message?.content ?? '';
  }
  // Strip any leaked reasoning.
  text = text.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  return { text, ms: Math.round(performance.now() - t0) };
}

export function parseJsonLoose(text: string): any {
  try {
    return JSON.parse(text);
  } catch {}
  const m = text.match(/\{[\s\S]*\}/);
  if (m) {
    try {
      return JSON.parse(m[0]);
    } catch {}
  }
  return null;
}

/** Load models into memory so the first real request is fast. */
export async function warmup(cfg: Config): Promise<{ decider?: number; writer?: number; errors: string[] }> {
  const errors: string[] = [];
  const out: { decider?: number; writer?: number; errors: string[] } = { errors };
  await Promise.all([
    decide(cfg, 'warmup', { q: { type: 'noul', instructions: 'Is this a warmup?' } })
      .then((r) => (out.decider = r.ms))
      .catch((e) => errors.push(`decider: ${e.message}`)),
    cfg.writerModel
      ? write(cfg, 'Reply with JSON.', 'Return {"ok":true}', { json: true, maxTokens: 8 })
          .then((r) => (out.writer = r.ms))
          .catch((e) => errors.push(`writer: ${e.message}`))
      : Promise.resolve(),
  ]);
  return out;
}

export async function listOllamaModels(cfg: Config): Promise<string[]> {
  try {
    const res = await fetch(`${cfg.ollamaUrl.replace(/\/$/, '')}/api/tags`);
    const j: any = await res.json();
    return (j.models || []).map((m: any) => m.name as string);
  } catch {
    return [];
  }
}
