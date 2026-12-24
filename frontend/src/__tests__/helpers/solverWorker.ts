/**
 * The browser's solver worker, run in Node.
 *
 * The suites solve through `NgSpiceNodeAdapter`, a second adapter over the
 * same WASM build. The app runs `ngspice-interactive-worker.js`, and what that
 * file keeps between two messages, what it posts while it solves and what a
 * load leaves of the engine's options no test had ever seen. This runs that
 * very file, with the real build and its code models, in a context of its
 * own, behind the `Worker` interface `NgSpiceInteractive` talks to.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ASSETS = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../public/wasm/ngspice-interactive',
);

const asset = (url: string) => path.join(ASSETS, path.basename(url));

type Listener = (event: { data: unknown }) => void;

/** How many messages of each type the workers posted to the page. */
export type PostedCounts = Map<string, number>;

/**
 * Put a `Worker` in the global scope that runs the solver's file, and leaves
 * any other file to the one that was there. `posted` counts what the solver's
 * workers send back, `workers` how many there have been; `restore` takes it
 * out again.
 */
export function installSolverWorker(): {
  posted: PostedCounts;
  workers: number;
  restore: () => void;
} {
  const posted: PostedCounts = new Map();

  class SolverWorkerInNode {
    private readonly page = new Set<Listener>();
    private readonly own = new Set<Listener>();
    private terminated = false;

    constructor(url: string | URL) {
      installed.workers += 1;
      const file = fileURLToPath(String(url));
      const scope: Record<string, unknown> = {
        console,
        performance,
        URL,
        TextDecoder,
        TextEncoder,
        Response,
        setTimeout,
        clearTimeout,
        location: { href: 'https://velxio.test/worker.js', origin: 'https://velxio.test' },
        fetch: async (url: string) => {
          const type = url.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream';
          return new Response(readFileSync(asset(url)), { headers: { 'content-type': type } });
        },
        addEventListener: (type: string, listener: Listener) => {
          if (type === 'message') this.own.add(listener);
        },
        postMessage: (message: { type: string }, transfer: Transferable[] = []) => {
          posted.set(message.type, (posted.get(message.type) ?? 0) + 1);
          const data = structuredClone(message, { transfer });
          setImmediate(() => {
            if (!this.terminated) for (const listener of this.page) listener({ data });
          });
        },
      };
      scope.self = scope;
      const context = vm.createContext(scope);
      const run = (source: string) =>
        vm.runInContext(readFileSync(source, 'utf8'), context, { filename: source });
      scope.importScripts = (script: string) => run(asset(script));
      run(file);
    }

    addEventListener(type: string, listener: Listener): void {
      if (type === 'message') this.page.add(listener);
    }

    postMessage(message: unknown): void {
      const data = structuredClone(message);
      setImmediate(() => {
        if (!this.terminated) for (const listener of this.own) listener({ data });
      });
    }

    terminate(): void {
      this.terminated = true;
    }
  }

  type AnyWorker = new (url: string | URL, options?: WorkerOptions) => object;
  const scope = globalThis as { Worker?: AnyWorker };
  const before = scope.Worker;
  scope.Worker = function (url: string | URL, options?: WorkerOptions) {
    const solver = String(url).includes('ngspice-interactive-worker') || !before;
    return solver ? new SolverWorkerInNode(url) : new before(url, options);
  } as unknown as AnyWorker;
  const installed = {
    posted,
    workers: 0,
    restore: () => {
      if (before === undefined) delete scope.Worker;
      else scope.Worker = before;
    },
  };
  return installed;
}
