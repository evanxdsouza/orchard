import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import {
  Doors,
  type ApplyDoor,
  type BuildDoor,
  type DbDoor,
  type KubeDoor,
  type SettingsDoor
} from '@orchardlabs/graft-sdk/server';
import { builderManifests } from './deployment';
import { CustomBuildHandler } from './handler';
import { PgSessionStore } from './sessions';
import { readSettings, type BuilderSettings } from './settings';

const POLL_MS = 5000;

@Injectable()
export class BuilderWiring implements OnModuleInit, OnModuleDestroy {
  private unregister: (() => void) | null = null;
  private timer: NodeJS.Timeout | null = null;
  private appliedKey = '';
  private reconciling = false;
  private lastWarning = '';
  private readonly handler: CustomBuildHandler;

  constructor(
    @Inject(Doors.build) private readonly build: BuildDoor,
    @Inject(Doors.settings) private readonly settings: SettingsDoor,
    @Inject(Doors.db) private readonly db: DbDoor,
    @Inject(Doors.kube) private readonly kube: KubeDoor,
    @Inject(Doors.apply) private readonly apply: ApplyDoor
  ) {
    this.handler = new CustomBuildHandler({
      settings: () => readSettings(this.settings),
      db: this.db
    });
  }

  async onModuleInit(): Promise<void> {
    const { buildTimeoutMs } = readSettings(this.settings);
    await new PgSessionStore(this.db).failInterrupted(buildTimeoutMs).catch(() => {});
    this.kube.onLeaderAcquired(() => {
      this.appliedKey = '';
      this.tick();
    });
    this.tick();
    this.timer = setInterval(() => this.tick(), POLL_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.unregister?.();
    this.unregister = null;
  }

  tick(): void {
    const settings = readSettings(this.settings);
    try {
      this.sync(settings);
    } catch (error) {
      this.warn(`could not update the builder registration: ${(error as Error).message}`);
    }
    this.reconcile(settings).catch((error) =>
      this.warn(`could not apply the builder service: ${(error as Error).message}`)
    );
  }

  private serving(settings: BuilderSettings): boolean {
    if (!settings.enabled) return false;
    if (settings.mode === 'deployment' && !settings.authToken) {
      this.warn(
        'the custom builder is enabled in deployment mode but has no service token; not registering it'
      );
      return false;
    }
    return true;
  }

  private sync(settings: BuilderSettings): void {
    const serving = this.serving(settings);
    if (serving && !this.unregister) {
      this.unregister = this.build.registerBuilder(this.handler);
    } else if (!serving && this.unregister) {
      this.unregister();
      this.unregister = null;
    }
  }

  private async reconcile(settings: BuilderSettings): Promise<void> {
    if (this.reconciling || !this.kube.isLeader()) return;
    if (!this.serving(settings) || settings.mode !== 'deployment' || !settings.image) return;
    const manifests = builderManifests(settings);
    const key = JSON.stringify(manifests);
    if (key === this.appliedKey) return;
    this.reconciling = true;
    try {
      for (const manifest of manifests) {
        await this.apply.serverSideApply(manifest as { apiVersion?: string; kind?: string });
      }
      this.appliedKey = key;
      this.lastWarning = '';
    } finally {
      this.reconciling = false;
    }
  }

  private warn(message: string): void {
    if (message === this.lastWarning) return;
    this.lastWarning = message;
    console.warn(`[custom-builder] ${message}`);
  }
}
