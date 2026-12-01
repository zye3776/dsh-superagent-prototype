/** The titles of the DSH Sessions the factory makes: the kind label, the project folder's name and what the thread is doing. */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SessionTitle } from '../src/factory/titles.ts'

const project = '/x/factory-testbed'

describe('SessionTitle.judge', () => {
  it('names the kind, the project folder and the command being judged', () => {
    expect(SessionTitle.judge(project, { tool_name: 'Bash', tool_input: { command: 'git add hello.sh' }, reason: 'Stage it' })).toBe('[judge] factory-testbed · git add hello.sh')
  })

  it('is the kind and the project folder alone for a thread that was not asked yet', () => {
    expect(SessionTitle.judge(project)).toBe('[judge] factory-testbed')
    // A path with no last part is shown as it is.
    expect(SessionTitle.judge('/')).toBe('[judge] /')
  })

  it('keeps the first 8 words of a long command, at most 60 characters of them, and ends with …', () => {
    // 30 words, 299 characters: the first 8 words are 79 characters, so they are cut to 60.
    const long = Array.from({ length: 30 }, (_, n) => `word${String(n).padStart(2, '0')}xyz`).join(' ')
    expect(long.length).toBe(299)
    const title = SessionTitle.judge(project, { tool_input: { command: long } })
    const subject = title.slice('[judge] factory-testbed · '.length)
    expect(subject).toBe(`${long.slice(0, 60).trimEnd()}…`)
    expect(subject.length).toBeLessThanOrEqual(61)
    // Short words: all 8 fit, and the mark says more followed.
    expect(SessionTitle.cut('a b c d e f g h i j')).toBe('a b c d e f g h…')
    // 8 words or fewer that fit are kept whole, on one line.
    expect(SessionTitle.cut('  git  commit\n -m\t"fix" ')).toBe('git commit -m "fix"')
    expect(SessionTitle.cut('a b c d e f g h')).toBe('a b c d e f g h')
    // One word longer than the limit is cut too.
    expect(SessionTitle.cut('x'.repeat(100))).toBe(`${'x'.repeat(60)}…`)
    // An emoji at the limit is kept or dropped whole, never split in two.
    expect(SessionTitle.cut(`${'x'.repeat(59)}😀yz`)).toBe(`${'x'.repeat(59)}😀…`)
    expect(SessionTitle.cut(`${'x'.repeat(60)}😀yz`)).toBe(`${'x'.repeat(60)}…`)
  })

  it('names the tool and the file of a request with no command, then its reason, then the word request', () => {
    expect(SessionTitle.judge(project, { tool_name: 'Edit', tool_input: { file_path: 'src/a.ts' }, reason: 'Fix it' })).toBe('[judge] factory-testbed · Edit src/a.ts')
    expect(SessionTitle.judge(project, { tool_input: { file_path: 'src/a.ts' } })).toBe('[judge] factory-testbed · src/a.ts')
    // A tool that names what it works on in another field: the first of file_path, notebook_path, path, url and pattern.
    expect(SessionTitle.judge(project, { tool_name: 'WebFetch', tool_input: { url: 'https://example.com' }, reason: 'Read the docs page' })).toBe('[judge] factory-testbed · WebFetch https://example.com')
    expect(SessionTitle.judge(project, { tool_name: 'NotebookEdit', tool_input: { notebook_path: 'notes/a.ipynb' } })).toBe('[judge] factory-testbed · NotebookEdit notes/a.ipynb')
    expect(SessionTitle.judge(project, { tool_name: 'Glob', tool_input: { pattern: '**/*.ts' } })).toBe('[judge] factory-testbed · Glob **/*.ts')
    expect(SessionTitle.judge(project, { tool_name: 'Grep', tool_input: { pattern: 'TODO', path: 'src' } })).toBe('[judge] factory-testbed · Grep src')
    // No command and no target: the reason, then the tool's name alone.
    expect(SessionTitle.judge(project, { tool_name: 'Task', tool_input: { prompt: 'x' }, reason: 'Start a helper' })).toBe('[judge] factory-testbed · Start a helper')
    expect(SessionTitle.judge(project, { tool_name: 'Other', tool_input: null })).toBe('[judge] factory-testbed · Other')
    expect(SessionTitle.judge(project, {})).toBe('[judge] factory-testbed · request')
    // A field of another type, or an empty one, counts as missing.
    expect(SessionTitle.judge(project, { tool_input: { command: '  ', file_path: 7 }, reason: 3 })).toBe('[judge] factory-testbed · request')
  })

  it('never shows the project\'s full path, as it is or as the mask writes it', () => {
    expect(SessionTitle.judge(project, { tool_name: 'Edit', tool_input: { file_path: `${project}/src/a.ts` } })).toBe('[judge] factory-testbed · Edit src/a.ts')
    expect(SessionTitle.judge(project, { tool_input: { command: `ls ${project}` } })).toBe('[judge] factory-testbed · ls factory-testbed')
    // A project given with a slash at its end is the same folder.
    expect(SessionTitle.judge(`${project}/`, { tool_name: 'Edit', tool_input: { file_path: `${project}/src/a.ts` } })).toBe('[judge] factory-testbed · Edit src/a.ts')
    const inHome = join(homedir(), 'projects', 'factory-testbed')
    const title = SessionTitle.judge(inHome, { tool_name: 'Read', tool_input: { file_path: '~/projects/factory-testbed/docs/plan.md' } })
    expect(title).toBe('[judge] factory-testbed · Read docs/plan.md')
    expect(SessionTitle.judge(inHome, { tool_input: { command: `cat ${inHome}/a.txt` } })).toBe('[judge] factory-testbed · cat a.txt')
  })
})

describe('SessionTitle.trend and SessionTitle.worker', () => {
  it('titles a trend report by the project folder and the guideline version', () => {
    expect(SessionTitle.trend(project, 3)).toBe('[trend] factory-testbed · guideline v3')
  })

  it('puts the worker label before a ticket title, once', () => {
    expect(SessionTitle.worker('Add the login page')).toBe('[worker] Add the login page')
    expect(SessionTitle.worker('[worker] Add the login page')).toBe('[worker] Add the login page')
  })
})
