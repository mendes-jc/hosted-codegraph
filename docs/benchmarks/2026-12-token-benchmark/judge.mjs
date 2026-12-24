import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const B = path.dirname(new URL(import.meta.url).pathname);
const Q = JSON.parse(fs.readFileSync(process.env.BENCH_QUESTIONS ?? path.join(B, 'questions.json'), 'utf8'));
const judge = (q) => new Promise((res) => {
  const packet = fs.readFileSync(path.join(B, process.env.BENCH_OUT ?? 'results', `judge-${q}.md`), 'utf8');
  const prompt = `You are grading answers to this question about the codebase in the current directory:\n\n"${Q[q]}"\n\nBelow are ${packet.match(/<answer id=/g).length} anonymous answers. Verify their claims against the actual code (use Read/Grep/Glob; check the class/method names and the flow they describe). Then grade each answer:\n- correctness 0-10 (10 = every checked claim is true; deduct for invented or wrong classes, methods, states, flows)\n- completeness 0-10 (covers the parts of the question that a senior engineer would expect)\n- the most serious error, if any (one line)\n\nReply with ONLY a JSON array, no prose: [{"id":"A1","correctness":n,"completeness":n,"worst_error":"..."}, ...]\n\n${packet}`;
  const p = spawn('claude', ['-p', prompt, '--model', 'opus', '--output-format', 'json', '--setting-sources', 'project', '--strict-mcp-config', '--allowedTools', 'Read,Grep,Glob', '--disallowedTools', 'Bash,Task,Agent,WebFetch,WebSearch', '--no-session-persistence', '--max-budget-usd', '6'], { cwd: path.join(B, 'repos/none'), stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; p.stdout.on('data', (d) => (out += d));
  p.on('close', () => { fs.writeFileSync(path.join(B, process.env.BENCH_OUT ?? 'results', `judge-${q}.out.json`), out); res(); });
});
await Promise.all(Object.keys(Q).map(judge));
const key = JSON.parse(fs.readFileSync(path.join(B, (process.env.BENCH_OUT ?? 'results') + '/judge-key.json'), 'utf8'));
let spend = 0; const agg = {};
for (const q of Object.keys(Q)) {
  const o = JSON.parse(fs.readFileSync(path.join(B, process.env.BENCH_OUT ?? 'results', `judge-${q}.out.json`), 'utf8'));
  spend += o.total_cost_usd ?? 0;
  const grades = JSON.parse(o.result.slice(o.result.indexOf('['), o.result.lastIndexOf(']') + 1));
  for (const g of grades) { const arm = key[q][g.id].split('-')[0]; (agg[`${q}/${arm}`] ??= []).push(g); (agg[`all/${arm}`] ??= []).push(g); }
}
const avg = (xs, k) => (xs.reduce((s, x) => s + x[k], 0) / xs.length).toFixed(1);
for (const [k, gs] of Object.entries(agg).sort()) console.log(k.padEnd(14), 'correct', avg(gs, 'correctness'), 'complete', avg(gs, 'completeness'), '|', gs.map((g) => g.worst_error).filter((e) => e && !/^none/i.test(e)).slice(0, 2).join(' / ').slice(0, 220));
console.log('judge spend $' + spend.toFixed(2));
