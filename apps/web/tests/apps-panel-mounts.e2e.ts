/** The Apps panel's body mounts in the real client composition: the slot's
 * error boundary swallows a synchronous first-render throw behind an empty
 * crash face, so the only honest check is a real browser whose console stays
 * clean while the tab's body renders its state. The namespace read that once
 * crashed here (`remote.appRunner` from a fiber that did not declare it) is
 * invisible to every unit fake — the client test runtime provides plain
 * objects where the real gateway installs a `remote.<namespace>` service. */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { expect, it } from 'vitest'
import { fixtureUserPrompts, launchWebScaffold } from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage } from './support.ts'

const FIXTURE = fileURLToPath(new URL('../../../snapshots/web/fresh-round-trip/session.v3.jsonl', import.meta.url))

it('the Apps tab shows the panel, not the slot crash face', async () => {
  const scaffold = await launchWebScaffold({ replayFixture: FIXTURE, compareReplaySession: false })
  const browser = await chromium.launch()
  const page = await newEnglishPage(browser)
  const pageErrors: string[] = []
  page.on('console', (message) => {
    if (message.type() === 'error') pageErrors.push(message.text())
  })
  page.on('pageerror', (error) => { pageErrors.push(String(error)) })
  try {
    await page.goto(scaffold.authenticatedUrl)
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
    const prompts = fixtureUserPrompts(await readFile(FIXTURE, 'utf8'))
    const input = page.locator('[data-composer-input][contenteditable="true"]').first()
    await input.fill(prompts[0] ?? '')
    await input.press('Enter')
    await page.getByText('DONE', { exact: true }).waitFor({ timeout: 60_000 })
    // Open the Apps tab the way the user does: the right sidebar's tab strip,
    // then the guide capsule the panel registers.
    await page.getByRole('button', { name: 'New tab' }).click()
    await page.getByRole('button', { name: 'Watch apps' }).click()
    const pane = page.locator('[data-slot="sidebar.right.pane.tab"]')
    await pane.getByText('Nothing is running').waitFor({ timeout: 10_000 })
    expect(await pane.locator('div[data-slot-error]').count(), 'no slot crash face').toBe(0)
    expect(pageErrors, 'the browser console must stay clean').toEqual([])
  } finally {
    await browser.close()
    await scaffold.close()
  }
}, 240_000)
