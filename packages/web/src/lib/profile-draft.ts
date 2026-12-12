// Owned by Workspace. Keep unresolved writes alive across a keyed drawer remount,
// but never put a customer's free text or request IDs in history or storage.
type DraftKey = 'note' | `call:${string}`;
interface Entry {
  text: string;
  kind?: string;
  requestId?: string;
  sending?: boolean;
  retry?: boolean;
}

export class ProfileDraft {
  private entries = new Map<DraftKey, Entry>();
  private listeners = new Set<() => void>();

  constructor(private drafts: Map<string, ProfileDraft>, private customerId: string) {}

  snapshot = (): ReadonlyMap<DraftKey, Entry> => this.entries;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private update(key: DraftKey, entry?: Entry) {
    this.entries = new Map(this.entries);
    if (entry) this.entries.set(key, entry);
    else this.entries.delete(key);
    if ([...this.entries.values()].some(v => v.text.trim() || v.requestId)) {
      this.drafts.set(this.customerId, this);
    } else {
      this.drafts.delete(this.customerId);
    }
    this.listeners.forEach(listener => listener());
  }

  edit(key: DraftKey, text: string, kind?: string) {
    if (this.entries.get(key)?.requestId) return;
    this.update(key, text || kind ? { text, kind } : undefined);
  }

  begin(key: DraftKey) {
    const entry = this.entries.get(key);
    if (!entry?.text.trim() || entry.sending) return;
    const request = { ...entry, retry: !!entry.requestId, requestId: entry.requestId ?? crypto.randomUUID(), sending: true };
    this.update(key, request);
    return request;
  }

  finish(key: DraftKey, request: Entry, outcome: 'saved' | 'rejected' | 'uncertain') {
    // An old completion cannot unlock or erase a later retry of the same ID.
    if (this.entries.get(key) !== request) return;
    this.update(key, outcome === 'saved' ? undefined : {
      // A rejected retry says nothing about a previous unacknowledged write.
      ...request, sending: false, requestId: outcome === 'uncertain' || request.retry ? request.requestId : undefined,
    });
  }
}
