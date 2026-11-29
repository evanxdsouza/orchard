import type { DbDoor } from '@orchardlabs/graft-sdk/server';

export type SessionStatus = 'succeeded' | 'failed' | 'canceled';

export interface SessionStore {
  start(id: string, buildId: string, deploymentId: string | null): Promise<void>;
  stage(sessionId: string, stage: string, status: string, cacheHit: boolean): Promise<void>;
  finish(
    id: string,
    status: SessionStatus,
    totals: { cacheHits: number; stageCount: number }
  ): Promise<void>;
  failInterrupted(olderThanMs: number): Promise<number>;
}

export class PgSessionStore implements SessionStore {
  constructor(private readonly db: Pick<DbDoor, 'query'>) {}

  async start(id: string, buildId: string, deploymentId: string | null): Promise<void> {
    await this.db.query(
      'INSERT INTO build_sessions (id, build_id, deployment_id) VALUES ($1, $2, $3)',
      [id, buildId, deploymentId]
    );
  }

  async stage(sessionId: string, stage: string, status: string, cacheHit: boolean): Promise<void> {
    await this.db.query(
      `INSERT INTO stage_runs (session_id, stage, status, cache_hit) VALUES ($1, $2, $3, $4)
       ON CONFLICT (session_id, stage) DO UPDATE SET status = $3, cache_hit = $4`,
      [sessionId, stage, status, cacheHit]
    );
  }

  async finish(
    id: string,
    status: SessionStatus,
    totals: { cacheHits: number; stageCount: number }
  ): Promise<void> {
    await this.db.query(
      `UPDATE build_sessions SET status = $2, cache_hits = $3, stage_count = $4,
         finished_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [id, status, totals.cacheHits, totals.stageCount]
    );
  }

  async failInterrupted(olderThanMs: number): Promise<number> {
    const result = await this.db.query(
      `UPDATE build_sessions SET status = 'failed', finished_at = CURRENT_TIMESTAMP
       WHERE status = 'running' AND started_at < CURRENT_TIMESTAMP - make_interval(secs => $1)`,
      [olderThanMs / 1000]
    );
    return result.rowCount ?? 0;
  }
}
