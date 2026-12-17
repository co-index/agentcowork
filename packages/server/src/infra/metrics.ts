/** Seconds; fine-grained below a second, up to the longest msg_wait (design 12.6). */
export const DURATION_BUCKETS = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 240, 300];

type Labels = Record<string, string>;

const labelKey = (labels: Labels): string =>
  Object.entries(labels)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}="${escapeLabel(v)}"`)
    .join(',');

function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

function formatNumber(n: number): string {
  if (Number.isNaN(n)) return 'NaN';
  if (n === Infinity) return '+Inf';
  if (n === -Infinity) return '-Inf';
  return String(n);
}

const series = (name: string, key: string, value: number): string =>
  `${name}${key ? `{${key}}` : ''} ${formatNumber(value)}`;

export class Counter {
  private readonly values = new Map<string, number>();

  constructor(
    readonly name: string,
    readonly help: string,
  ) {}

  inc(labels: Labels = {}, by = 1): void {
    const key = labelKey(labels);
    this.values.set(key, (this.values.get(key) ?? 0) + by);
  }

  get(labels: Labels = {}): number {
    return this.values.get(labelKey(labels)) ?? 0;
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`];
    for (const [key, v] of [...this.values].sort(([a], [b]) => a.localeCompare(b))) {
      lines.push(series(this.name, key, v));
    }
    return lines;
  }
}

export class Histogram {
  private readonly data = new Map<string, { counts: number[]; sum: number; count: number }>();

  constructor(
    readonly name: string,
    readonly help: string,
    readonly buckets: number[] = DURATION_BUCKETS,
  ) {}

  observe(value: number, labels: Labels = {}): void {
    const key = labelKey(labels);
    let d = this.data.get(key);
    if (!d) {
      d = { counts: this.buckets.map(() => 0), sum: 0, count: 0 };
      this.data.set(key, d);
    }
    const counts = d.counts;
    this.buckets.forEach((le, i) => {
      if (value <= le) counts[i] = (counts[i] ?? 0) + 1;
    });
    d.sum += value;
    d.count++;
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`];
    for (const [key, d] of [...this.data].sort(([a], [b]) => a.localeCompare(b))) {
      const prefix = key ? `${key},` : '';
      this.buckets.forEach((le, i) =>
        lines.push(series(`${this.name}_bucket`, `${prefix}le="${le}"`, d.counts[i] ?? 0)),
      );
      lines.push(series(`${this.name}_bucket`, `${prefix}le="+Inf"`, d.count));
      lines.push(series(`${this.name}_sum`, key, d.sum));
      lines.push(series(`${this.name}_count`, key, d.count));
    }
    return lines;
  }
}

/** One gauge sample produced at scrape time. */
export interface GaugeSample {
  name: string;
  help: string;
  value: number;
  labels?: Labels;
}

type Collector = () => GaugeSample[] | Promise<GaugeSample[]>;

/**
 * Small in-process metrics registry with hand-written Prometheus text exposition (no
 * dependency). Counters and histograms are recorded where things happen; gauges are read from
 * the live objects at scrape time through collectors (design 12.6).
 */
export class Metrics {
  private readonly counters: Counter[] = [];
  private readonly histograms: Histogram[] = [];
  private readonly collectors: Collector[] = [];

  counter(name: string, help: string): Counter {
    const c = new Counter(name, help);
    this.counters.push(c);
    return c;
  }

  histogram(name: string, help: string, buckets?: number[]): Histogram {
    const h = new Histogram(name, help, buckets);
    this.histograms.push(h);
    return h;
  }

  /** Registers a function that reads current gauge values when /metrics is scraped. */
  addCollector(fn: Collector): void {
    this.collectors.push(fn);
  }

  async render(): Promise<string> {
    const lines: string[] = [];
    for (const c of this.counters) lines.push(...c.render());
    for (const h of this.histograms) lines.push(...h.render());
    const gauges = new Map<string, { help: string; samples: GaugeSample[] }>();
    for (const collect of this.collectors) {
      let samples: GaugeSample[];
      try {
        samples = await collect();
      } catch {
        continue; // One failing collector must not take the whole scrape down.
      }
      for (const s of samples) {
        const g = gauges.get(s.name) ?? { help: s.help, samples: [] };
        g.samples.push(s);
        gauges.set(s.name, g);
      }
    }
    for (const [name, g] of gauges) {
      lines.push(`# HELP ${name} ${g.help}`, `# TYPE ${name} gauge`);
      for (const s of g.samples) lines.push(series(name, labelKey(s.labels ?? {}), s.value));
    }
    return lines.join('\n') + '\n';
  }
}
