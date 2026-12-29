import { z } from 'zod'
import type { Answered, Ask, Decision, Form, FormAnswers } from '../shared/run'
import { ANSWERS } from '../shared/workflow'
import type { ToolResult, Workbench } from './runner'
import { EMPTY_BENCH } from './skills'

export const ASK_PERSON = 'ask_person'
/** How many questions fit on one card, and how many cards a step may show each time it runs. */
const MAX_QUESTIONS = 5
const MAX_TIMES = 5
const MAX_CHOICES = 8

const Text = z.string().trim().min(1)
const Input = z.object({
  questions: z
    .array(z.object({ question: Text.max(1000), choices: z.array(Text.max(200)).max(MAX_CHOICES).default([]), several: z.boolean().default(false) }))
    .min(1)
    .max(MAX_QUESTIONS)
})
type Question = z.infer<typeof Input>['questions'][number]

interface Person {
  /** Shows the questions and waits. */
  ask(question: Omit<Ask, 'id'>): Promise<Decision>
  /** What the person has answered in this step so far, also before it was started again. */
  answers(): Answered[]
  /** Keeps new answers. */
  keep(answers: Answered[]): Promise<void>
}

/** Adds the tool that asks the person. Every model gets the same one, and the answers also become a file. */
export function withQuestions(bench: Workbench | null, name: string, person: Person): Workbench {
  const inner = bench ?? EMPTY_BENCH
  let times = 0
  return {
    ...inner,
    tools: [...inner.tools, DEFINITION],
    async call(tool, input) {
      if (tool !== ASK_PERSON) return inner.call(tool, input)
      const parsed = Input.safeParse(input)
      if (!parsed.success) {
        const { path, message } = parsed.error.issues[0]!
        return failed(`The person has not seen this. Correct it and ask again. ${path.join('.')}: ${message}`)
      }
      if (times === MAX_TIMES) return failed(`You have asked ${MAX_TIMES} times, which is the limit. Go on with what you know, and say in your file what you assumed.`)
      times++
      const { questions } = parsed.data
      const decision = await person.ask({ tool: ASK_PERSON, title: `${name} has ${questions.length === 1 ? 'a question' : 'questions'}`, fields: [], canRepeat: false, form: formOf(questions) })
      const given = questions.map(({ question }, i) => ({ question, answer: decision.allow ? textOf(decision.answers?.[String(i)]) : '' }))
      await person.keep(given)
      if (given.every((g) => !g.answer)) {
        return { text: 'The person did not answer. Decide with what you know, and say in your file what you assumed. Do not ask this again.', failed: false }
      }
      return { text: `The person answered:\n\n${answersFile(given)}`, failed: false }
    },
    finish: async () => [...(await inner.finish()), { name: ANSWERS, text: person.answers().length ? answersFile(person.answers()) : 'This step had no questions.\n' }]
  }
}

const failed = (text: string): ToolResult => ({ text, failed: true })

/** What was asked and answered, for the model and for the file. */
export const answersFile = (all: Answered[]): string =>
  all.map((a) => `Question: ${a.question}\nAnswer: ${a.answer || '(The person left this open.)'}\n`).join('\n')

const formOf = (questions: Question[]): Form => ({
  text: '',
  byModel: true,
  fields: questions.map(({ question, choices, several }, i) => ({
    name: String(i),
    label: question,
    hint: '',
    kind: choices.length ? (several ? 'many' : 'one') : 'text',
    options: [...new Set(choices)].map((value) => ({ value, label: value })),
    required: false
  }))
})

/** The person can always write an own answer, so any text counts. */
const textOf = (value: FormAnswers[string] | undefined): string => (Array.isArray(value) ? value.map((v) => v.trim()).filter(Boolean).join(', ') : String(value ?? '').trim())

const DEFINITION = {
  name: ASK_PERSON,
  description: 'Asks the person who set up this workflow, and waits for the answers. Put everything you need to know now into one call. The person can always write an own answer instead of a choice, or leave a question open.',
  input: {
    type: 'object',
    properties: {
      questions: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_QUESTIONS,
        items: {
          type: 'object',
          properties: {
            question: { type: 'string', description: 'One question, clear to someone who has not read your files.' },
            choices: { type: 'array', maxItems: MAX_CHOICES, items: { type: 'string' }, description: 'Short answers to pick from, if there are obvious ones. Leave out "Other".' },
            several: { type: 'boolean', description: 'True when more than one choice can be right.' }
          },
          required: ['question']
        }
      }
    },
    required: ['questions']
  }
}
