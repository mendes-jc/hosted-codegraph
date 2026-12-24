// Token benchmark: headless Claude Code answering the same questions on one repo
// with no graph, with spannercg (this fork, local mode) and with current codegraph.
// Expects clones at ./repos/{none,sg,cg} (indexed for sg/cg) and codegraph installed at ./tools/cg.
// Usage: node run.mjs [runs=3] [model=sonnet] [onlyArm] [onlyQ]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const B = path.dirname(new URL(import.meta.url).pathname);
const RUNS = Number(process.argv[2] ?? 3);
const MODEL = process.argv[3] ?? 'sonnet';
const ONLY_ARM = process.argv[4];
const ONLY_Q = process.argv[5];
const OUT = path.join(B, process.env.BENCH_OUT ?? 'results');
fs.mkdirSync(OUT, { recursive: true });

// Questions live outside the repo (they describe the benchmarked codebase): a JSON object
// { "<id>": "<question>", ... } at $BENCH_QUESTIONS (default ./questions.json).
const QUESTIONS = JSON.parse(fs.readFileSync(process.env.BENCH_QUESTIONS ?? path.join(B, 'questions.json'), 'utf8'));

const ENV = { ...process.env, CODEGRAPH_TELEMETRY: '0', DO_NOT_TRACK: '1' };
const ARMS = {
  none: { dir: 'none', mcp: { mcpServers: {} }, tools: [] },
  sg: {
    dir: 'sg',
    mcp: { mcpServers: { spannercg: { command: 'node', args: [process.env.SPANNERCG_BIN ?? path.join(B, '../../../dist/bin/codegraph.js'), 'serve', '--mcp'], env: { DO_NOT_TRACK: '1' } } } },
    tools: ['mcp__spannercg'],
  },
  cg: {
    dir: 'cg',
    mcp: { mcpServers: { codegraph: { command: path.join(B, 'tools/cg/node_modules/.bin/codegraph'), args: ['serve', '--mcp'], env: { CODEGRAPH_TELEMETRY: '0', DO_NOT_TRACK: '1' } } } },
    tools: ['mcp__codegraph'],
  },
};

function runOnce(arm, qid, i) {
  const a = ARMS[arm];
  const cfg = path.join(OUT, `mcp-${arm}.json`);
  fs.writeFileSync(cfg, JSON.stringify(a.mcp));
  const args = [
    '-p', QUESTIONS[qid],
    '--model', MODEL,
    '--output-format', 'stream-json', '--verbose',
    '--strict-mcp-config', '--mcp-config', cfg,
    '--setting-sources', 'project',
    // Same built-ins for every arm; no Bash (keeps the graph CLIs unreachable), no sub-agents.
    '--allowedTools', ['Read', 'Grep', 'Glob', ...a.tools].join(','),
    '--disallowedTools', 'Bash,Task,Agent,WebFetch,WebSearch',
    '--no-session-persistence',
    '--max-budget-usd', '12',
  ];
  const cwd = path.join(B, 'repos', a.dir);
  return new Promise((resolve) => {
    const t0 = Date.now();
    const p = spawn('claude', args, { cwd, env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '';
    let err = '';
    p.stdout.on('data', (d) => (buf += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => {
      const lines = buf.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      let tools = 0, mcpCalls = 0, reads = 0, tokens = 0;
      const seen = new Set();
      for (const m of lines) {
        if (m.type !== 'assistant' || !m.message) continue;
        for (const c of m.message.content ?? []) {
          if (c.type !== 'tool_use') continue;
          tools++;
          if (c.name.startsWith('mcp__')) mcpCalls++;
          if (c.name === 'Read') reads++;
        }
        // One API turn can arrive as several assistant messages sharing an id: count its usage once.
        const id = m.message.id;
        if (id && !seen.has(id) && m.message.usage) {
          seen.add(id);
          const u = m.message.usage;
          tokens += (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0);
        }
      }
      const res = lines.find((m) => m.type === 'result') ?? {};
      const init = lines.find((m) => m.type === 'system' && m.subtype === 'init') ?? {};
      const row = {
        arm, q: qid, run: i, exit: code, ms: Date.now() - t0,
        cost: res.total_cost_usd ?? null, turns: res.num_turns ?? null, tokens, tools, mcpCalls, reads,
        mcpServers: (init.mcp_servers ?? []).map((s) => `${s.name}:${s.status}`).join(' '),
        error: res.is_error ? (res.subtype ?? 'error') : null,
      };
      fs.writeFileSync(path.join(OUT, `${arm}-${qid}-${i}.answer.md`), res.result ?? `(no result)\n${err.slice(-2000)}`);
      fs.appendFileSync(path.join(OUT, 'rows.jsonl'), JSON.stringify(row) + '\n');
      console.log(JSON.stringify(row));
      resolve(row);
    });
  });
}

const arms = ONLY_ARM ? ONLY_ARM.split(',') : Object.keys(ARMS);
const qs = ONLY_Q ? [ONLY_Q] : Object.keys(QUESTIONS);
// Interleave: for each run and question, the three arms go in parallel, so time-of-day drift hits all equally.
for (let i = 1; i <= RUNS; i++) {
  for (const q of qs) {
    await Promise.all(arms.map((a) => runOnce(a, q, i)));
  }
}
