import { expect } from '@playwright/test'
import { test } from './fixtures'

const result = (body: any): string => JSON.stringify(body.messages)

test('a model asks the person while it works, and later steps read the answers', async ({ fake, start }) => {
  const pc = await start()
  const { page } = pc
  await pc.connectClaudeCode()
  await pc.connectOllama()
  await pc.newWorkflow('Trip', 'Where to')
  const canAsk = async (): Promise<void> => {
    const box = page.getByLabel('This step can ask me questions')
    // The section stays open when another step is picked.
    if (!(await box.isVisible())) await page.locator('summary', { hasText: 'Questions to you' }).click()
    await box.check()
  }
  await pc.addStep('Ask', 'Ollama', 'qwen3', 'on', 'Ask me what you need to know.')
  await canAsk()
  await page.getByLabel('Model', { exact: true }).selectOption('llama3')
  await page.getByRole('button', { name: 'Run', exact: true }).click()
  await expect(page.getByText('llama3 cannot ask you questions. Pick another model, or turn this off.')).toBeVisible()
  await page.getByLabel('Model', { exact: true }).selectOption('qwen3')
  await page.getByRole('radio', { name: 'on', exact: true }).check({ force: true })
  await pc.shot('90-can-ask')
  await pc.addStep('Plan', 'Claude Code', 'Claude Opus 5.6', 'low', 'Plan the trip.')
  await canAsk()
  await page.locator('summary', { hasText: 'Files' }).click()
  await page.getByRole('checkbox', { name: /^your-answers\.md/ }).check()

  const questions = [
    { question: 'When do you want to travel?', choices: ['Spring', 'Autumn'] },
    { question: 'What do you like?', choices: ['Food', 'Museums', 'Hiking'], several: true },
    { question: 'Anything else I should know?' }
  ]
  fake.answer = (body, n) => {
    if (n === 1) return { tools: [{ name: 'ask_person', input: { questions } }] }
    if (n === 2) return { text: `Got: ${result(body).includes('Answer: Food, Local music')}` }
    if (n === 3) return { tools: [{ name: 'mcp__app__ask_person', input: { questions: [{ question: 'Is the train fine?', choices: ['Yes', 'No'] }] } }] }
    return { text: `The person said: ${result(body).includes('Answer: Yes') ? 'yes' : 'nothing'}` }
  }
  await pc.run('Rome')
  const card = page.locator('.ask')
  await expect(card.getByRole('heading')).toHaveText('Ask has questions')
  await expect(pc.facts).toContainText('Waiting for you')
  await card.getByRole('button', { name: 'Send my answers' }).click()
  await expect(card.getByRole('alert')).toHaveText('Answer at least one question, or let the model decide.')
  await card.getByLabel('Autumn').check()
  await card.getByLabel('Food').check()
  await card.getByRole('checkbox', { name: 'Something else' }).check()
  await card.getByLabel('Your own answer: What do you like?').fill('Local music')
  await pc.shot('91-questions')
  // Looking something up on another screen loses nothing.
  await pc.go('Models')
  await pc.go('Runs')
  await expect(card.getByLabel('Autumn')).toBeChecked()
  await expect(card.getByLabel('Your own answer: What do you like?')).toHaveValue('Local music')
  await pc.smallAndDark()
  await pc.fits()
  await pc.shot('92-questions-small')
  await card.getByRole('button', { name: 'Send my answers' }).click()

  await expect(card.getByRole('heading')).toHaveText('Plan has a question')
  await card.getByLabel('Yes').check()
  await card.getByRole('button', { name: 'Send my answer' }).click()
  await expect(pc.facts).toContainText('Done')
  await expect(page.locator('pre')).toHaveText('The person said: yes\n')
  expect(result(fake.messages[2])).toMatch(/When do you want to travel\?\\nAnswer: Autumn/)
  await page.locator('.item', { hasText: 'Plan' }).getByRole('button', { name: 'plan.md' }).click()
  await page.getByLabel('All files of Plan').selectOption('Its questions and your answers')
  await expect(page.locator('pre')).toHaveText('Question: Is the train fine?\nAnswer: Yes\n')
})
