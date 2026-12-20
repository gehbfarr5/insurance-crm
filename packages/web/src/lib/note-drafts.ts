import type { PersonRef } from '../components/CustomerPicker.js';
import type { NoteFilter } from './note-workflow.js';

export type NoteCategory = Exclude<NoteFilter,'all'>;
export type NoteDraft = { category: NoteCategory; person: PersonRef | null; title: string; body: string };
export type NoteBook = { current?: NoteDraft; kept: Map<string, NoteDraft> };

function key(d: NoteDraft) {
  return d.category === 'customer' ? 'customer/' + (d.person?.id ?? '') : d.category;
}
export const hasText = (d?: NoteDraft) => !!d && !!(d.title.trim() || d.body.trim());

// Private to this mounted workspace. Never put client notes into a global or shared draft.
export function selectDraft(book: NoteBook, category: NoteCategory, person: PersonRef | null): NoteBook {
  const blank: NoteDraft = { category, person: category === 'customer' ? person : null, title:'', body:'' };
  const previous = book.current;
  const kept = new Map(book.kept);
  const incoming = key(blank);
  if (previous && key(previous) === incoming) return { current:{...previous,person:blank.person}, kept };
  const saved = kept.get(incoming);
  kept.delete(incoming);
  // The first explicit recipient may take text typed before selecting anyone.
  // Once a recipient was selected, changing people can only restore that person's own text.
  const assignFirst = previous?.category === 'customer' && !previous.person && blank.person && !saved;
  if (previous && hasText(previous) && !assignFirst) kept.set(key(previous), previous);
  return { current:{ ...(saved || (assignFirst ? previous : blank)), person:blank.person }, kept };
}

export function finishDraft(book: NoteBook): NoteBook {
  const kept = new Map(book.kept);
  const current = kept.values().next().value;
  if (current) kept.delete(key(current));
  return { current, kept };
}
