import { randomUUID } from 'node:crypto';
import {
  type WriteGuardChannel,
  type WriteGuardRecord,
  WriteGuardHaltedError,
  getWriteGuardReconciliationVerdict,
} from '@insurance-crm/shared';
import type { Pool } from 'pg';
import { ConflictError, ValidationError } from './store.js';

const channels = ['contacts', 'calendar', 'tasks'] as const;
const lockNamespace = 1046833534;

interface Attempt {
  channel: WriteGuardChannel;
  operation_id: string;
  operation: string;
  started_at: Date;
}

interface ChannelJournal {
  get(): Promise<Attempt | undefined>;
  start(attempt: Attempt): Promise<void>;
  finish(operationId: string): Promise<void>;
}

interface WriteJournal {
  list(): Promise<Attempt[]>;
  withChannel<T>(channel: WriteGuardChannel, fn: (journal: ChannelJournal) => Promise<T>): Promise<T>;
}

class MemoryWriteJournal implements WriteJournal {
  private readonly pending = new Map<WriteGuardChannel, Attempt>();
  private readonly busy = new Set<WriteGuardChannel>();

  async list() {
    return [...this.pending.values()];
  }

  async withChannel<T>(channel: WriteGuardChannel, fn: (journal: ChannelJournal) => Promise<T>): Promise<T> {
    if (this.busy.has(channel)) throw new ConflictError(`Google ${channel} 已有操作正在执行`);
    this.busy.add(channel);
    try {
      return await fn({
        get: async () => this.pending.get(channel),
        start: async (attempt) => {
          this.pending.set(channel, attempt);
        },
        finish: async (operationId) => {
          if (this.pending.get(channel)?.operation_id !== operationId) {
            throw new ConflictError('Google 写入记录已变更');
          }
          this.pending.delete(channel);
        },
      });
    } finally {
      this.busy.delete(channel);
    }
  }
}

export class PostgresWriteJournal implements WriteJournal {
  constructor(private readonly pool: Pool) {}

  async list() {
    const { rows } = await this.pool.query<Attempt>('SELECT * FROM google_write_attempts');
    return rows;
  }

  async withChannel<T>(channel: WriteGuardChannel, fn: (journal: ChannelJournal) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    const key = [lockNamespace, channels.indexOf(channel) + 1];
    let locked = false;
    let released = false;
    const connectionFailed = () => {
      released = true;
      client.release(true);
    };
    client.once('error', connectionFailed);
    try {
      const { rows } = await client.query<{ locked: boolean }>(
        'SELECT pg_try_advisory_lock($1, $2) AS locked',
        key,
      );
      locked = rows[0]?.locked === true;
      if (!locked) throw new ConflictError(`Google ${channel} 已有操作正在执行`);

      return await fn({
        get: async () => {
          const result = await client.query<Attempt>('SELECT * FROM google_write_attempts WHERE channel = $1', [channel]);
          return result.rows[0];
        },
        // These statements commit independently of the advisory lock.
        start: async (attempt) => {
          await client.query(
            'INSERT INTO google_write_attempts (channel, operation_id, operation, started_at) VALUES ($1, $2, $3, $4)',
            [channel, attempt.operation_id, attempt.operation, attempt.started_at],
          );
        },
        finish: async (operationId) => {
          const result = await client.query(
            'DELETE FROM google_write_attempts WHERE channel = $1 AND operation_id = $2',
            [channel, operationId],
          );
          if (result.rowCount !== 1) throw new ConflictError('Google 写入记录已变更');
        },
      });
    } finally {
      let discard = false;
      try {
        if (locked && !released) {
          const result = await client.query<{ unlocked: boolean }>(
            'SELECT pg_advisory_unlock($1, $2) AS unlocked',
            key,
          );
          discard = result.rows[0]?.unlocked !== true;
        }
      } catch (error) {
        discard = true;
        throw error;
      } finally {
        client.removeListener('error', connectionFailed);
        if (!released) client.release(discard);
      }
    }
  }
}

export class GoogleWriteUnknownError extends Error {
  readonly code = 'GOOGLE_WRITE_UNKNOWN';
  constructor(public readonly channel: WriteGuardChannel, public readonly operationId: string) {
    super(`Google ${channel} 写入结果未确认，已停写。操作编号：${operationId}`);
    this.name = 'GoogleWriteUnknownError';
  }
}

type Dispatch = <T>(request: () => Promise<T>) => Promise<T>;
export type GuardedWrite = <T>(operation: string, work: (dispatch: Dispatch) => Promise<T>) => Promise<T>;

export interface GoogleReadbackEvidence {
  receiptId: string;
  observedAt: string;
  applied: boolean;
}

function guardState(attempt?: Attempt): WriteGuardRecord & { operationId?: string } {
  if (!attempt) return { status: 'READY', haltedAt: null, operation: null, reason: null };
  return {
    status: 'HALTED_UNKNOWN',
    haltedAt: attempt.started_at.toISOString(),
    operation: attempt.operation,
    reason: '写入尚无完整确认回执',
    operationId: attempt.operation_id,
  };
}

export class GoogleWriteGuard {
  constructor(private readonly journal: WriteJournal = new MemoryWriteJournal()) {}

  async getSnapshot() {
    const attempts = await this.journal.list();
    return Object.fromEntries(channels.map((channel) => [
      channel,
      guardState(attempts.find((attempt) => attempt.channel === channel)),
    ]));
  }

  run<T>(
    channel: WriteGuardChannel,
    wasRejected: (error: unknown) => boolean,
    work: (write: GuardedWrite) => Promise<T>,
  ): Promise<T> {
    return this.journal.withChannel(channel, async (journal) => {
      const outstanding = await journal.get();
      if (outstanding) throw new WriteGuardHaltedError(channel, guardState(outstanding));
      return work(async (operation, execute) => {
        const operationId = randomUUID();
        await journal.start({ channel, operation_id: operationId, operation, started_at: new Date() });
        let possibleWrite = false;
        try {
          const result = await execute(async (request) => {
            possibleWrite = true;
            try {
              return await request();
            } catch (error) {
              possibleWrite = !wasRejected(error);
              throw error;
            }
          });
          await journal.finish(operationId);
          return result;
        } catch (error) {
          if (possibleWrite) throw new GoogleWriteUnknownError(channel, operationId);
          await journal.finish(operationId);
          throw error;
        }
      });
    });
  }

  reconcile(
    channel: WriteGuardChannel,
    operationId: string,
    first: GoogleReadbackEvidence,
    second: GoogleReadbackEvidence,
    recordEvidence: (verdict: ReturnType<typeof getWriteGuardReconciliationVerdict>) => Promise<unknown>,
  ) {
    return this.journal.withChannel(channel, async (journal) => {
      const attempt = await journal.get();
      if (!attempt || attempt.operation_id !== operationId) {
        throw new ConflictError('停写记录已变更，请先重新读取 Google 通道状态');
      }
      if (Date.parse(first.observedAt) <= attempt.started_at.getTime()) {
        throw new ValidationError('读回记录必须晚于待对账操作');
      }
      const verdict = getWriteGuardReconciliationVerdict(first.applied, second.applied);
      await recordEvidence(verdict);
      if (verdict === 'INCONSISTENT_STAY_HALTED') return { verdict, state: guardState(attempt) };
      await journal.finish(operationId);
      return { verdict, state: guardState() };
    });
  }
}
