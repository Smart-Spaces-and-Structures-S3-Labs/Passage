/** The page's side of passage.worker.ts. */
import type { Spatial } from '../spatial/types.ts';
import { startWorker } from '../spatial/worker-url.ts';
import workerUrl from './passage.worker.ts?worker&url';
import type { CallName, Calls, Reply, Request } from './passage.worker.ts';

/** Thrown to whoever waits for work that was called off. */
export class Stopped extends Error {}

export class Client {
  private worker: Worker | null = null;
  private n = 0;
  private readonly waiting = new Map<
    number,
    { resolve: (v: never) => void; reject: (e: Error) => void }
  >();
  /** What a fresh worker has to be told before anything else. */
  private source: Spatial | null = null;
  private correction: Calls['correct']['ask'] | null = null;

  get busy() {
    return this.waiting.size > 0;
  }

  private start(): Worker {
    const w = startWorker(workerUrl);
    w.addEventListener('message', ({ data }: MessageEvent<Reply>) => {
      const who = this.waiting.get(data.id);
      this.waiting.delete(data.id);
      if (!who) return;
      if ('error' in data) who.reject(new Error(data.error));
      else who.resolve(data.answer as never);
    });
    w.addEventListener('error', () => this.fail(new Error('The search could not run.')));
    return w;
  }

  private fail(e: Error) {
    this.worker?.terminate();
    this.worker = null;
    const all = [...this.waiting.values()];
    this.waiting.clear();
    for (const w of all) w.reject(e);
  }

  private send<K extends CallName>(call: K, ask: Calls[K]['ask']): Promise<Calls[K]['answer']> {
    const w = (this.worker ??= this.start());
    const id = ++this.n;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve: resolve as (v: never) => void, reject });
      w.postMessage({ id, call, ask } satisfies Request<K>);
    });
  }

  call<K extends CallName>(call: K, ask: Calls[K]['ask']): Promise<Calls[K]['answer']> {
    if (call === 'open') {
      // The building on the page stays the one to search until the next one is ready.
      const answer = this.send(call, ask);
      const mine = this.worker;
      return answer.then(
        (v) => {
          this.source = ask as Spatial;
          this.correction = null;
          return v;
        },
        (e) => {
          // Its worker may hold half of the new building.
          if (this.worker === mine) {
            mine?.terminate();
            this.worker = null;
          }
          throw e;
        },
      );
    }
    if (call === 'correct') this.correction = ask as Calls['correct']['ask'];
    else if (!this.worker && this.source) {
      // The last search was stopped, and its worker with it.
      const quiet = () => {};
      this.send('open', this.source).catch(quiet);
      if (this.correction) this.send('correct', this.correction).catch(quiet);
    }
    return this.send(call, ask);
  }

  /** Calls off everything that is still running. */
  stop() {
    if (this.busy) this.fail(new Stopped());
  }
}
