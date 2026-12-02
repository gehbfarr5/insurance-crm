import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ConflictError, ValidationError } from './store.js';

const uuid = z.string().uuid();
const folderName = z.string().min(1).max(500);
const version = z.string().min(1).max(500);
const presentNote = z.object({
  status: z.literal('present'), note_id: uuid, native_id: z.string().min(1).max(2000),
  title: z.string().min(1).max(500), body: z.string().max(16000), etag: version, folder: folderName,
}).strict();
const absentNote = z.object({ status: z.literal('absent'), note_id: uuid, folder: folderName }).strict();
export const appleNoteResult = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ready'), folder: folderName }).strict(),
  presentNote, absentNote,
  z.object({ status: z.literal('conflict'), message: z.string().min(1).max(500) }).strict(),
  z.object({ status: z.literal('error'), message: z.string().min(1).max(500) }).strict(),
]);

type Result = z.infer<typeof appleNoteResult>;
type Note = z.infer<typeof presentNote>;
type Absent = z.infer<typeof absentNote>;
type Command =
  | { op: 'probe' }
  | { op: 'get'; note_id: string }
  | { op: 'create'; note_id: string; request_id: string; title: string; body: string }
  | { op: 'update'; note_id: string; request_id: string; title: string; body: string; expected_etag: string }
  | { op: 'delete'; note_id: string; request_id: string; expected_etag: string };
type Mutation = Extract<Command, {op:'create' | 'update' | 'delete'}>;
interface Job {
  command: Command;
  claimed: boolean;
  onClaim?: () => void;
  finish: (result?: Result) => void;
}

// Transport only. IntakeJournal owns durable confirmation; the Mac binds each
// logical note ID to its original native note. Expired jobs are never redelivered.
export class AppleNotesUnavailable extends ValidationError {}

export class AppleNotesWorker {
  private readonly jobs = new Map<string, Job>();
  private lastSeen = 0;

  claim() {
    this.lastSeen = Date.now();
    for (const [id, job] of this.jobs) {
      if (job.claimed) continue;
      job.claimed = true;
      job.onClaim?.();
      return { id, command: job.command };
    }
    return null;
  }

  finish(id: string, result: Result) {
    const job = this.jobs.get(id);
    if (!job?.claimed) return false;
    job.finish(result);
    return true;
  }

  close() {
    this.lastSeen = 0;
    for (const job of this.jobs.values()) job.finish();
  }

  private async request(command: Command, onClaim?: () => void): Promise<Result> {
    if (this.lastSeen < Date.now() - 45_000) throw new AppleNotesUnavailable('Mac 备忘录工作机未连接');
    if (this.jobs.size >= 8) throw new AppleNotesUnavailable('Mac 备忘录工作机正忙');
    const id = randomUUID();
    const result = await new Promise<Result>((resolve, reject) => {
      const finish = (value?: Result) => {
        clearTimeout(timer);
        this.jobs.delete(id);
        if (value) resolve(value);
        else reject(new AppleNotesUnavailable('Mac 备忘录工作机未返回结果，请核对原笔记'));
      };
      const timer = setTimeout(finish, 60_000);
      this.jobs.set(id, { command, claimed: false, onClaim, finish });
    });
    if (result.status === 'conflict') throw new ConflictError(result.message);
    if (result.status === 'error') throw new ValidationError(result.message);
    return result;
  }

  async probe() {
    const result = await this.request({ op: 'probe' });
    if (result.status !== 'ready') throw new ValidationError('未取得 Mac 工作文件夹的核对结果');
    return result;
  }

  async get(id: string): Promise<Note | Absent> {
    const result = await this.request({ op: 'get', note_id: uuid.parse(id) });
    if ((result.status !== 'present' && result.status !== 'absent') || result.note_id !== id) {
      throw new ValidationError('Mac 备忘录读回的对象与原编号不一致');
    }
    return result;
  }

  async mutate(command: Mutation, onClaim: () => void) {
    const result = await this.request(command, onClaim);
    if (command.op === 'delete' ? result.status !== 'absent' : result.status !== 'present') {
      throw new ValidationError('Mac 工作机未确认原笔记的预期状态');
    }
    if (!('note_id' in result) || result.note_id !== command.note_id) {
      throw new ValidationError('Mac 备忘录返回了不同的对象编号');
    }
    return result;
  }
}
