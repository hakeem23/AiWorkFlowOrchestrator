import { z } from 'zod'

// The page is not allowed to turn text into code, so the schemas must not try to.
z.config({ jitless: true })
