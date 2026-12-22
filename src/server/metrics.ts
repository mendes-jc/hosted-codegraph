// SPDX-License-Identifier: MIT
/** Minimal Prometheus text-format metrics for cg-server (no client library). */

export class Metrics {
  private readonly requests = new Map<string, number>();
  private readonly publishes = new Map<string, number>();
  private querySum = 0;
  private queryCount = 0;

  request(route: string, status: number): void {
    const k = `route="${route}",status="${status}"`;
    this.requests.set(k, (this.requests.get(k) ?? 0) + 1);
  }

  publish(result: 'ok' | 'conflict' | 'invalid' | 'too_large' | 'error'): void {
    this.publishes.set(result, (this.publishes.get(result) ?? 0) + 1);
  }

  query(seconds: number): void {
    this.querySum += seconds;
    this.queryCount++;
  }

  render(poolOpen: number): string {
    const lines: string[] = [];
    lines.push('# TYPE cg_requests_total counter');
    for (const [k, v] of this.requests) lines.push(`cg_requests_total{${k}} ${v}`);
    lines.push('# TYPE cg_publishes_total counter');
    for (const [k, v] of this.publishes) lines.push(`cg_publishes_total{result="${k}"} ${v}`);
    lines.push('# TYPE cg_query_seconds summary');
    lines.push(`cg_query_seconds_sum ${this.querySum}`);
    lines.push(`cg_query_seconds_count ${this.queryCount}`);
    lines.push('# TYPE cg_pool_open gauge');
    lines.push(`cg_pool_open ${poolOpen}`);
    return lines.join('\n') + '\n';
  }
}
