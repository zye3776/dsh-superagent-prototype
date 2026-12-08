/**
 * The titles of the DSH Sessions the factory makes, so the owner can tell them apart in DSH's sidebar.
 * Every title starts with its kind in square brackets: `[judge]` for a thread that decides a worker's requests, `[trend]` for one that writes a trend
 * report, `[worker]` for a worker of the old runtime. A judge or trend title then names the project by its folder's name, never by its full path, and
 * says what the thread is doing: `[judge] factory-testbed · git add hello.sh`.
 * Titles are built by plain code from the request the factory already masked; no model is asked.
 * This file imports nothing from DSH, so it runs anywhere.
 */
import { homedir } from 'node:os'
import { basename } from 'node:path'

/** A masked request a judge title is built from. Its `tool_name`, `tool_input` and `reason` are read; every one may be missing or of another type. */
export type TitledRequest = Readonly<Record<string, unknown>>

/** Builds every title the factory gives a DSH Session. This is the one place that knows the label format. */
export class SessionTitle {
  static readonly JUDGE = '[judge]'
  static readonly TREND = '[trend]'
  static readonly WORKER = '[worker]'
  /** What stands between the project's folder name and what the thread is doing. */
  static readonly SEPARATOR = ' · '
  /** A title keeps at most this many words of what the thread is doing. */
  static readonly MAX_WORDS = 8
  /** Those words are cut to at most this many characters. */
  static readonly MAX_CHARS = 60
  /** Ends a text that was cut. */
  static readonly CUT_MARK = '…'
  /** What a judge title says of a request that names no command, no target, no reason and no tool. */
  static readonly NO_SUBJECT = 'request'
  /** The fields of a tool's input that name what the tool works on, in the order they are looked for. */
  static readonly TARGETS: readonly string[] = ['file_path', 'notebook_path', 'path', 'url', 'pattern']

  /**
   * The title of a judge thread. With a request it says what the judge is asked about: `[judge] <folder> · <subject>`. Without one it is the title a
   * judge thread gets when it is made, before its first question: `[judge] <folder>`.
   * @param project - the project's absolute path; only its last part is shown.
   * @param request - the masked request being judged.
   */
  static judge(project: string, request?: TitledRequest): string {
    const start = `${SessionTitle.JUDGE} ${SessionTitle.folderOf(project)}`
    return request === undefined ? start : `${start}${SessionTitle.SEPARATOR}${SessionTitle.cut(SessionTitle.subjectOf(project, request))}`
  }

  /** What a judge title puts before a fork's question. */
  static readonly FORK = 'fork:'

  /**
   * The title of a judge thread while it answers a technical fork: `[judge] <folder> · fork: <question>`, the question cut as any subject is and
   * without the project's full path. The judge thread is the worker session's own, the one that also decides its permission requests.
   */
  static fork(project: string, question: string): string {
    return SessionTitle.judge(project, { reason: `${SessionTitle.FORK} ${question}` })
  }

  /** The title of the thread that writes the trend report of guideline version `version` in `project`: `[trend] <folder> · guideline v3`. */
  static trend(project: string, version: number | string): string {
    return `${SessionTitle.TREND} ${SessionTitle.folderOf(project)}${SessionTitle.SEPARATOR}guideline v${version}`
  }

  /** The title of a worker Session of the old runtime: `[worker] <ticket title>`. A title that already starts with the label is kept as it is. */
  static worker(title: string): string {
    return title.startsWith(`${SessionTitle.WORKER} `) ? title : `${SessionTitle.WORKER} ${title}`
  }

  /**
   * `text` on one line, cut to its first `MAX_WORDS` words and those to at most `MAX_CHARS` characters. A text that lost anything ends with `…`.
   * A text with no word in it gives `NO_SUBJECT`.
   */
  static cut(text: string): string {
    const words = text.trim().split(/\s+/).filter(word => word !== '')
    if (words.length === 0) return SessionTitle.NO_SUBJECT
    const kept = words.slice(0, SessionTitle.MAX_WORDS).join(' ')
    // Counted in whole characters, so an emoji at the limit is kept or dropped whole, never split.
    const characters = Array.from(kept)
    const fitted = characters.length > SessionTitle.MAX_CHARS ? characters.slice(0, SessionTitle.MAX_CHARS).join('').trimEnd() : kept
    return words.length > SessionTitle.MAX_WORDS || fitted.length < kept.length ? `${fitted}${SessionTitle.CUT_MARK}` : fitted
  }

  /** The name of the project's folder: the last part of its path. A path with no last part, such as `/`, is given as it is. */
  private static folderOf(project: string): string { return basename(project) || project }

  /**
   * What a request is about, before it is cut: its command; without one its tool and what the tool works on (the first of `TARGETS` its input
   * names); without that its reason; without a reason the tool's name alone; without any, `NO_SUBJECT`. The project's full path is taken out of the
   * text, so a title never shows it.
   */
  private static subjectOf(project: string, request: TitledRequest): string {
    const input = typeof request.tool_input === 'object' && request.tool_input !== null ? request.tool_input as Record<string, unknown> : {}
    const said = (value: unknown): string | undefined => typeof value === 'string' && value.trim() !== '' ? value : undefined
    const tool = said(request.tool_name)
    const target = SessionTitle.TARGETS.map(field => said(input[field])).find(value => value !== undefined)
    const subject = said(input.command)
      ?? (target === undefined ? undefined : tool === undefined ? target : `${tool} ${target}`)
      ?? said(request.reason)
      ?? tool
      ?? SessionTitle.NO_SUBJECT
    return SessionTitle.withoutProjectPath(project, subject)
  }

  /**
   * `text` without the project's full path: a path inside the project is shown from the project's folder on (`src/a.ts`), and the project itself by
   * its folder's name. The path is looked for as it is and as the factory's mask writes it, with `~` for the home folder.
   */
  private static withoutProjectPath(project: string, text: string): string {
    const home = homedir()
    // A project given with a slash at its end is the same folder.
    project = project.replace(/\/+$/, '')
    const forms = [project, ...project.startsWith(`${home}/`) ? [`~${project.slice(home.length)}`] : []].filter(form => form.length > 1)
    let shown = text
    for (const form of forms) shown = shown.replaceAll(`${form}/`, '').replaceAll(form, SessionTitle.folderOf(project))
    return shown
  }
}
