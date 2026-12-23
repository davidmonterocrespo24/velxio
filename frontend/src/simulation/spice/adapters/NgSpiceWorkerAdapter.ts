/**
 * NgSpiceWorkerAdapter — production SolverPort implementation.
 *
 * Wraps the vendored `NgSpiceInteractive` client (which itself wraps a
 * Web Worker that loads the ngspice-interactive WASM build).  The
 * adapter translates between the domain `SolverPort` types and the
 * client's message-passing semantics.
 *
 * Single responsibility: this file is the *only* place in the codebase
 * that knows about Web Workers, the ngspice command syntax, or vector
 * lookup details.  If we ever swap engines (XSpice fork, native build,
 * Falstad-style custom engine), the work is contained here.
 *
 * Concurrency: the underlying worker serialises commands itself, so
 * the adapter can fire many `readVec` calls in parallel during a
 * solve and they queue in the worker.  The adapter awaits all of them
 * before returning a `SolveResult`.
 */
import { EngineDeadError, NgSpiceInteractive } from '../wasm/NgSpiceInteractive';
import {
  initialConditionCommands,
  tranCommand,
  type SolverPort,
  type SolveAnalysis,
  type SolveResult,
  type SolveOptions,
  type SolveVector,
} from '../ports/SolverPort';

/**
 * Build the ngspice command string for a given analysis.  All formats
 * follow chapter 17 of the ngspice manual.
 */
function analysisToCommand(analysis: SolveAnalysis): string {
  switch (analysis.kind) {
    case 'op':
      return 'op';
    case 'tran':
      // ngspice tran syntax: `tran <tstep> <tstop> [<tstart> [<tmax>]] [uic]`
      return tranCommand(analysis);
    case 'ac':
      // ngspice ac syntax: `ac <sweep> <points> <fstart> <fstop>`
      return `ac ${analysis.sweep} ${analysis.points} ${analysis.fstart} ${analysis.fstop}`;
  }
}

export class NgSpiceWorkerAdapter implements SolverPort {
  private client: NgSpiceInteractive;
  private initPromise: Promise<void> | null = null;
  /** The deck the engine holds, and what its sources were altered to since:
   *  what another engine needs to take over from this one. */
  private deck: string | null = null;
  private readonly altered = new Map<string, number>();
  /** Set when the deck killed two engines in a row (see `ask`). */
  private fault: EngineDeadError | null = null;

  constructor(client?: NgSpiceInteractive) {
    this.client = client ?? new NgSpiceInteractive();
  }

  init(): Promise<void> {
    if (!this.initPromise) {
      const boot = this.boot();
      this.initPromise = boot;
      // An engine that did not come up (its download failed, or it died of
      // the deck it took over) is not asked again: the next caller gets a new one.
      boot.catch(() => {
        if (this.initPromise === boot) this.discard();
      });
    }
    return this.initPromise;
  }

  private async boot(): Promise<void> {
    // No options here: each load resets the engine, and they would be gone
    // with the first circuit. What a deck needs it carries (`.options`).
    await this.client.init();
    if (this.deck !== null) await this.load(this.deck);
    if (this.altered.size > 0) {
      await this.client.commands(
        [...this.altered].map(([source, volts]) => `alter ${source} dc ${volts}`),
      );
    }
  }

  /** Drop the engine; the next `init` boots another, which also gets what
   *  this one was still asked. */
  private discard(): void {
    this.client.dispose(new EngineDeadError('the solver was replaced'));
    this.client = new NgSpiceInteractive();
    this.initPromise = null;
  }

  /**
   * Ask the engine something. A trap inside the WASM build (no memory left,
   * an address outside it) is the end of that engine, not of the circuit:
   * another takes over with the same deck at the same levels and is asked
   * again. A deck that kills that one too is left alone until it changes.
   * Without this, a page whose engine had died showed the last voltages it
   * had solved until somebody reloaded it.
   */
  private async ask<T>(question: () => Promise<T>): Promise<T> {
    if (this.fault) throw this.fault;
    const engine = this.client;
    try {
      await this.init();
      return await question();
    } catch (err) {
      if (!(err instanceof EngineDeadError)) throw err;
      // Of two questions that were under way, the first to fail replaced it.
      if (this.client === engine) this.discard();
      console.warn('[circuit-sim] the solver died, another one takes over:', err.message);
    }
    const heir = this.client;
    try {
      await this.init();
      return await question();
    } catch (err) {
      if (err instanceof EngineDeadError) {
        if (this.client === heir) this.discard();
        this.fault = err;
      }
      throw err;
    }
  }

  async loadCircuit(netlist: string): Promise<void> {
    this.deck = null;
    this.altered.clear();
    this.fault = null;
    await this.ask(() => this.load(netlist));
    this.deck = netlist;
  }

  private async load(netlist: string): Promise<void> {
    // Drop the previous circuit deck so leftover state doesn't leak
    // into the new solve.  Mirrors the Node adapter's loadCircuit.
    try {
      await this.client.command('remcirc');
    } catch (err) {
      if (err instanceof EngineDeadError) throw err;
      // No previous circuit — ignore.
    }
    await this.client.loadNetlist(netlist);
  }

  /** Remember what sources are being altered to. */
  private note(changes: ReadonlyArray<{ source: string; volts: number }>): void {
    for (const { source, volts } of changes) this.altered.set(source, volts);
  }

  solve(analysis: SolveAnalysis, options: SolveOptions): Promise<SolveResult> {
    return this.ask(() => this.runSolve(analysis, options));
  }

  private async runSolve(analysis: SolveAnalysis, options: SolveOptions): Promise<SolveResult> {
    const t0 = performance.now();

    const ics = initialConditionCommands(analysis);
    if (ics.length > 0) await this.client.commands(ics);
    const cmdResult = await this.client.command(analysisToCommand(analysis));
    const commandMs = performance.now() - t0;
    // ngspice writes convergence warnings to stderr; surface them so
    // the caller can decide to retry with relaxed options.
    const warnings = cmdResult.stderr.filter((l) => l.length > 0);

    // One round trip for every requested vector. The service publishes
    // every net voltage and branch current of the deck, around a hundred
    // vectors on a sixteen-LED bar, and one message each (even in flight
    // together, the worker answers them one at a time) cost about 300 ms
    // per operating point in the browser against 15 ms for the engine.
    const vectors = new Map<string, SolveVector>();
    const tRead = performance.now();
    const batch = await this.client.readVecs(options.vectorsOfInterest);
    const readMs = performance.now() - tRead;

    let timeAxis: Float64Array = new Float64Array(0);
    for (const entry of batch) {
      if (entry.error || !entry.real) continue;
      const key = entry.name.toLowerCase();
      vectors.set(key, { name: key, real: entry.real, imag: entry.imag ?? null });
    }

    // For .tran, fetch the time axis separately.  ngspice always names
    // it `time` regardless of analysis name.
    if (analysis.kind === 'tran') {
      try {
        const t = await this.client.readVec('time');
        timeAxis = t.real;
      } catch (err) {
        if (err instanceof EngineDeadError) throw err;
        // No time vector — shouldn't happen but tolerate it.
      }
    }

    const solveMs = performance.now() - t0;
    return {
      analysis, vectors, timeAxis, solveMs, warnings,
      timing: { commandMs, readMs, engineMs: cmdResult.ms, engineReadMs: this.client.lastReadVecsMs },
    };
  }

  async solveAltered(
    changes: ReadonlyArray<{ source: string; volts: number }>,
    analysis: SolveAnalysis,
    options: SolveOptions,
  ): Promise<SolveResult> {
    const t0 = performance.now();
    const res = await this.ask(() =>
      this.client.solveState(
        [
          ...changes.map((c) => `alter ${c.source} dc ${c.volts}`),
          ...initialConditionCommands(analysis),
        ],
        analysisToCommand(analysis),
        options.vectorsOfInterest,
      ),
    );
    this.note(changes);
    const vectors = new Map<string, SolveVector>();
    for (const entry of res.entries) {
      if (entry.error || !entry.real) continue;
      const key = entry.name.toLowerCase();
      vectors.set(key, { name: key, real: entry.real, imag: entry.imag ?? null });
    }
    let timeAxis: Float64Array = new Float64Array(0);
    if (analysis.kind === 'tran') {
      const t = vectors.get('time');
      if (t) timeAxis = t.real;
    }
    const solveMs = performance.now() - t0;
    return {
      analysis, vectors, timeAxis, solveMs,
      warnings: res.stderr.filter((l) => l.length > 0),
      timing: { commandMs: solveMs, readMs: 0, engineMs: res.engineMs, engineReadMs: res.readMs },
    };
  }

  async alterSources(changes: ReadonlyArray<{ source: string; volts: number }>): Promise<void> {
    if (changes.length === 0) return;
    await this.ask(() =>
      this.client.commands(changes.map((c) => `alter ${c.source} dc ${c.volts}`)),
    );
    this.note(changes);
  }

  async alterSource(name: string, dcValue: number): Promise<void> {
    await this.ask(() => this.client.alter(name, dcValue));
    this.note([{ source: name, volts: dcValue }]);
  }

  /**
   * Enumerate vector names in the current plot.  Same surface as
   * `NgSpiceNodeAdapter.listCurrentVectors` so `runNetlist.ts` no
   * longer has to heuristic-parse netlist strings to guess what to
   * read.  Phase 1d #6.
   */
  async listCurrentVectors(): Promise<string[]> {
    await this.init();
    return this.client.listVectors();
  }

  /**
   * Read every vector in the current plot after an analysis has
   * already run.  Critical for `runNetlist`-style consumers that
   * want every vector — re-running the analysis to read them would
   * create a NEW plot and invalidate the pointers.
   */
  async readAllCurrentVectors(): Promise<{
    vectors: Map<string, import('../ports/SolverPort').SolveVector>;
    rawNames: string[];
  }> {
    await this.init();
    const rawNames = await this.client.listVectors();
    const vectors = new Map<string, import('../ports/SolverPort').SolveVector>();
    const reads = await Promise.allSettled(
      rawNames.map(async (name) => {
        const v = await this.client.readVec(name);
        return { requested: name, vec: v };
      }),
    );
    for (const r of reads) {
      if (r.status !== 'fulfilled') continue;
      const { requested, vec } = r.value;
      vectors.set(requested.toLowerCase(), {
        name: requested.toLowerCase(),
        real: vec.real,
        imag: vec.imag,
      });
    }
    return { vectors, rawNames };
  }

  dispose(): void {
    this.client.dispose();
    this.initPromise = null;
    this.deck = null;
    this.altered.clear();
    this.fault = null;
  }
}
