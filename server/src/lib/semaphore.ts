// At most `limit` tasks at once; the rest wait their turn (first come, first served).
export class Semaphore {
  private active = 0;
  private waiting: (() => void)[] = [];
  constructor(private readonly limit: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) await new Promise<void>((r) => this.waiting.push(r));
    else this.active++;
    try { return await fn(); }
    finally { const next = this.waiting.shift(); if (next) next(); else this.active--; }
  }
  get stats() { return { running: this.active, waiting: this.waiting.length, limit: this.limit }; }
}
