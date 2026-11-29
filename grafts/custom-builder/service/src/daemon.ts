export interface RunningDaemon {
  stop(): Promise<void>;
  onExit(listener: () => void): void;
}

export type StartDaemon = (plainHttpHosts: string[]) => Promise<RunningDaemon>;

export class BuildkitDaemon {
  private current: RunningDaemon | null = null;
  private readonly hosts = new Set<string>();
  private restarting: Promise<void> | null = null;
  private active = 0;
  private idle: (() => void) | null = null;
  lastError: string | null = null;

  constructor(private readonly start: StartDaemon) {}

  get ready(): boolean {
    return this.current !== null;
  }

  healthy(): boolean {
    return this.current !== null || this.restarting !== null;
  }

  ensure(): void {
    if (this.current || this.restarting) return;
    this.begin(null).catch(() => {});
  }

  private begin(host: string | null): Promise<void> {
    const attempt = this.restart(host).finally(() => {
      this.restarting = null;
    });
    this.restarting = attempt;
    return attempt;
  }

  private async restart(host: string | null): Promise<void> {
    while (this.active > 0) await new Promise<void>((resolve) => (this.idle = resolve));
    const previous = this.current;
    this.current = null;
    if (previous) await previous.stop().catch(() => {});
    if (host) this.hosts.add(host);
    try {
      const running = await this.start([...this.hosts]);
      running.onExit(() => {
        if (this.current === running) this.current = null;
      });
      this.current = running;
      this.lastError = null;
    } catch (error) {
      this.lastError = (error as Error).message;
      throw error;
    }
  }

  async acquire(plainHttpHost: string | null): Promise<() => void> {
    for (;;) {
      if (this.restarting) {
        await this.restarting;
        continue;
      }
      if (this.current && (!plainHttpHost || this.hosts.has(plainHttpHost))) {
        this.active++;
        let released = false;
        return () => {
          if (released) return;
          released = true;
          this.active--;
          if (this.active === 0) this.idle?.();
        };
      }
      await this.begin(plainHttpHost);
    }
  }

  async stop(): Promise<void> {
    const running = this.current;
    this.current = null;
    if (running) await running.stop().catch(() => {});
  }
}

export function buildkitConfig(plainHttpHosts: string[]): string {
  return (
    plainHttpHosts
      .map((host) => `[registry.${JSON.stringify(host)}]\n  http = true\n  insecure = true\n`)
      .join('\n') + ''
  );
}
