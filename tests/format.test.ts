import { describe, expect, it } from 'vitest'
import { openSuggestions, runLabel, visible, when } from '../src/renderer/format'
import type { Run } from '../src/shared/run'

describe('texts on the screen', () => {
  it('names the days next to today', () => {
    const now = new Date(2026, 11, 28, 23, 50)
    const at = (day: number, hour: number): string => when(new Date(2026, 11, day, hour, 5).toISOString(), now)
    expect([at(27, 0), at(28, 0), at(29, 23), at(30, 0), at(26, 23)]).toEqual([
      'Yesterday, 00:05', 'Today, 00:05', 'Tomorrow, 23:05', '30 Dec 2026, 00:05', '26 Dec 2026, 23:05'
    ])
  })
  it('says when a run had nothing to do, but only once it is over', () => {
    const run = { idle: true, suggestions: [{ status: 'open' }, { status: 'kept' }] } as Run
    expect([runLabel(run, 'done'), runLabel(run, 'running'), runLabel({ ...run, idle: undefined }, 'done')]).toEqual(['Nothing to do', 'Running', 'Done'])
    expect(openSuggestions(run)).toHaveLength(1)
  })
  it('shows characters that would hide what a text really says', () => {
    // Turned around, "moc.elpmaxe@anad" reads like another address.
    expect(visible('\u202Emoc.elpmaxe@anad')).toBe('[U+202E]moc.elpmaxe@anad')
    expect(visible('da\u200Bna@exam\u200Dple.com and in\u00ADvoice\uFEFF')).toBe('da[U+200B]na@exam[U+200D]ple.com and in[U+00AD]voice[U+FEFF]')
    expect(visible('hidden \u{E0041}\u{E0042}')).toBe('hidden [U+E0041][U+E0042]')
    // Persian, Arabic and emojis need some of them.
    for (const fine of ['می\u200Cخواهم', 'السعر\u200F 5', '👩\u200D💻 ok', 'Zeile 1\nZeile 2\tTab']) expect(visible(fine)).toBe(fine)
  })
})
