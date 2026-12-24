// Medians per (question, arm) and overall, from results/rows.jsonl.
import fs from 'node:fs';
import path from 'node:path';

const B = path.dirname(new URL(import.meta.url).pathname);
const rows = fs.readFileSync(path.join(B, (process.env.BENCH_OUT ?? 'results') + '/rows.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse);
const med = (xs) => { const s = [...xs].sort((a, b) => a - b); const n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : NaN; };
const arms = [...new Set(rows.map((r) => r.arm))].sort((a, b) => (a === 'none' ? -1 : b === 'none' ? 1 : a.localeCompare(b)));
const qs = [...new Set(rows.map((r) => r.q))];
const bad = rows.filter((r) => r.exit !== 0 || r.error || (r.arm !== 'none' && !/connected/.test(r.mcpServers)));
const fmt = (m) => `${(m.tokens / 1000).toFixed(0)}k tok, $${m.cost.toFixed(2)}, ${(m.ms / 1000).toFixed(0)}s, ${m.tools} tools (${m.mcpCalls} graph, ${m.reads} reads)`;
const stat = (rs) => ({ tokens: med(rs.map((r) => r.tokens)), cost: med(rs.map((r) => r.cost)), ms: med(rs.map((r) => r.ms)), tools: med(rs.map((r) => r.tools)), mcpCalls: med(rs.map((r) => r.mcpCalls)), reads: med(rs.map((r) => r.reads)), n: rs.length });
const pct = (a, b) => `${a < b ? '−' : '+'}${Math.abs(Math.round((1 - a / b) * 100))}%`;

const table = {};
for (const q of qs) {
  table[q] = {};
  for (const a of arms) table[q][a] = stat(rows.filter((r) => r.q === q && r.arm === a));
}
for (const q of qs) {
  console.log(`\n## ${q}`);
  for (const a of arms) console.log(`  ${a.padEnd(4)} n=${table[q][a].n}  ${fmt(table[q][a])}`);
  for (const a of arms.filter((x) => x !== 'none')) console.log(`  ${a} vs none: tokens ${pct(table[q][a].tokens, table[q].none.tokens)}, cost ${pct(table[q][a].cost, table[q].none.cost)}, time ${pct(table[q][a].ms, table[q].none.ms)}`);
}
console.log('\n## overall (mean of per-question medians)');
for (const a of arms) {
  const m = (k) => qs.reduce((s, q) => s + table[q][a][k], 0) / qs.length;
  const row = { tokens: m('tokens'), cost: m('cost'), ms: m('ms'), tools: m('tools'), mcpCalls: m('mcpCalls'), reads: m('reads') };
  table._overall = table._overall ?? {};
  table._overall[a] = row;
  console.log(`  ${a.padEnd(4)} ${fmt(row)}`);
}
for (const a of arms.filter((x) => x !== 'none')) {
  const o = table._overall;
  console.log(`  ${a} vs none: tokens ${pct(o[a].tokens, o.none.tokens)}, cost ${pct(o[a].cost, o.none.cost)}, time ${pct(o[a].ms, o.none.ms)}`);
}
console.log(`\ntotal spend: $${rows.reduce((s, r) => s + (r.cost ?? 0), 0).toFixed(2)} over ${rows.length} runs; problem runs: ${bad.length}`);
for (const r of bad) console.log('  problem:', JSON.stringify(r));

// Blind packets for the quality judge: one per question, answers shuffled under neutral labels.
const key = {};
for (const q of qs) {
  const items = rows.filter((r) => r.q === q).map((r) => ({ r, text: fs.readFileSync(path.join(B, process.env.BENCH_OUT ?? 'results', `${r.arm}-${r.q}-${r.run}.answer.md`), 'utf8') }));
  for (let i = items.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [items[i], items[j]] = [items[j], items[i]]; }
  key[q] = {};
  const body = items.map((it, i) => { const label = `A${i + 1}`; key[q][label] = `${it.r.arm}-${it.r.run}`; return `<answer id="${label}">\n${it.text}\n</answer>`; }).join('\n\n');
  fs.writeFileSync(path.join(B, process.env.BENCH_OUT ?? 'results', `judge-${q}.md`), body);
}
// Packets and key are rewritten together, so they always match.
fs.writeFileSync(path.join(B, (process.env.BENCH_OUT ?? 'results') + '/judge-key.json'), JSON.stringify(key, null, 2));
