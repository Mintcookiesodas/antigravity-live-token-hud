export interface ProjectScanSchedulerOptions {
  /** Periodic scan interval while the window is focused (default: 90,000 ms). */
  intervalMs?: number;
  /** Debounce delay after the window regains focus before running a single refresh (default: 1,500 ms). */
  focusDebounceMs?: number;
  /** Minimum elapsed time since last successful scan before a focus regain triggers another refresh (default: 30,000 ms). */
  minRefocusRefreshMs?: number;
  /** Initial window focus state (default: true). */
  initialFocused?: boolean;
  /** Injectable clock for deterministic testing (default: Date.now). */
  now?: () => number;
  /** Callback executing the actual scan. Return `false` if the scan did not succeed. */
  onScan: (force: boolean) => Promise<boolean | void>;
}

/**
 * Window-focus-aware periodic scheduler for background project/metadata scans.
 *
 * - Completely pauses its periodic timer while the IDE window is unfocused (0 wakeups).
 * - Debounces rapid focus/blur oscillations when regaining focus.
 * - Checks `lastSuccessAtMs` so rapidly switching windows does not re-trigger recent scans.
 * - Deduplicates overlapping scans via an in-flight promise guard.
 */
export class ProjectScanScheduler {
  private readonly intervalMs: number;
  private readonly focusDebounceMs: number;
  private readonly minRefocusRefreshMs: number;
  private readonly now: () => number;
  private readonly onScan: (force: boolean) => Promise<boolean | void>;

  private isWindowFocused: boolean;
  private started: boolean = false;
  private disposed: boolean = false;
  private lastSuccessAtMs: number = 0;

  private intervalTimer: NodeJS.Timeout | null = null;
  private focusDebounceTimer: NodeJS.Timeout | null = null;
  private inFlight: Promise<boolean> | null = null;

  constructor(options: ProjectScanSchedulerOptions) {
    this.intervalMs = Math.max(10, options.intervalMs ?? 90_000);
    this.focusDebounceMs = Math.max(0, options.focusDebounceMs ?? 1_500);
    this.minRefocusRefreshMs = Math.max(0, options.minRefocusRefreshMs ?? 30_000);
    this.isWindowFocused = options.initialFocused ?? true;
    this.now = options.now ?? (() => Date.now());
    this.onScan = options.onScan;
  }

  public start(runInitialIfFocused: boolean = true): void {
    if (this.disposed || this.started) {
      return;
    }
    this.started = true;
    if (this.isWindowFocused) {
      this.armPeriodicTimer();
      if (runInitialIfFocused) {
        void this.executeScan(false);
      }
    }
  }

  public stop(): void {
    this.disposed = true;
    this.started = false;
    this.clearPeriodicTimer();
    this.clearFocusDebounceTimer();
  }

  public isFocused(): boolean {
    return this.isWindowFocused;
  }

  public getLastSuccessAtMs(): number {
    return this.lastSuccessAtMs;
  }

  public setWindowFocused(focused: boolean): void {
    if (this.disposed) {
      return;
    }
    const wasFocused = this.isWindowFocused;
    this.isWindowFocused = focused;

    if (!focused) {
      this.clearFocusDebounceTimer();
      this.clearPeriodicTimer();
      return;
    }

    if (!this.started) {
      return;
    }

    if (!wasFocused && focused) {
      this.armPeriodicTimer();
      const elapsedSinceSuccess =
        this.lastSuccessAtMs > 0 ? this.now() - this.lastSuccessAtMs : Number.POSITIVE_INFINITY;
      if (elapsedSinceSuccess >= this.minRefocusRefreshMs) {
        this.scheduleFocusDebouncedScan();
      }
    }
  }

  public triggerManualScan(force: boolean = true): Promise<boolean> {
    if (this.disposed) {
      return Promise.resolve(false);
    }
    this.clearFocusDebounceTimer();
    return this.executeScan(force);
  }

  private scheduleFocusDebouncedScan(): void {
    this.clearFocusDebounceTimer();
    this.focusDebounceTimer = setTimeout(() => {
      this.focusDebounceTimer = null;
      if (this.disposed || !this.isWindowFocused) {
        return;
      }
      const elapsedSinceSuccess =
        this.lastSuccessAtMs > 0 ? this.now() - this.lastSuccessAtMs : Number.POSITIVE_INFINITY;
      if (elapsedSinceSuccess < this.minRefocusRefreshMs) {
        return;
      }
      void this.executeScan(false);
    }, this.focusDebounceMs);
  }

  private armPeriodicTimer(): void {
    this.clearPeriodicTimer();
    if (this.disposed || !this.started || !this.isWindowFocused) {
      return;
    }
    this.intervalTimer = setInterval(() => {
      if (this.disposed || !this.isWindowFocused) {
        this.clearPeriodicTimer();
        return;
      }
      void this.executeScan(false);
    }, this.intervalMs);
  }

  private clearPeriodicTimer(): void {
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
  }

  private clearFocusDebounceTimer(): void {
    if (this.focusDebounceTimer) {
      clearTimeout(this.focusDebounceTimer);
      this.focusDebounceTimer = null;
    }
  }

  private executeScan(force: boolean): Promise<boolean> {
    if (this.disposed) {
      return Promise.resolve(false);
    }
    if (!force && !this.isWindowFocused) {
      return Promise.resolve(false);
    }
    if (this.inFlight) {
      return this.inFlight;
    }

    const run = (async (): Promise<boolean> => {
      try {
        const res = await this.onScan(force);
        const succeeded = res !== false;
        if (succeeded) {
          this.lastSuccessAtMs = this.now();
          if (this.isWindowFocused && this.started && !this.disposed) {
            this.armPeriodicTimer();
          }
        }
        return succeeded;
      } catch {
        return false;
      }
    })().finally(() => {
      this.inFlight = null;
    });

    this.inFlight = run;
    return run;
  }
}
