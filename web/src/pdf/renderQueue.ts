/**
 * Page renders run one at a time, the most wanted first (Update018). After a zoom every page in the window needs a
 * sharp canvas again; drawing the page in view first, and never holding more than one extra canvas, keeps that quick
 * and keeps the memory use of large iPad canvases down.
 */
export class RenderQueue {
  private running = false;
  private waiting: { priority: number; job: () => Promise<void> }[] = [];

  /** Runs `job` when its turn comes; lower `priority` first. Returns a function that drops it if it has not started. */
  add(priority: number, job: () => Promise<void>): () => void {
    const entry = { priority, job };
    this.waiting.push(entry);
    this.next();
    return () => {
      this.waiting = this.waiting.filter((w) => w !== entry);
    };
  }

  private next(): void {
    if (this.running || this.waiting.length === 0) return;
    const entry = this.waiting.reduce((a, b) => (b.priority < a.priority ? b : a));
    this.waiting = this.waiting.filter((w) => w !== entry);
    this.running = true;
    void entry
      .job()
      .catch(() => undefined)
      .then(() => {
        this.running = false;
        this.next();
      });
  }
}

export const pageRenders = new RenderQueue();
