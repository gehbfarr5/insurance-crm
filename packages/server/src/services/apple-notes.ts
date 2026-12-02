import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { TodayAppleNote } from '@insurance-crm/shared';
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
  z.object({ status: z.literal('ready'), folder: folderName, scope: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict(),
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
  | { op: 'create'; note_id: string; request_id: string; title: string; body: string; expected_scope?: string }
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

export interface AppleNotesProvider {
  probe(): Promise<{status:'ready'; folder:string; scope?:string}>;
  get(id:string): Promise<Note | Absent>;
  mutate(command:Mutation, onDispatch:()=>void): Promise<Note | Absent>;
  list?(): Promise<{items:TodayAppleNote[]}>;
}

abstract class NotesTransport implements AppleNotesProvider {
  protected abstract request(command: Command, onDispatch?:()=>void): Promise<Result>;

  async probe() {
    const result = await this.request({ op: 'probe' });
    if (result.status !== 'ready') throw new ValidationError('未取得 iCloud 备忘录文件夹的核对结果');
    return result;
  }

  async get(id: string): Promise<Note | Absent> {
    const result = await this.request({ op: 'get', note_id: uuid.parse(id) });
    if ((result.status !== 'present' && result.status !== 'absent') || result.note_id !== id) {
      throw new ValidationError('iCloud 备忘录读回的对象与原编号不一致');
    }
    return result;
  }

  async mutate(command: Mutation, onClaim: () => void) {
    const result = await this.request(command, onClaim);
    if (command.op === 'delete' ? result.status !== 'absent' : result.status !== 'present') {
      throw new ValidationError('iCloud 备忘录未确认原笔记的预期状态');
    }
    if (!('note_id' in result) || result.note_id !== command.note_id) {
      throw new ValidationError('iCloud 备忘录返回了不同的对象编号');
    }
    return result;
  }
}

export class AppleNotesWorker extends NotesTransport {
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

  protected async request(command: Command, onClaim?: () => void): Promise<Result> {
    if (command.op==='create' && command.expected_scope) throw new ConflictError('备忘录通路已切换，请重新预览');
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
}

const listedNote = presentNote.omit({status:true, native_id:true}).extend({modified_at:z.string().datetime({offset:true})});
const listResult = z.object({items:z.array(listedNote)});
class LegacyNoteId extends Error {}

export class CloudAppleNotes extends NotesTransport {
  constructor(private readonly base:string, private readonly token:string, private readonly transport:typeof fetch=fetch,
    private readonly legacy?:AppleNotesWorker) { super(); }

  private async call(path:string, command?:Command) {
    let response:Response;
    try {
      response = await this.transport(this.base.replace(/\/$/, '') + path, {
        method:command ? 'POST' : 'GET', headers:{Authorization:'Bearer '+this.token,'Content-Type':'application/json'},
        body:command ? JSON.stringify(command) : undefined, signal:AbortSignal.timeout(50_000), redirect:'error',
      });
      if (response.status===404 && z.object({error:z.literal('UNBOUND_NOTE')}).safeParse(await response.json()).success) {
        throw new LegacyNoteId();
      }
      if (!response.ok) throw new Error('bridge unavailable');
      return await response.json() as unknown;
    } catch (error) {
      if (error instanceof LegacyNoteId) throw error;
      throw new AppleNotesUnavailable('首尔 iCloud 备忘录未能返回结果，请按原编号核对');
    }
  }

  async list() {
    const parsed = listResult.safeParse(await this.call('/notes/managed'));
    if (!parsed.success) throw new AppleNotesUnavailable('iCloud 原笔记列表格式无法核实');
    return parsed.data;
  }

  protected async request(command:Command, onDispatch?:()=>void):Promise<Result> {
    let payload:unknown;
    try {
      onDispatch?.();
      payload = await this.call('/notes/command',command);
    } catch (error) {
      if (!(error instanceof LegacyNoteId)) throw error;
      // Old Mac logical IDs have no cloud binding. Only the original worker can resolve them.
      if (this.legacy && command.op==='get') return this.legacy.get(command.note_id);
      if (this.legacy && (command.op==='update' || command.op==='delete')) return this.legacy.mutate(command,onDispatch!);
      throw new AppleNotesUnavailable('此编号未绑定到首尔，须由原备忘录通路核对');
    }
    const parsed = appleNoteResult.safeParse(payload);
    if (!parsed.success) throw new AppleNotesUnavailable('首尔 iCloud 备忘录回执格式无法核实');
    if (parsed.data.status==='conflict') throw new ConflictError(parsed.data.message);
    if (parsed.data.status==='error') throw new ValidationError(parsed.data.message);
    return parsed.data;
  }
}
