import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { cleanup, closeApp, createRepo, launch, openProject, readLog, tempDir, terminalText, type TestApp } from './app'

let hub: TestApp
let profile: string
let work: string
let repo: string

const panel = (page: Page) => page.locator('.tab-panel.visible')
const gitPanel = (page: Page) => panel(page).locator('.git-panel')
const view = (page: Page, name: 'History' | 'Changes' | 'Branches') =>
  gitPanel(page)
    .locator('.git-toolbar')
    .getByRole('tab', { name: new RegExp(`^${name}`) })
    .click()

test.beforeEach(async () => {
  profile = tempDir('profile')
  work = tempDir('work')
  repo = createRepo(work)
  hub = await launch(profile)
  await openProject(hub.page, repo)
})

test.afterEach(async () => {
  await closeApp(hub)
  cleanup(profile)
  cleanup(work)
})

test('Ctrl+V in the AI agent panel pastes once', async () => {
  const { page } = hub
  await hub.app.evaluate(({ clipboard }) => clipboard.writeText('PASTED-ONCE'))
  const agent = panel(page)
    .locator('.pane', { has: page.locator('.pane-header .agent-settings') })
    .locator('.terminal-host')
  await expect.poll(() => terminalText(page, agent)).toContain('Fake agent ready')
  await agent.click()
  await page.keyboard.press('ControlOrMeta+v')
  await expect.poll(() => readLog(hub.agentLog)).toContain('PASTED-ONCE')
  // Not a second time (the browser's own paste, handled by the terminal too).
  await page.waitForTimeout(1000)
  expect(readLog(hub.agentLog).match(/PASTED-ONCE/g)).toHaveLength(1)
})

test('right-click pastes once in AI agent terminals that ask for the mouse (Claude Code): panel, full screen, tab', async () => {
  const { page } = hub
  const count = (word: string): number => readLog(hub.agentLog).split(word).length - 1
  /** In an agent terminal asking for the mouse: right-click leaves the click to it, Shift+right-click pastes once. */
  const check = async (host: Locator, word: string): Promise<void> => {
    await expect.poll(() => terminalText(page, host)).toContain('Fake agent ready')
    await hub.app.evaluate(({ clipboard }, w) => clipboard.writeText(w), word)
    await host.click()
    await page.keyboard.type('mouse-on')
    await expect
      .poll(() => host.evaluate((el) => (el as unknown as { __xterm: { modes: { mouseTrackingMode: string } } }).__xterm.modes.mouseTrackingMode))
      .toBe('any')
    await host.click({ button: 'right' })
    // The click reported to the agent (button 2: right), which pastes itself; not pasted here too.
    await expect.poll(() => readLog(hub.agentLog)).toMatch(/\x1b\[<2;/) // eslint-disable-line no-control-regex -- an SGR mouse report
    // (A paste here would come a moment later: the clipboard is read first.)
    await page.waitForTimeout(1500)
    expect(count(word)).toBe(0)
    // Shift+right-click: pasted here, once.
    await host.click({ button: 'right', modifiers: ['Shift'] })
    await expect.poll(() => count(word)).toBe(1)
    await page.waitForTimeout(1000)
    expect(count(word)).toBe(1)
  }

  const agentPane = panel(page).locator('.pane', { has: page.locator('.pane-header .agent-settings') })
  await check(agentPane.locator('.terminal-host'), 'IN-THE-PANEL')
  // Full screen.
  await agentPane.getByRole('button', { name: 'Full screen' }).click()
  await check(agentPane.locator('.terminal-host'), 'IN-FULL-SCREEN')
  await page.keyboard.press('Escape')
  // A Claude Code tab.
  await page.keyboard.press('ControlOrMeta+t')
  await page.locator('.launcher-item', { hasText: 'Claude Code' }).first().click()
  await check(panel(page).locator('.terminal-host').first(), 'IN-A-TAB')
})

test('a project shows the git history with the branch graph and a terminal in the folder', async () => {
  const { page } = hub
  await expect(page.locator('.tab.active .tab-title')).toHaveText('demo-repo')
  await expect(gitPanel(page).locator('.git-row')).toHaveCount(5)
  await expect(gitPanel(page).locator('.git-row').first()).toContainText('Rename login to auth')
  await expect(gitPanel(page).locator('.git-toolbar .ref-badge').first()).toHaveText('main')
  // Terminal and agent panel headers show the shell / agent, not the folder (it is the project's).
  await expect(panel(page).locator('.pane-header').filter({ hasText: 'demo-repo' })).toHaveCount(0)
  // No package updates bar in a project's terminal panel (terminal tabs only); the check is not even run.
  await page.waitForTimeout(3000)
  await expect(panel(page).locator('.update-bar')).toHaveCount(0)
})

test('clicking a commit shows its files and the diff of the selected file', async () => {
  const { page } = hub
  await gitPanel(page).locator('.git-row', { hasText: 'Update README' }).click()
  const details = gitPanel(page).locator('.commit-details')
  await expect(details.locator('.commit-subject')).toHaveText('Update README')
  await expect(details.locator('.file-row')).toHaveCount(1)
  await expect(details.locator('.diff-line.add')).toContainText(['+world'])

  // A rename is shown as old → new, with only the real change in the diff.
  await gitPanel(page).locator('.git-row', { hasText: 'Rename login to auth' }).click()
  await expect(details.locator('.file-row')).toContainText(['auth.ts'])
  await expect(details.locator('.file-row .file-dir')).toContainText(['src/login.ts'])

  // Merge commits are compared with their first parent.
  await gitPanel(page).locator('.git-row', { hasText: 'Merge feature/login' }).click()
  await expect(details.locator('.commit-header')).toContainText('first parent')
  await expect(details.locator('.file-row')).toContainText(['login.ts'])

  await details.locator('button[title="Close commit details"]').click()
  await expect(details).toBeHidden()
})

test('changes can be staged and committed from the Changes view', async () => {
  const { page } = hub
  appendFileSync(join(repo, 'README.md'), 'from e2e\n')
  await view(page, 'Changes')
  const changes = gitPanel(page).locator('.changes-view')
  await expect(changes.locator('.file-row', { hasText: 'README.md' })).toBeVisible()

  await changes.locator('.file-row', { hasText: 'README.md' }).click()
  await expect(changes.locator('.diff-line.add')).toContainText(['+from e2e'])

  await changes.locator('.link-button', { hasText: 'Stage all' }).click()
  await expect(changes.locator('.file-group-header', { hasText: 'Staged' }).locator('.count')).toHaveText('1')
  await changes.locator('.commit-box textarea').fill('Commit from the e2e test')
  await changes.locator('.commit-row button.primary').click()
  await expect(page.locator('.toast', { hasText: 'Committed' })).toBeVisible()

  // Amend: the last commit's message comes into the box, to edit it; unchecked, it goes away.
  const box = changes.locator('.commit-box textarea')
  await changes.getByLabel('Amend last commit').check()
  await expect(box).toHaveValue('Commit from the e2e test')
  await box.fill('Commit from the e2e test, amended')
  await changes.locator('.commit-row button.primary').click()
  await expect(page.locator('.toast', { hasText: 'Commit amended' })).toBeVisible()

  await view(page, 'History')
  await expect(gitPanel(page).locator('.git-row').first()).toContainText('Commit from the e2e test, amended')
})

test('hunks and single lines can be staged, unstaged and discarded (in a small window)', async () => {
  const { page } = hub
  // A small window, like CI runners': a short, narrow Git panel must keep its files and buttons usable.
  await page.setViewportSize({ width: 800, height: 600 })
  const git = (...args: string[]): string => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' })
  const original = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join('\n') + '\n'
  writeFileSync(join(repo, 'list.txt'), original)
  git('add', 'list.txt')
  git('commit', '-q', '-m', 'Add list')
  // Two hunks: line 2 changed (+ a line added), line 11 removed.
  writeFileSync(join(repo, 'list.txt'), original.replace('line 2\n', 'line TWO\nadded\n').replace('line 11\n', ''))

  await view(page, 'Changes')
  const changes = gitPanel(page).locator('.changes-view')
  await changes.locator('.file-row', { hasText: 'list.txt' }).click()
  const diff = changes.locator('.changes-diff')
  await expect(diff.locator('.diff-line.hunk')).toHaveCount(2)

  // Stage the second hunk only.
  await diff.locator('.diff-line.hunk').nth(1).locator('button', { hasText: 'Stage' }).click()
  await expect.poll(() => git('show', ':list.txt')).toBe(original.replace('line 11\n', ''))
  await expect(diff.locator('.diff-line.hunk')).toHaveCount(1)

  // Select the added line alone and stage it (the "line TWO" change stays unstaged).
  await diff.locator('.diff-line.add', { hasText: '+added' }).click()
  await expect(diff.locator('.diff-selection-bar')).toContainText('1 line selected')
  await diff.locator('.diff-selection-bar button', { hasText: 'Stage' }).click()
  await expect.poll(() => git('show', ':list.txt')).toBe(original.replace('line 2\n', 'line 2\nadded\n').replace('line 11\n', ''))

  // Discard the remaining change (line 2 → line TWO), after confirming — once the diff shows the
  // staged line gone (acting on the previous diff is refused: "the file changed meanwhile").
  await expect(diff.locator('.diff-line.add', { hasText: '+added' })).toHaveCount(0)
  await expect(diff.locator('.diff-line.hunk')).toHaveCount(1)
  await diff.locator('.diff-line.hunk button', { hasText: 'Discard' }).click()
  await page.locator('.dialog button', { hasText: 'Discard' }).click()
  await expect.poll(() => readFileSync(join(repo, 'list.txt'), 'utf8')).toBe(original.replace('line 2\n', 'line 2\nadded\n').replace('line 11\n', ''))

  // Unstage the added line from the staged diff.
  await changes.locator('.file-row', { hasText: 'list.txt' }).first().click()
  await expect(diff.locator('.diff-title')).toContainText('staged')
  await diff.locator('.diff-line.add', { hasText: '+added' }).click()
  await diff.locator('.diff-selection-bar button', { hasText: 'Unstage' }).click()
  await expect.poll(() => git('show', ':list.txt')).toBe(original.replace('line 11\n', ''))
})

test('several changed files can be selected (Ctrl+click, Shift+click): their diffs are shown together', async () => {
  const { page } = hub
  const git = (...args: string[]): string => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' })
  for (const f of ['alpha.txt', 'beta.txt', 'gamma.txt']) writeFileSync(join(repo, f), `${f} v1\n`)
  git('add', '.')
  git('commit', '-q', '-m', 'Three files')
  for (const f of ['alpha.txt', 'beta.txt', 'gamma.txt']) writeFileSync(join(repo, f), `${f} v2\n`)
  git('add', 'alpha.txt') // staged: alpha; not staged: beta, gamma

  await view(page, 'Changes')
  const changes = gitPanel(page).locator('.changes-view')
  const row = (name: string) => changes.locator('.file-row', { hasText: name })
  const titles = changes.locator('.changes-diff .diff-title .file-name')

  await row('beta.txt').click()
  await expect(titles).toHaveText(['beta.txt'])
  // Ctrl+click: added (the diffs in the lists' order), or removed.
  await row('alpha.txt').click({ modifiers: ['ControlOrMeta'] })
  await expect(titles).toHaveText(['alpha.txt', 'beta.txt'])
  await expect(changes.locator('.changes-diff .file-diff', { hasText: 'alpha.txt' }).locator('.diff-line.add')).toHaveText('+alpha.txt v2')
  await expect(changes.locator('.changes-diff .file-diff', { hasText: 'beta.txt' }).locator('.diff-line.add')).toHaveText('+beta.txt v2')
  await row('beta.txt').click({ modifiers: ['ControlOrMeta'] })
  await expect(titles).toHaveText(['alpha.txt'])
  // Shift+click: the files from the last one clicked (across the Staged and Changes lists).
  await row('alpha.txt').click()
  await row('gamma.txt').click({ modifiers: ['Shift'] })
  await expect(changes.locator('.file-row.selected')).toHaveCount(3)
  await expect(titles).toHaveText(['alpha.txt', 'beta.txt', 'gamma.txt'])
  // A plain click: that file alone.
  await row('gamma.txt').click()
  await expect(titles).toHaveText(['gamma.txt'])
})

test('the file list and the diff of the Changes view can be resized', async () => {
  const { page } = hub
  await page.setViewportSize({ width: 1300, height: 800 })
  await panel(page)
    .locator('.pane', { has: page.locator('.git-panel') })
    .getByRole('button', { name: 'Full screen' })
    .click()
  await view(page, 'Changes')
  const changes = gitPanel(page).locator('.changes-view')
  const side = changes.locator('.changes-side')
  const width = async (): Promise<number> => (await side.boundingBox())!.width
  const before = await width()
  const bar = (await changes.getByRole('separator', { name: 'Resize the file list' }).boundingBox())!
  await page.mouse.move(bar.x + bar.width / 2, bar.y + bar.height / 2)
  await page.mouse.down()
  await page.mouse.move(bar.x + bar.width / 2 + 150, bar.y + bar.height / 2, { steps: 5 })
  await page.mouse.up()
  await expect.poll(width).toBeGreaterThan(before + 140)
  // The diff takes the rest.
  const diff = (await changes.locator('.changes-diff').boundingBox())!
  expect(diff.x).toBeGreaterThan(bar.x + 140)
  // Double-click: the default size.
  await changes.getByRole('separator', { name: 'Resize the file list' }).dblclick()
  await expect.poll(width).toBeLessThan(before + 2)
})

test('Git settings (⚙): context lines and whitespace of diffs, the push command', async () => {
  const { page } = hub
  const git = (...args: string[]): string => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' })
  writeFileSync(join(repo, 'ctx.txt'), 'a\nb\nc\nd\n')
  git('add', 'ctx.txt')
  git('commit', '-q', '-m', 'ctx')
  writeFileSync(join(repo, 'ctx.txt'), 'a\nb  \nc\nD\n')
  await view(page, 'Changes')
  const changes = gitPanel(page).locator('.changes-view')
  await changes.locator('.file-row', { hasText: 'ctx.txt' }).click()
  const diff = changes.locator('.changes-diff')
  await expect(diff.locator('.diff-line', { hasText: /^ a$/ })).toHaveCount(1)

  // In the panel's header, next to Full screen.
  const header = panel(page)
    .locator('.pane', { has: page.locator('.git-panel') })
    .locator('.pane-header')
  await expect(header.getByRole('button', { name: 'Git settings' }).locator('xpath=following-sibling::button[1]')).toHaveAttribute('aria-label', 'Full screen')
  await header.getByRole('button', { name: 'Git settings' }).click()
  const dialog = page.getByRole('dialog', { name: 'Git settings' })
  // The push command's ⓘ explains Gerrit's git review.
  await expect(dialog.getByRole('img', { name: 'About the push command' })).toHaveAttribute('title', /git review/)
  // No context lines: only the changes.
  await dialog.getByLabel('Lines around each change').fill('0')
  await dialog.getByLabel('Lines around each change').press('Enter')
  await expect(diff.locator('.diff-line', { hasText: /^ a$/ })).toHaveCount(0)
  await expect(diff.locator('.diff-line.add')).toHaveText(['+b  ', '+D'])
  // Whitespace ignored: the line with only trailing spaces is not a change; no per-hunk staging.
  await dialog.getByLabel('Ignore whitespace').selectOption('eol')
  await expect(diff.locator('.diff-line.add')).toHaveText(['+D'])
  await expect(diff.locator('.diff-title')).toContainText('whitespace ignored')
  await expect(diff.locator('.diff-line.hunk button')).toHaveCount(0)
  // A push command: the button pushes with it (whatever the upstream).
  await expect(gitPanel(page).locator('.git-toolbar').getByRole('button', { name: 'Publish' })).toBeVisible()
  await dialog.getByLabel('Push command', { exact: true }).fill('git review')
  await dialog.getByLabel('Push command', { exact: true }).press('Enter')
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(gitPanel(page).locator('.git-toolbar').getByRole('button', { name: 'Push', exact: true })).toHaveAttribute('title', /git review/)
})

test('History: Rebase on a branch (the last one used, or chosen in ▾); a stopped rebase can be aborted', async () => {
  const { page } = hub
  const git = (...args: string[]): string => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' })
  const branches = git('branch', '--format=%(refname:short)').trim().split('\n')
  // Another branch with a commit of its own (main is checked out).
  git('switch', '-q', '-c', 'upstream-work')
  writeFileSync(join(repo, 'upstream.txt'), 'from upstream-work\n')
  git('add', 'upstream.txt')
  git('commit', '-q', '-m', 'Upstream work')
  git('switch', '-q', 'main')
  await gitPanel(page).locator('.git-toolbar button[title="Refresh"]').click()

  const toolbar = gitPanel(page).locator('.git-toolbar')
  const main = toolbar.locator('.rebase-button .split-main')
  const toggle = toolbar.getByRole('button', { name: 'Choose the branch to rebase on' })
  // Fetch comes first, on its left.
  expect((await toolbar.getByRole('button', { name: 'Fetch' }).boundingBox())!.x).toBeLessThan((await main.boundingBox())!.x)
  // Several branches, none used yet: the button asks which.
  await expect(main).toHaveAccessibleName('Rebase')
  await main.click()
  const menu = page.getByRole('listbox', { name: 'Rebase on' })
  await expect(menu.getByRole('option')).toHaveCount(branches.length) // every branch but main, + upstream-work
  await menu.getByRole('option', { name: 'upstream-work' }).click()
  // main now has upstream-work's commit below its own.
  await expect.poll(() => git('log', '--format=%s', 'main').split('\n')).toContain('Upstream work')
  // Remembered: the button now rebases on it (the branch shown as its tag).
  await expect(main).toHaveAccessibleName('Rebase on upstream-work')
  await expect(main.locator('.ref-badge')).toHaveText('upstream-work')
  await expect(toggle).toBeVisible()

  // A conflict: the rebase stops; Abort brings the branch back.
  writeFileSync(join(repo, 'upstream.txt'), 'changed on main\n')
  git('commit', '-q', '-am', 'Main changes upstream.txt')
  git('switch', '-q', 'upstream-work')
  writeFileSync(join(repo, 'upstream.txt'), 'changed on upstream-work\n')
  git('commit', '-q', '-am', 'Upstream-work changes upstream.txt')
  git('switch', '-q', 'main')
  const before = git('rev-parse', 'HEAD').trim()
  // The panel up to date (main checked out again, the new commits shown) before clicking.
  await toolbar.locator('button[title="Refresh"]').click()
  await expect(gitPanel(page).locator('.git-subject', { hasText: 'Upstream-work changes upstream.txt' })).toBeVisible()
  await expect(main).toHaveAccessibleName('Rebase on upstream-work')
  await main.click()
  const rebasing = toolbar.locator('.git-rebasing')
  try {
    await expect(rebasing).toContainText('Rebasing')
  } catch (err) {
    // Not shown: what the panel and git say then.
    const toasts = JSON.stringify(await page.locator('.toast').allTextContents())
    throw new Error(`Rebasing not shown.\nToasts: ${toasts}\ngit status:\n${git('status')}`, { cause: err })
  }
  await rebasing.getByRole('button', { name: 'Abort' }).click()
  await expect(rebasing).toHaveCount(0)
  expect(git('rev-parse', 'HEAD').trim()).toBe(before)

  // Only one other branch: no ▾.
  for (const name of branches.filter((b) => b !== 'main')) git('branch', '-q', '-D', name)
  await gitPanel(page).locator('.git-toolbar button[title="Refresh"]').click()
  await expect(main).toHaveAccessibleName('Rebase on upstream-work')
  await expect(toggle).toHaveCount(0)
})

test('Tests: a project whose tests cannot be listed offers to fix its build with the AI agent', async () => {
  const { page } = hub
  // A Vitest project without Vitest installed: its tests cannot be listed.
  mkdirSync(join(repo, 'web'))
  writeFileSync(join(repo, 'web', 'package.json'), '{ "name": "web", "devDependencies": { "vitest": "*" } }\n')
  writeFileSync(join(repo, 'web', 'vitest.config.ts'), 'export default {}\n')
  await panel(page).locator('.side-rail .rail-item.tests').click()
  const tests = panel(page).locator('.tests-panel')
  const box = tests.locator('.tests-error-box')
  await expect(box.locator('.tests-error')).toContainText('not installed')
  await box.getByRole('button', { name: /Fix the build with agent/ }).click()
  await expect.poll(() => readLog(hub.agentLog), { timeout: 20_000 }).toContain('This Vitest test project does not build')
  expect(readLog(hub.agentLog)).toContain(`cd 'web' && npx vitest list`)
})

test('Git settings: the toolbar rebases (default) or pulls; Pull: from a branch chosen in ▾ (then remembered, shown as its tag)', async () => {
  const { page } = hub
  const git = (...args: string[]): string => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' })
  git('switch', '-q', '-c', 'side')
  writeFileSync(join(repo, 'side.txt'), 'side\n')
  git('add', 'side.txt')
  git('commit', '-q', '-m', 'Side work')
  git('switch', '-q', 'main')
  const toolbar = gitPanel(page).locator('.git-toolbar')
  await toolbar.locator('button[title="Refresh"]').click()
  await expect(gitPanel(page).locator('.git-subject', { hasText: 'Side work' })).toBeVisible()

  // By default the toolbar rebases; Git settings → Branch update: Pull instead.
  await expect(toolbar.locator('.rebase-button')).toBeVisible()
  await expect(toolbar.locator('.pull-button')).toHaveCount(0)
  await panel(page)
    .locator('.pane', { has: page.locator('.git-panel') })
    .getByRole('button', { name: 'Git settings' })
    .click()
  const dialog = page.getByRole('dialog', { name: 'Git settings' })
  await expect(dialog.getByLabel('Branch update')).toHaveValue('rebase')
  await dialog.getByLabel('Branch update').selectOption('pull')
  await page.keyboard.press('Escape')
  await expect(toolbar.locator('.pull-button')).toBeVisible()
  await expect(toolbar.locator('.rebase-button')).toHaveCount(0)

  const pull = toolbar.locator('.pull-button .split-main')
  await toolbar.getByRole('button', { name: 'Choose the branch to pull from' }).click()
  await page.getByRole('listbox', { name: 'Pull from' }).getByRole('option', { name: 'side' }).click()
  await expect.poll(() => git('log', '--format=%s', '-1', 'main').trim()).toBe('Side work')
  await expect(pull).toHaveAccessibleName('Pull from side')
  await expect(pull.locator('.ref-badge')).toHaveText('side')
})

/** The demo repository's main pushed to a bare origin (its upstream); `other`: a clone of the origin, to push other work. */
function withOrigin(): { origin: string; other: string; git: (dir: string, ...args: string[]) => string } {
  const git = (dir: string, ...args: string[]): string => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' })
  const origin = join(work, 'origin.git')
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
  git(repo, 'remote', 'add', 'origin', origin)
  git(repo, 'push', '-q', '-u', 'origin', 'main')
  const other = join(work, 'other')
  execFileSync('git', ['clone', '-q', origin, other])
  git(other, 'config', 'user.name', 'Other')
  git(other, 'config', 'user.email', 'other@example.com')
  return { origin, other, git }
}

test('Git settings: smart git operations — no Fetch button, Rebase fetches first', async () => {
  const { page } = hub
  const { other, git } = withOrigin()
  // Other work on the origin, not fetched yet.
  writeFileSync(join(other, 'other.txt'), 'other\n')
  git(other, 'add', '.')
  git(other, 'commit', '-q', '-m', 'Other work')
  git(other, 'push', '-q')

  const toolbar = gitPanel(page).locator('.git-toolbar')
  await toolbar.locator('button[title="Refresh"]').click()
  // Off (the default): Fetch, Rebase and Push each have their button.
  await expect(toolbar.getByRole('button', { name: 'Fetch', exact: true })).toBeVisible()
  await expect(toolbar.locator('.rebase-button')).toBeVisible()
  await expect(toolbar.getByRole('button', { name: 'Push', exact: true })).toBeVisible()

  await panel(page)
    .locator('.pane', { has: page.locator('.git-panel') })
    .getByRole('button', { name: 'Git settings' })
    .click()
  const dialog = page.getByRole('dialog', { name: 'Git settings' })
  await dialog.getByRole('switch', { name: 'Smart git operations' }).click()
  await page.keyboard.press('Escape')
  await expect(toolbar.getByRole('button', { name: 'Fetch', exact: true })).toHaveCount(0)
  await expect(toolbar.getByRole('button', { name: 'Push', exact: true })).toBeVisible()

  // Rebase on origin/main: fetched first, so main gets the other work.
  await toolbar.getByRole('button', { name: 'Choose the branch to rebase on' }).click()
  await page.getByRole('listbox', { name: 'Rebase on' }).getByRole('option', { name: 'origin/main' }).click()
  await expect.poll(() => git(repo, 'log', '--format=%s', '-1', 'main').trim()).toBe('Other work')
})

test('Push: nothing to push, disabled; enabled once a pushed commit is amended — then force-pushed (with lease) once confirmed', async () => {
  const { page } = hub
  const { origin, git } = withOrigin()
  const toolbar = gitPanel(page).locator('.git-toolbar')
  await toolbar.locator('button[title="Refresh"]').click()
  const push = toolbar.getByRole('button', { name: 'Push', exact: true })
  await expect(push).toBeDisabled()
  await expect(push).toHaveAttribute('title', /Nothing to push/)

  // Amend the last (pushed) commit from the Changes view.
  writeFileSync(join(repo, 'README.md'), 'hello\nworld\namended\n')
  await view(page, 'Changes')
  const changes = gitPanel(page).locator('.changes-view')
  await changes.locator('.link-button', { hasText: 'Stage all' }).click()
  await expect(changes.locator('.file-row', { hasText: 'README.md' })).toHaveCount(1)
  await changes.getByLabel('Amend last commit').check()
  await expect(changes.locator('textarea')).toHaveValue('Rename login to auth')
  await changes.locator('textarea').fill('Rename login to auth (amended)')
  await changes.getByRole('button', { name: /^Amend/ }).click()
  await expect.poll(() => git(repo, 'log', '--format=%s', '-1').trim()).toBe('Rename login to auth (amended)')

  await expect(push).toBeEnabled()
  await expect(push).toHaveAttribute('title', /Force push/)
  await push.click()
  await page.locator('.dialog button', { hasText: 'Force push' }).click()
  await expect.poll(() => git(origin, 'log', '--format=%s', '-1', 'main').trim()).toBe('Rename login to auth (amended)')
  await expect(push).toBeDisabled()
})

test('a long line of a diff: the colour of every line spans the whole scrolled width', async () => {
  const { page } = hub
  writeFileSync(join(repo, 'README.md'), `hello\nworld\n${'long '.repeat(200)}\n`)
  await view(page, 'Changes')
  const changes = gitPanel(page).locator('.changes-view')
  await changes.locator('.file-row', { hasText: 'README.md' }).click()
  const pre = changes.locator('pre.diff')
  await expect(pre.locator('.diff-line.add')).toHaveCount(1)
  await pre.evaluate((el) => (el.scrollLeft = el.scrollWidth))
  const widths = await pre.evaluate((el) => ({
    scroll: el.scrollWidth,
    view: el.clientWidth,
    lines: [...el.querySelectorAll<HTMLElement>('.diff-line')].map((l) => l.getBoundingClientRect().width)
  }))
  expect(widths.scroll).toBeGreaterThan(widths.view * 1.5)
  // Every line (the added one, the context and hunk lines) as wide as the longest.
  for (const w of widths.lines) expect(w).toBeCloseTo(widths.scroll, -1)
  // The hunk's buttons are still in view, scrolled to the end.
  const stage = pre.locator('.diff-line.hunk button', { hasText: 'Stage' })
  const box = (await stage.boundingBox())!
  const preBox = (await pre.boundingBox())!
  expect(box.x + box.width).toBeLessThanOrEqual(preBox.x + preBox.width)
})

test('History: a rebase stopped on a conflict continues once it is resolved and staged', async () => {
  const { page } = hub
  const git = (...args: string[]): string => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' })
  // Both branches add the same file differently.
  git('switch', '-q', '-c', 'base-work')
  writeFileSync(join(repo, 'shared.txt'), 'base version\n')
  git('add', 'shared.txt')
  git('commit', '-q', '-m', 'Base adds shared.txt')
  git('switch', '-q', 'main')
  writeFileSync(join(repo, 'shared.txt'), 'main version\n')
  git('add', 'shared.txt')
  git('commit', '-q', '-m', 'Main adds shared.txt')
  await gitPanel(page).locator('.git-toolbar button[title="Refresh"]').click()

  const toolbar = gitPanel(page).locator('.git-toolbar')
  // The panel up to date (main checked out, the new commits shown) before clicking.
  await expect(gitPanel(page).locator('.git-subject', { hasText: 'Main adds shared.txt' })).toBeVisible()
  await expect(toolbar.locator('.ref-badge.head')).toHaveText('main')
  // The branches reloaded (base-work among them) before choosing: with only feature/login known,
  // the main part would rebase on it at once (flaky on CI). The ▾ lists the branches loaded.
  await toolbar.getByRole('button', { name: 'Choose the branch to rebase on' }).click()
  await page.getByRole('listbox', { name: 'Rebase on' }).getByRole('option', { name: 'base-work' }).click()
  const rebasing = toolbar.locator('.git-rebasing')
  await expect(rebasing).toContainText('Rebasing')

  // Merge with AI: the conflicts are sent to the project's AI agent panel.
  await rebasing.getByRole('button', { name: /Merge with AI/ }).click()
  await expect.poll(() => readLog(hub.agentLog), { timeout: 20_000 }).toContain('A git rebase stopped on conflicts.')
  expect(readLog(hub.agentLog)).toContain('- shared.txt')

  // Not resolved yet: Continue fails, the rebase is still there.
  await rebasing.getByRole('button', { name: 'Continue' }).click()
  await expect(page.locator('.toast.error').first()).toBeVisible()
  await expect(rebasing).toContainText('Rebasing')

  // Resolved and staged: Continue ends the rebase.
  writeFileSync(join(repo, 'shared.txt'), 'both versions\n')
  git('add', 'shared.txt')
  await rebasing.getByRole('button', { name: 'Continue' }).click()
  await expect(rebasing).toHaveCount(0)
  expect(git('log', '--format=%s', '-2').trim().split('\n')).toEqual(['Main adds shared.txt', 'Base adds shared.txt'])
  expect(git('show', 'HEAD:shared.txt')).toBe('both versions\n')
  // The Rebase button is back.
  await expect(toolbar.locator('.rebase-button .split-main')).toHaveAccessibleName('Rebase on base-work')
})

test('Shift+click selects a range of changed lines, staged at once', async () => {
  const { page } = hub
  const git = (...args: string[]): string => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' })
  writeFileSync(join(repo, 'range.txt'), 'top\nbottom\n')
  git('add', 'range.txt')
  git('commit', '-q', '-m', 'Add range')
  writeFileSync(join(repo, 'range.txt'), 'top\none\ntwo\nthree\nfour\nbottom\n')

  await view(page, 'Changes')
  const changes = gitPanel(page).locator('.changes-view')
  await changes.locator('.file-row', { hasText: 'range.txt' }).click()
  const diff = changes.locator('.changes-diff')
  // Once the diff is the tracked file's (its hunk has Stage / Discard): lines can be selected.
  await expect(diff.locator('.diff-line.hunk button', { hasText: 'Stage' })).toBeVisible()
  await diff.locator('.diff-line.add', { hasText: '+one' }).click()
  await diff.locator('.diff-line.add', { hasText: '+three' }).click({ modifiers: ['Shift'] })
  await expect(diff.locator('.diff-selection-bar')).toContainText('3 lines selected')
  await expect(diff.locator('.diff-line.line-selected')).toHaveText(['+one', '+two', '+three'])
  await diff.locator('.diff-selection-bar button', { hasText: 'Stage' }).click()
  await expect.poll(() => git('show', ':range.txt')).toBe('top\none\ntwo\nthree\nbottom\n')
})

test('dragging over changed lines selects them (from a selected line: unselects them); a click still toggles one', async () => {
  const { page } = hub
  const git = (...args: string[]): string => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' })
  writeFileSync(join(repo, 'range.txt'), 'top\nbottom\n')
  git('add', 'range.txt')
  git('commit', '-q', '-m', 'Add range')
  writeFileSync(join(repo, 'range.txt'), 'top\none\ntwo\nthree\nfour\nbottom\n')

  // Full screen: room for the diff's lines (the mouse moves over them where they are on screen).
  await panel(page)
    .locator('.pane', { has: page.locator('.git-panel') })
    .getByRole('button', { name: 'Full screen' })
    .click()
  await view(page, 'Changes')
  const changes = gitPanel(page).locator('.changes-view')
  await changes.locator('.file-row', { hasText: 'range.txt' }).click()
  const diff = changes.locator('.changes-diff')
  await expect(diff.locator('.diff-line.hunk button', { hasText: 'Stage' })).toBeVisible()
  await diff.locator('.diff-line', { hasText: 'bottom' }).scrollIntoViewIfNeeded()
  const line = (text: string) => diff.locator('.diff-line.add', { hasText: text })
  /** The button pressed on a line, moved over others (up or down), released on the last one. */
  const drag = async (...texts: string[]): Promise<void> => {
    const at = async (text: string): Promise<{ x: number; y: number }> => {
      const b = (await line(text).boundingBox())!
      return { x: b.x + 40, y: b.y + b.height / 2 }
    }
    const first = await at(texts[0])
    await page.mouse.move(first.x, first.y)
    await page.mouse.down()
    for (const t of texts.slice(1)) {
      const p = await at(t)
      await page.mouse.move(p.x, p.y, { steps: 4 })
    }
    await page.mouse.up()
  }

  // Downwards: the lines are selected (lines, not text).
  await drag('+one', '+two', '+three')
  await expect(diff.locator('.diff-line.line-selected')).toHaveText(['+one', '+two', '+three'])
  expect(await page.evaluate(() => window.getSelection()?.toString() ?? '')).toBe('')
  // Starting on a selected line, upwards: the lines moved over are unselected.
  await drag('+three', '+two')
  await expect(diff.locator('.diff-line.line-selected')).toHaveText(['+one'])
  await drag('+four', '+three')
  await expect(diff.locator('.diff-selection-bar')).toContainText('3 lines selected')
  await expect(diff.locator('.diff-line.line-selected')).toHaveText(['+one', '+three', '+four'])
  // A click (no move) still toggles one line.
  await line('+two').click()
  await expect(diff.locator('.diff-line.line-selected')).toHaveText(['+one', '+two', '+three', '+four'])
  await line('+two').click()
  await expect(diff.locator('.diff-line.line-selected')).toHaveText(['+one', '+three', '+four'])

  await diff.locator('.diff-selection-bar button', { hasText: 'Stage' }).click()
  await expect.poll(() => git('show', ':range.txt')).toBe('top\none\nthree\nfour\nbottom\n')
})

test('a pull request is created with gh (branch pushed first), then opened', async () => {
  const { page } = hub
  const git = (...args: string[]): string => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' })
  // No remote on a supported host (none at all): no Pull request button.
  await expect(gitPanel(page).locator('.git-row').first()).toBeVisible()
  await expect(gitPanel(page).getByRole('button', { name: 'Pull request' })).toHaveCount(0)
  // A GitHub remote whose pushes go to a local bare repository.
  const origin = join(work, 'origin.git')
  execFileSync('git', ['init', '-q', '--bare', origin])
  git('remote', 'add', 'origin', 'https://github.com/e2e/demo-repo.git')
  git('config', `url.${pathToFileURL(origin).href}.pushInsteadOf`, 'https://github.com/e2e/demo-repo.git')
  git('push', '-q', '-u', 'origin', 'main')
  git('switch', '-q', '-c', 'feature/pr')
  writeFileSync(join(repo, 'pr.txt'), 'pr\n')
  git('add', 'pr.txt')
  git('commit', '-q', '-m', 'Add the PR file')
  const ghLog = join(profile, 'fake-gh.log')
  const browserLog = join(profile, 'browser.log')

  await expect(gitPanel(page).locator('.git-toolbar .ref-badge').first()).toHaveText('feature/pr')
  await gitPanel(page).locator('.git-toolbar').getByRole('button', { name: 'Pull request' }).click()
  const dialog = page.locator('.dialog')
  await expect(dialog.locator('h2')).toHaveText('New pull request')
  await expect(dialog.locator('input').first()).toHaveValue('Add the PR file')
  await dialog.locator('textarea').fill('First line\n"quoted" second line')
  await expect(dialog.locator('select')).toHaveValue('main')
  await dialog.locator('button', { hasText: 'Push & create' }).click()

  await expect(page.locator('.toast', { hasText: 'Created https://github.com/e2e/demo-repo/pull/1' })).toBeVisible()
  expect(readLog(browserLog)).toContain('https://github.com/e2e/demo-repo/pull/1')
  // Pushed (published) first, then created with the exact description.
  expect(execFileSync('git', ['--git-dir', origin, 'branch', '--list', 'feature/pr'], { encoding: 'utf8' })).toContain('feature/pr')
  const create = readLog(ghLog)
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as string[])
    .find((a) => a[1] === 'create')
  expect(create).toEqual(expect.arrayContaining(['--title=Add the PR file', '--body=First line\n"quoted" second line', '--base=main', '--head=feature/pr']))

  // The branch now has an open pull request: the button opens it.
  await gitPanel(page).locator('.git-toolbar').getByRole('button', { name: 'Pull request' }).click()
  await expect(page.locator('.toast', { hasText: '#1: Add the PR file' })).toBeVisible()
  expect(readLog(browserLog).trim().split('\n')).toHaveLength(2)
})

test('branches can be created and switched from the Branches view', async () => {
  const { page } = hub
  await view(page, 'Branches')
  await gitPanel(page).locator('.branches-actions button', { hasText: 'New branch' }).click()
  await page.locator('.dialog input').first().fill('fix/e2e')
  await page.locator('.dialog button', { hasText: 'Create' }).click()
  await expect(gitPanel(page).locator('.branch-row.current .branch-name')).toHaveText('fix/e2e')

  await gitPanel(page).locator('.branch-row', { hasText: 'main' }).hover()
  await gitPanel(page).locator('.branch-row', { hasText: 'main' }).locator('button', { hasText: 'Switch' }).click()
  await expect(gitPanel(page).locator('.branch-row.current .branch-name')).toHaveText('main')
})

test('panels can be collapsed, closed and added back', async () => {
  const { page } = hub
  const gitPane = panel(page).locator('.pane', { has: page.locator('.pane-title', { hasText: 'Git' }) })

  // Collapse to the side rail and bring back.
  await gitPane.locator('button[title^="Collapse"]').click()
  await expect(gitPanel(page)).toBeHidden()
  await panel(page).locator('.rail-item', { hasText: 'Git' }).click()
  await expect(gitPanel(page)).toBeVisible()

  // The Git panel has no split buttons; terminals do. Terminal / AI agent panels have no Restart button.
  await expect(gitPane.locator('button[title="Split right"]')).toHaveCount(0)
  await expect(panel(page).locator('.pane-header button[title="Restart"]')).toHaveCount(0)

  // Git's Refresh: the history reloads (never "not a git repository" meanwhile).
  await gitPane.locator('.git-toolbar button[title="Refresh"]').click()
  await expect(gitPanel(page).locator('.git-row')).toHaveCount(5)
  await expect(gitPanel(page)).not.toContainText('not a git repository')

  // Close, then add back from the rail's + menu (real clicks: the menu must be on top).
  await gitPane.locator('button[title^="Close panel"]').click()
  await expect(gitPanel(page)).toBeHidden()
  await panel(page).locator('.rail-item.add').click()
  await page.locator('.rail-menu button', { hasText: 'Git' }).click()
  await expect(gitPanel(page)).toBeVisible()
  await expect(gitPanel(page).locator('.git-row')).toHaveCount(5)
})

test('any panel can go full screen; Escape (or Restore) brings the layout back as it was', async () => {
  const { page } = hub
  const main = panel(page).locator('.project-main')
  const gitPane = panel(page).locator('.pane', { has: page.locator('.pane-title', { hasText: 'Git' }) })
  const termPane = panel(page)
    .locator('.pane', { has: page.locator('.terminal-host') })
    .first()
  await expect(termPane).toBeVisible()
  const before = (await gitPane.boundingBox())!

  // Git full screen: it takes the whole project area, the other panels are hidden.
  await gitPane.getByRole('button', { name: 'Full screen' }).click()
  const box = (await gitPane.boundingBox())!
  const area = (await main.boundingBox())!
  expect(Math.round(box.width)).toBe(Math.round(area.width))
  expect(Math.round(box.height)).toBe(Math.round(area.height))
  await expect(termPane).toBeHidden()
  // Escape (focus in the Git panel): back as it was.
  await gitPanel(page).locator('.git-row').first().click()
  await page.keyboard.press('Escape')
  await expect(termPane).toBeVisible()
  expect(await gitPane.boundingBox()).toEqual(before)

  // A terminal full screen (double-click on its header): Escape stays the program's; Restore brings it back.
  await termPane.locator('.pane-header').dblclick({ position: { x: 400, y: 10 } })
  await expect(gitPane).toBeHidden()
  await termPane.locator('.terminal-host').click()
  await page.keyboard.press('Escape')
  await expect(gitPane).toBeHidden()
  await termPane.getByRole('button', { name: 'Restore the layout' }).click()
  await expect(gitPane).toBeVisible()
  expect(await gitPane.boundingBox()).toEqual(before)
})
