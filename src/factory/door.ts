/**
 * The door to the Mac (the factory's architecture AD-22): how the loop runner runs its table's rows when DSH runs in a container copy.
 * A copy has no `bmad-loop`, no `orca` and no Mac shell. The factory's app-containers server mounts the door's socket and a token of this copy's
 * own into a copy whose definition asks for the door, and the copy's start script forwards a local port to that socket, since an MCP client
 * cannot name a socket. The door is an MCP server with a tool `loop_command(name, values, source_root)`: it fills the row with the same table and
 * runs it on the Mac in that source code folder (a tab row through the Mac's own `orca`), then answers `{ exit_code, stdout, stderr }` as text.
 * So in door mode the runner sends only the row's name, its values and the source code folder it works in, never a command line, and the door's table
 * check stays the only one that counts. Every call names that folder (`source_root`: a project, or a git worktree of one, by its path on the
 * Mac): the live copy serves every project under the owner's ~/projects, and the door runs a row only in a folder inside the factory's
 * project roots (its setting `app_containers.project_roots`, by default ~/projects and ~/orca/workspaces). A copy with one project still runs in that project's
 * folder on the Mac, which the door knows by itself. The answer becomes the runner's usual `OrcaRun`, with Orca's error text unchanged, so the runner reads it as it reads a local run.
 *
 *   const door = new DoorClient({ url: 'http://127.0.0.1:7777/mcp', tokenFile: '/run/factory/door-token/value' })
 *   await door.call('status', { run: 'abc' }, 180_000, '/Users/pat/projects/app')   // { ok: true, stdout } or { ok: false, error }
 *
 * The token is read from its file at each call and goes only into the request's `Authorization` header; it is never logged and is cut out of
 * any error text.
 */
import { readFileSync } from 'node:fs'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import type { OrcaRun } from './talk.ts'

/** Where the door is reached from inside the copy: its MCP address and the file holding this copy's token. */
export interface DoorSettings { url: string; tokenFile: string }

/** Runs one row of the factory's table on the Mac, in the source code folder `sourceRoot` (a project or a worktree of one, by its path on the Mac); tests give a fake. */
export interface DoorCaller {
  call(name: string, values: Readonly<Record<string, string>>, timeoutMs: number, sourceRoot: string): Promise<OrcaRun>
}

/** What a `tools/call` answers, as far as the door's answer is read. */
interface ToolAnswer { content?: unknown; isError?: unknown }

/** The real caller: one MCP connection per row, which is closed again after the answer. */
export class DoorClient implements DoorCaller {
  static readonly TOOL = 'loop_command'
  static readonly CLIENT = { name: 'dsh-superagent-loop', version: '1.0.0' }

  constructor(
    private readonly settings: DoorSettings,
    private readonly readToken: (file: string) => string = file => readFileSync(file, 'utf8').trim(),
  ) {}

  async call(name: string, values: Readonly<Record<string, string>>, timeoutMs: number, sourceRoot: string): Promise<OrcaRun> {
    let token: string
    try {
      token = this.readToken(this.settings.tokenFile)
    } catch {
      return { ok: false, error: `the door to the Mac could not be used: its token file ${this.settings.tokenFile} could not be read` }
    }
    if (token === '') return { ok: false, error: `the door to the Mac could not be used: its token file ${this.settings.tokenFile} is empty` }
    const client = new Client(DoorClient.CLIENT)
    const transport = new StreamableHTTPClientTransport(new URL(this.settings.url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } })
    try {
      await client.connect(transport)
      const answer = await client.callTool({ name: DoorClient.TOOL, arguments: { name, values: { ...values }, source_root: sourceRoot } }, { timeout: timeoutMs })
      return DoorClient.answer(answer as ToolAnswer)
    } catch (error) {
      const said = error instanceof Error ? error.message : String(error)
      return { ok: false, error: `the door to the Mac (${this.settings.url}) did not answer: ${DoorClient.without(said, token)}` }
    } finally {
      await client.close().catch(() => {})
    }
  }

  /**
   * The door's answer as a run: exit 0 gives its output; another exit gives its error text, else its output, else the exit code; a refused row
   * (`isError`) gives the door's own words. An answer of any other shape is a failure, never a pass.
   */
  static answer(result: ToolAnswer): OrcaRun {
    const text = Array.isArray(result.content)
      ? result.content.map(part => (typeof (part as { text?: unknown } | null)?.text === 'string' ? (part as { text: string }).text : '')).join('')
      : ''
    if (result.isError === true) return { ok: false, error: text.trim() || 'the door refused the row' }
    let parsed: unknown
    try { parsed = JSON.parse(text) } catch { parsed = undefined }
    const run = parsed as { exit_code?: unknown; stdout?: unknown; stderr?: unknown } | undefined
    if (run === undefined || run === null || typeof run !== 'object' || typeof run.exit_code !== 'number'
      || typeof run.stdout !== 'string' || typeof run.stderr !== 'string') {
      return { ok: false, error: 'the door gave an answer that is not { exit_code, stdout, stderr }' }
    }
    if (run.exit_code === 0) return { ok: true, stdout: run.stdout }
    const said = [run.stderr, run.stdout].map(each => each.trim()).find(each => each !== '')
    return { ok: false, error: said ?? `exit ${run.exit_code}` }
  }

  /** `text` with every copy of the token cut out. */
  static without(text: string, token: string): string {
    return token === '' ? text : text.split(token).join('<token>')
  }
}
