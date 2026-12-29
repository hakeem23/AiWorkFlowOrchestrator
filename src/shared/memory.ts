/** Something a workflow keeps in mind between its runs. Only the person adds notes, or accepts one that a step suggested. */
export interface Note {
  /** The name of its file, without ".md". */
  id: string
  text: string
}

/** Every step of every run gets all notes, so there has to be an end. */
export const MAX_MEMORY = 20_000

/** The notes that the steps get. When there are too many, the newest ones count. */
export function givenNotes(notes: Note[]): Note[] {
  let left = MAX_MEMORY
  const given: Note[] = []
  for (const note of notes.toReversed()) {
    left -= note.text.length
    if (left < 0) break
    given.unshift(note)
  }
  return given
}

/** Two notes that say the same, apart from capitals, spaces and the last dot. */
export const sameNote = (a: string, b: string): boolean => plain(a) === plain(b)
const plain = (text: string): string => text.toLowerCase().replace(/\s+/g, ' ').replace(/[\s.!]+$/, '').trim()
