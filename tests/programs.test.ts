import { expect, it } from 'vitest'
import { joinPaths, startedBy } from '../src/system/programs'

// Only a Mac uses these.

it('finds everything that a program started, in any order', () => {
  const table = '    1     0\n  300   200\n  200   100\n  100     1\n  201   100\n  400     1\n 2000    20\n'
  expect(startedBy(100, table).sort()).toEqual([200, 201, 300])
  expect(startedBy(400, table)).toEqual([])
  expect(startedBy(100, '')).toEqual([])
  // A program that is its own parent must not make this go on forever.
  expect(startedBy(5, '5 5\n6 5\n5 6')).toEqual([6])
})

it('puts lists of folders together without any of them twice', () => {
  expect(joinPaths('\n/a:/b\n', '/usr/bin:/a', '', '/c::/b')).toBe('/a:/b:/usr/bin:/c')
})
