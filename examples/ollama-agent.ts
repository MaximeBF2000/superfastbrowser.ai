// Minimal custom harness: a local Ollama "parent" model with a single `sfb` tool.
// The skill file is the system prompt; the model calls sfb like it would a shell command.
//
//   node examples/ollama-agent.ts "What is the top story on Hacker News right now and how many points does it have?"
//   PARENT_MODEL=qwen4:35b-a3b-nvfp4 node examples/ollama-agent.ts "<task>"
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OLLAMA = (process.env.OLLAMA_HOST || 'http://127.0.0.1:11434').replace(/\/$/, '');
const MODEL = process.env.PARENT_MODEL || 'qwen4:35b-a3b-nvfp4';
const SFB = process.env.SFB_BIN ? [process.env.SFB_BIN] : [process.execPath, join(ROOT, 'src', 'cli.ts')];
const MAX_TURNS = 20;

/** Split a command line like a shell would (quotes, escapes) — no shell is ever invoked. */
export function shellSplit(cmd: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q: string | null = null;
  let any = false;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (q) {
      if (c === q) q = null;
      else if (c === '\\' && q === '"' && i + 1 < cmd.length) cur += cmd[++i];
      else cur += c;
    } else if (c === '"' || c === "'") {
      q = c;
      any = true;
    } else if (/\s/.test(c)) {
      if (cur || any) out.push(cur);
      cur = '';
      any = false;
    } else if (c === '\\' && i + 1 < cmd.length) cur += cmd[++i];
    else cur += c;
  }
  if (cur || any) out.push(cur);
  return out;
}

function runSfb(command: string): Promise<string> {
  let args = shellSplit(command.trim());
  if (args[0] === 'sfb' || args[0] === 'superfastbrowser') args = args.slice(1);
  return new Promise((resolve) => {
    execFile(SFB[0], [...SFB.slice(1), ...args], { encoding: 'utf8', maxBuffer: 1 << 24, timeout: 180000 }, (err, stdout, stderr) => {
      const out = (stdout || '') + (stderr ? `\n${stderr}` : '');
      resolve((out.trim() || (err ? String(err.message) : '(no output)')).slice(0, 12000));
    });
  });
}

const tools = [
  {
    type: 'function',
    function: {
      name: 'sfb',
      description: 'Run a superfastbrowser command, e.g. `do "Search for \'x\' and open the first result" --url example.com`, `read`, `click 12`.',
      parameters: { type: 'object', properties: { command: { type: 'string', description: 'The sfb command line without the leading "sfb".' } }, required: ['command'] },
    },
  },
];

async function main() {
  const task = process.argv.slice(2).join(' ');
  if (!task) {
    console.error('Usage: node examples/ollama-agent.ts "<task>"');
    process.exit(1);
  }
  const skill = readFileSync(join(ROOT, 'skill', 'SKILL.md'), 'utf8').replace(/^---[\s\S]*?---\n/, '');
  const messages: any[] = [
    { role: 'system', content: `You are a helpful agent with a web browser. Use the sfb tool to act on the web, then answer the user concisely.\n\n${skill}` },
    { role: 'user', content: task },
  ];
  const t0 = Date.now();
  let llmMs = 0;
  let toolMs = 0;
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const tl = Date.now();
    const res = await fetch(`${OLLAMA}/api/chat`, { method: 'POST', body: JSON.stringify({ model: MODEL, messages, tools, stream: false, think: false, keep_alive: '30m', options: { temperature: 0.2, num_ctx: 32768 } }) });
    const j: any = await res.json();
    llmMs += Date.now() - tl;
    if (j.error) throw new Error(j.error);
    const msg = j.message;
    messages.push(msg);
    if (!msg.tool_calls?.length) {
      console.log(`\n=== Answer ===\n${msg.content}\n\n(${((Date.now() - t0) / 1000).toFixed(1)}s total · parent LLM ${(llmMs / 1000).toFixed(1)}s · browser tool ${(toolMs / 1000).toFixed(1)}s · ${turn} tool calls)`);
      return;
    }
    for (const call of msg.tool_calls) {
      const cmd = String(call.function?.arguments?.command ?? '');
      console.log(`\n$ sfb ${cmd}`);
      const tt = Date.now();
      const out = await runSfb(cmd);
      toolMs += Date.now() - tt;
      console.log(out.split('\n').slice(0, 12).join('\n') + (out.split('\n').length > 12 ? '\n…' : ''));
      messages.push({ role: 'tool', tool_name: 'sfb', content: out });
    }
  }
  console.log('Stopped: too many turns.');
}

if (import.meta.url === `file://${process.argv[1]}`) main();
