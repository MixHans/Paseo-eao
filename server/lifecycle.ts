import type { ChildProcess } from "node:child_process";

// React Native declares a narrower global AbortSignal in this shared TS project.
// The server runs on Node 24, whose native combinator uses weak dependencies.
export function anySignal(signals: AbortSignal[]) {
  return (AbortSignal as typeof AbortSignal & { any(signals: AbortSignal[]): AbortSignal }).any(signals);
}

export function assertActive(signal: AbortSignal) {
  if (signal.aborted) throw new Error("操作已取消。");
}

// One scope per registration. Per-operation aborts and unload use the same
// cancellation path, so even operations still starting cannot acquire resources.
export class Lifecycle {
  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  private readonly timers = new Set<NodeJS.Timeout>();
  private readonly tasks = new Set<Promise<unknown>>();
  private closing?: Promise<void>;

  get disposed() { return this.signal.aborted; }

  track<T>(task: Promise<T>): Promise<T> {
    this.tasks.add(task);
    const done = () => this.tasks.delete(task);
    task.then(done, done);
    return task;
  }

  later(ms: number, run: () => void) {
    assertActive(this.signal);
    const timer = setTimeout(() => { this.timers.delete(timer); run(); }, ms);
    this.timers.add(timer);
    timer.unref();
    return () => { clearTimeout(timer); this.timers.delete(timer); };
  }

  // Only signal a live child handle that we spawned. Never rediscover a PID.
  ownChild(child: ChildProcess, signal: AbortSignal = this.signal): Promise<void> {
    const cancellation = signal === this.signal ? signal : anySignal([this.signal, signal]);
    return this.track(new Promise<void>(resolve => {
      let exited = false;
      let fallback: NodeJS.Timeout | undefined;
      const live = () => !exited && child.exitCode == null && child.signalCode == null && !!child.pid;
      const stop = () => {
        if (!live()) return;
        try { child.kill("SIGTERM"); } catch { /* Try the bounded fallback below. */ }
        if (live()) {
          fallback = setTimeout(() => {
            if (!live()) return;
            try { child.kill("SIGKILL"); } catch { /* Never signal a PID separately. */ }
          }, 500);
          fallback.unref();
        }
      };
      const gone = () => {
        if (exited) return;
        exited = true;
        clearTimeout(fallback);
        cancellation.removeEventListener("abort", stop);
        resolve();
      };
      child.once("exit", gone);
      child.once("close", gone);
      child.on("error", () => { if (!child.pid) gone(); });
      cancellation.addEventListener("abort", stop, { once: true });
      if (cancellation.aborted) stop();
    }));
  }

  dispose() {
    if (this.closing) return this.closing;
    this.controller.abort();
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.closing = new Promise<void>(resolve => {
      const deadline = setTimeout(resolve, 1500);
      void Promise.allSettled([...this.tasks]).then(() => {
        clearTimeout(deadline);
        resolve();
      });
    });
    return this.closing;
  }
}
