/**
 * The token budget of one fork answer (factory architecture AD-15, story 13.3), read from the factory's built file `lib/dist/forkBudget.js` beside the
 * job log's built file, as the Test environments page finds `environments.js` (`EnvironmentsLedger.beside`). The fork reads no factory settings itself:
 * the file reads `budget.fork_tokens` from the owner's settings on every call, so a change the owner makes applies to the next fork.
 */
import { dirname, isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { AssessRefusal } from './decisions.ts'
import type { ForkBudgetSource } from './forkverdict.ts'

/** What the factory's built budget file exports: `ForkBudget.tokens()` gives the budget, or throws when the owner's settings cannot be read. */
interface ForkBudgetModule { ForkBudget?: { tokens?: unknown } }

/**
 * The budget source `ModelForkJudge` asks before every fork. Any failure is a 503, so no judge is asked and nothing is written, as with the judge's guard
 * file (`FactoryGuardModule`): no path, a path that is not absolute, a file that does not load or has no `ForkBudget.tokens`, a call that throws, or a value
 * that is not a whole number of 1 or more. The refusal says which and never repeats the error's own text. A file that loaded is kept; one that did not is
 * tried again on the next fork.
 */
export class FactoryForkBudget implements ForkBudgetSource {
  /** The built file's name, beside the job log's built file. */
  static readonly MODULE = 'forkBudget.js'
  static readonly MISSING = 'The factory\'s fork budget file (lib/dist/forkBudget.js) could not be loaded, so no fork is answered'
  static readonly UNREADABLE = 'The fork budget (budget.fork_tokens) could not be read from the owner\'s settings, so no fork is answered'
  private loaded?: ForkBudgetModule
  constructor(readonly path: string | undefined) {}

  /** The budget file beside `recordsModule` (`lib/dist/jobLog.js`); none when that is not configured. */
  static beside(recordsModule: string | undefined): FactoryForkBudget {
    return new FactoryForkBudget(recordsModule === undefined || recordsModule === '' ? undefined : join(dirname(recordsModule), FactoryForkBudget.MODULE))
  }

  async tokens(): Promise<number> {
    const tokens = (await this.module())?.ForkBudget?.tokens
    if (typeof tokens !== 'function') throw new AssessRefusal(503, FactoryForkBudget.MISSING)
    let value: unknown
    try { value = tokens.call(this.loaded!.ForkBudget) } catch { throw new AssessRefusal(503, FactoryForkBudget.UNREADABLE) }
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new AssessRefusal(503, FactoryForkBudget.UNREADABLE)
    return value
  }

  /** The built file, loaded once; `undefined` while it cannot be loaded. */
  private async module(): Promise<ForkBudgetModule | undefined> {
    if (this.loaded !== undefined) return this.loaded
    if (this.path === undefined || !isAbsolute(this.path)) return undefined
    try { this.loaded = await import(pathToFileURL(this.path).href) as ForkBudgetModule }
    catch { return undefined }
    return this.loaded
  }
}
