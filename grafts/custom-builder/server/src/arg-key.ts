import { randomBytes } from 'node:crypto';
import type { DbDoor } from '@orchardlabs/graft-sdk/server';

const KEY_NAME = 'build-arg-hmac-v1';

export class BuildArgHmacKey {
  private pending: Promise<string> | null = null;

  constructor(private readonly db: Pick<DbDoor, 'query'>) {}

  get(): Promise<string> {
    this.pending ??= this.load().catch((error) => {
      this.pending = null;
      throw error;
    });
    return this.pending;
  }

  private async load(): Promise<string> {
    await this.db.query(
      `INSERT INTO instance_keys (name, value) VALUES ($1, $2)
       ON CONFLICT (name) DO NOTHING`,
      [KEY_NAME, randomBytes(32).toString('base64url')]
    );
    const { rows } = await this.db.query<{ value: string }>(
      'SELECT value FROM instance_keys WHERE name = $1',
      [KEY_NAME]
    );
    const value = rows[0]?.value;
    if (!value) throw new Error('could not load the build argument HMAC key');
    return value;
  }
}
