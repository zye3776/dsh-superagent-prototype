/**
 * Factory plugin entry: mounts the `/assess` route the factory's hooks ask for a decision, and keeps the read-only judge Sessions that `ModelJudge` asks for each one.
 * Each run of the plugin is one job in the job log: its start, each permission answer, each message into or out of the main session, and its stop
 * (`job.ts`, `mainsession.ts`). It also mounts the owner's review page at `/review`, whose "Start review talk" prepares a job's review talk and opens
 * it in Orca (`talk.ts`) and whose `/review/proposal` takes the talk's proposed guideline text back. The page has no sign-in of its own: DSH's connection
 * service lets the owner's browser in with DSH's own sign-in, and while DSH has no connection service the page refuses every browser request.
 * Every model thread it runs, the main session and each judge thread, starts with the owner's current decision guideline in its system prompt, and
 * `job_start` names the version (`guideline.ts`). The guideline is read from the factory repository's remote `main`, never from a checkout, and the
 * page's Accept saves a new version through a merge request the fork merges at once (`save.ts`), with the trend report of the version it
 * replaces in the same commit; the page's "Write trend report" saves the current version's report the same way (`trends.ts`). Saves go only to
 * the factory repository's branch `review.saveBranch` names, `main` since Epic 3 moved to main, and while it is set the guideline is read
 * from that branch instead of `main`; unset, nothing is saved.
 * It also mounts the owner's Test environments page at `/environments` (`environments.ts`), protected the same way, which reads the test environment
 * ledger and each project's log through the factory's built contract beside the job log's built file, and whose Close asks that project's manager,
 * with the shared token, to close an environment.
 * It runs on its own, without the main plugin.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-workspace'
import s from '@deepseek-ai/schemastery'
import { PendingApprovals } from './approvals.ts'
import { AssessRoute } from './assess.ts'
import { DecisionWriter, FactoryMaskModule } from './decisions.ts'
import { DoorClient } from './door.ts'
import { EnvironmentsCloser, EnvironmentsLedger, EnvironmentsLogs, EnvironmentsRoute } from './environments.ts'
import { GuidelineSection } from './guideline.ts'
import { FactoryJob } from './job.ts'
import { FactoryGuardModule, JudgeSessions } from './judge.ts'
import { MainSessionWatch } from './mainsession.ts'
import { LoopRunner, LoopTable, LoopTools } from './loop.ts'
import { DshSessionDelivery, LoopWatcher } from './loopwatch.ts'
import { JobRecorder, LoopDecisionWriter } from './records.ts'
import { ReviewPage, ReviewRoute } from './review.ts'
import { FactoryRepoSave, GlabProgram, GuidelineSaver, RemoteGuidelineRecords, SaveBranchName, TrendReports } from './save.ts'
import { ExecFileRunner, OrcaLauncher, ReviewTalks } from './talk.ts'
import { FactoryTierModule } from './tier.ts'
import { SharedTokenFile } from './token.ts'
import { TrendWriter } from './trends.ts'
import { FactoryForkBudget } from './forkbudget.ts'
import { ModelForkJudge } from './forkverdict.ts'
import { ModelJudge } from './verdict.ts'

export const name = 'dsh-superagent-factory'
export const inject = ['webServer', 'agents', 'sessionController', 'workspaceRegistry', 'permissionPresets', 'systemPrompt']
/** Plugin configuration of the dsh-superagent-factory entry. */
export const Config = s.object({
  projects: s.array(s.string().pattern(/^\//)).default([])
    .description('Projects the route may write a decision into. Absolute paths; a project must already have its .factory folder.'),
  tokenFile: s.string().pattern(/^\//).default(SharedTokenFile.DEFAULT_PATH)
    .description('The file that holds the token shared with the factory. Absolute path; the file must be readable by its owner only (mode 0600).'),
  maskModule: s.string().pattern(/^\//)
    .description('The factory\'s built mask file, lib/dist/decisionMask.js in the factory\'s folder. Absolute path, no default; every decision is masked with it before it is written, and without it the route answers 503.'),
  guardModule: s.string().pattern(/^\//)
    .description('The factory\'s built judge guard file, lib/dist/judgeGuard.js in the factory\'s folder. Absolute path, no default; every tool call of a judge Session is checked with it, and without it no judge Session is opened and the route answers 503.'),
  recordsModule: s.string().pattern(/^\//)
    .description('The factory\'s built job log file, lib/dist/jobLog.js in the factory\'s folder. Absolute path, no default; every job log line and every comment of the review page is masked with it before it is written, and the review page reads the records and the decision guideline\'s versions with it. A review talk\'s files are masked with it too, and its tool server is lib/dist/proposeServer.js next to it. Without it no job log line or comment is written and the review page answers 503.'),
  tierModule: s.string().pattern(/^\//)
    .description('The factory\'s built tier sorter file, lib/dist/gateTier.js in the factory\'s folder. Absolute path, no default; every action a worker asks about first (POST /ask) is sorted with it into the checking tier the factory\'s gate would give the real call. Without it an ask has no gate tier and the judge\'s grade sets its tier; it is never a reason to refuse.'),
  approvalSeconds: s.number().min(PendingApprovals.MIN_SECONDS).max(PendingApprovals.MAX_SECONDS).step(1).default(PendingApprovals.DEFAULT_SECONDS)
    .description('How long an approval a worker asked for before acting (POST /ask) is held for the factory\'s hook to claim (POST /claim), in seconds. Held in memory only; a restart drops them.'),
  review: s.object({
    orca: s.string().pattern(/^\//)
      .description('The orca program that opens a review talk in Orca. Absolute path, optional; when set, only this file is used. Without it DSH looks for orca on PATH, then at /opt/homebrew/bin/orca, once when it starts. With none found, "Start review talk" is refused.'),
    glab: s.string().pattern(/^\//)
      .description('The glab program that opens and merges the merge request of an accepted guideline version. Absolute path, optional; when set, only this file is used. Without it DSH looks for glab on PATH, then at /opt/homebrew/bin/glab, once when it starts. With none found, Accept is refused and nothing is saved.'),
    saveBranch: s.string().pattern(SaveBranchName.PATTERN)
      .description('The branch of the factory repository\'s remote that Accept and "Write trend report" save to: a plain branch name, such as main. Optional. The repository is always the factory repository, found through ZEES_FACTORY_DIR and its origin. Every save step uses this branch: the fetch, the commit the save starts from, the check that it did not move on, the version number, the merge request\'s target and the merge. While it is set, the decision guideline is read from this branch too: every session\'s starting guideline, the review page\'s versions and the trend report\'s input, so a session started after an Accept gets the new version. While it is unset, nothing is saved: Accept and "Write trend report" are refused, and the guideline is read from main. While Epic 3 is built it names a trial branch, and main or the remote\'s default branch is refused; it is switched to main only when the owner moves Epic 3 to main.'),
  }).default({}).description('The review page\'s review talk, its Accept and the branch Accept saves to.'),
  loop: s.object({
    door: s.object({
      url: s.string().pattern(/^http:\/\/127\.0\.0\.1:\d+\//)
        .description('The door\'s MCP address inside the container copy: the local port the copy\'s start script forwards to the door\'s socket.'),
      tokenFile: s.string().pattern(/^\//)
        .description('The file holding this copy\'s own door token, mounted read-only by the factory\'s app-containers server. Absolute path.'),
    }).default({}).description('The door to the Mac (the factory\'s AD-22), set only in a container copy that has one. Optional; with both url and tokenFile set, every row of the loop runner goes to the door\'s loop_command tool by its name and values and runs on the Mac, and no orca is looked for here. Without them the rows run on this machine.'),
  }).default({}).description('How the loop runner runs its table\'s rows.'),
})
export type FactoryConfig = ReturnType<typeof Config>
export function apply(ctx: Context, config: FactoryConfig): void {
  // This run of the plugin is one job. Its lines are written as things happen; `FactoryJob` never rejects, so DSH works with or without them.
  const warn = (message: string) => { ctx.logger.warn('dsh-superagent-factory: %s', message) }
  let folder: string | undefined
  // Asking for the start folder throws when that folder was deleted since.
  try { folder = process.cwd() } catch { /* told below */ }
  if (folder === undefined) warn('No job_start line was written: the folder DSH was started in is gone')
  // The guideline comes from the factory repository's remote branch (main, or the save branch), so a version merged there reaches the next session (AD-18).
  const runner = new ExecFileRunner()
  // With `review.saveBranch` set, the guideline is read from that branch, where Accept saves, so a saved version reaches the next session.
  const records = new RemoteGuidelineRecords(config.recordsModule, { runner, saveBranch: config.review?.saveBranch })
  // Once, in the background: the first sessions read the last fetched branch until it lands. A failure only means an older copy is read.
  void records.factoryRemote().then(async remote => {
    if (!await remote.isRepository()) return
    const fetched = await remote.fetch()
    if (!fetched.ok) warn(`The ${remote.branch} branch of the factory repository could not be fetched; the guideline is read from the last fetched copy`)
  }, () => { /* no factory repository: the guideline section says so */ })
  // Before any session exists, so every agent DSH creates gets the guideline, judges included.
  const guideline = new GuidelineSection(records, warn)
  guideline.install(ctx)
  const job = new FactoryJob(new JobRecorder(records, config.projects ?? []), folder, warn, undefined, { versionOf: id => guideline.jobVersion(id) },
    new LoopDecisionWriter(records))
  const watch = new MainSessionWatch(job)
  watch.install(ctx)
  // The loop runner (AD-12): the main session's agree_batch, start_loop, finish_loop and stop_batch tools, with the factory's built files beside the job log's.
  const loopTable = LoopTable.beside(config.recordsModule)
  // In a container copy with a door, the rows run on the Mac through it, and this copy has no orca of its own to look for.
  const doorUrl = config.loop?.door?.url
  const doorToken = config.loop?.door?.tokenFile
  const door = doorUrl === undefined || doorToken === undefined ? undefined : new DoorClient({ url: doorUrl, tokenFile: doorToken })
  const loop = new LoopRunner({ job, table: loopTable, orca: door === undefined ? OrcaLauncher.find(config.review?.orca) : undefined, owner: watch, door })
  // Without a working records module there is no job log to take up or report on; the plugin says so once elsewhere.
  const loopHistory = { actions: async (project: string) => (await records.reader().catch(() => undefined))?.read(project).actions ?? [] }
  new LoopTools(loop, id => id === watch.mainSession, id => id.startsWith(JudgeSessions.PREFIX), loopHistory).install(ctx)
  // The loop watcher (AD-12, story 8.5): takes up a batch a restart left, then looks at the open run every loop.poll_seconds and tells the main session.
  const loopWatcher = new LoopWatcher({
    runner: loop, table: loopTable, job, delivery: new DshSessionDelivery(ctx.sessionController), warn,
    history: loopHistory,
    home: () => job.plannedHome(), adopt: id => { watch.adopt(id) }, mainSession: () => watch.mainSession,
  })
  ctx.effect(() => loopWatcher.start(), 'factory: loop watcher')
  ctx.effect(() => () => job.stop(), 'factory: job stop')
  const judges = new JudgeSessions(ctx, new FactoryGuardModule(config.guardModule))
  const tokens = new SharedTokenFile(config.tokenFile ?? SharedTokenFile.DEFAULT_PATH)
  // The judge's helpers are Claude Code and Codex processes its ask_helper tool starts (helpers.ts), not DSH agents, so no global guard is needed for them.
  // A fork is answered by the same judge thread of the asking worker session as its permission requests (AD-8, AD-15).
  const route = new AssessRoute(config.projects ?? [], tokens, new ModelJudge(judges), undefined,
    new DecisionWriter(new FactoryMaskModule(config.maskModule)), new PendingApprovals(config.approvalSeconds ?? PendingApprovals.DEFAULT_SECONDS),
    new FactoryTierModule(config.tierModule, text => ctx.logger.warn(text)), job,
    // A fork answer's tokens are held to budget.fork_tokens, which the factory's built file beside the job log's reads from the owner's settings.
    new ModelForkJudge(judges, FactoryForkBudget.beside(config.recordsModule)))
  ctx.effect(() => route.register(ctx), 'factory: assess, ask, claim and fork routes')
  ctx.logger.info('dsh-superagent-factory serves POST %s, %s, %s and %s for %d project(s)', AssessRoute.PATH, AssessRoute.ASK_PATH, AssessRoute.CLAIM_PATH,
    AssessRoute.FORK_PATH, route.projectCount)
  // A review talk's folder is outside every repository; its propose server is the factory's `lib/dist/proposeServer.js`, next to the job log file.
  const talks = new ReviewTalks({ records, tokenFile: tokens.path, words: ReviewPage, orca: new OrcaLauncher({ program: OrcaLauncher.find(config.review?.orca) }) })
  // A trend report is written by a one-off judge Session, read-only like every judge, with the guideline in its system prompt like every thread.
  const reports = new TrendReports({ author: new TrendWriter({ opener: judges, projects: config.projects ?? [] }), records, projects: config.projects ?? [] })
  const saver = new GuidelineSaver({ records, repo: new FactoryRepoSave({ glab: GlabProgram.find(config.review?.glab) }), reports })
  const review = new ReviewRoute(config.projects ?? [], tokens, records, undefined, talks, saver)
  ctx.effect(() => review.register(ctx), 'factory: review page')
  // The Test environments page reads the ledger and the projects' logs through the factory's built contract beside the job log's built file; its Close
  // goes to the project's manager with the shared token.
  const environmentsLedger = EnvironmentsLedger.beside(config.recordsModule)
  const environments = new EnvironmentsRoute(environmentsLedger, undefined, {
    logs: new EnvironmentsLogs(environmentsLedger, config.projects ?? []),
    closer: new EnvironmentsCloser(environmentsLedger, tokens),
  })
  ctx.effect(() => environments.register(ctx), 'factory: test environments page')
  // Optional, so `/assess` and the job log work without it: the review page asks DSH's connection service while DSH has it.
  // `connection.authentication` too: cordis refuses `admit`'s read of it from a context that did not inject it (seen on DSH 0.2.3).
  ctx.inject(['connection', 'connection.authentication'], child => {
    child.effect(() => review.signIn.use(child.connection), 'factory: review page sign-in')
    child.effect(() => environments.signIn.use(child.connection), 'factory: test environments page sign-in')
  })
}
export { PendingApprovals, type ApprovalClaim, type HeldApproval } from './approvals.ts'
export { AssessRoute, StubJudge, TempFactsShape, type AnswerLog, type AskRequest, type AssessRequest, type ClaimRequest, type Judge, type TempFacts, type TempPathFact, type TokenSource, type Verdict } from './assess.ts'
export { DecisionsFile, DecisionWriter, FactoryMaskModule, TierChoice, type Decision, type DecisionLine, type DecisionMasker, type MaskSource } from './decisions.ts'
export {
  EnvironmentsCloser, EnvironmentsLedger, EnvironmentsLogs, EnvironmentsPage, EnvironmentsPanel, EnvironmentsRoute, EnvironmentsView, type ActivityPanel, type CloseOutcome,
  type CloseSender, type CopyMood, type EnvironmentLogLine, type EnvironmentsParts, type LedgerRead, type LedgerSource, type LogSource, type MemoryParts, type ProjectLog,
  type RunningRow, type SelectedPanel, type WaitingRow,
} from './environments.ts'
export { DoorClient, type DoorCaller, type DoorSettings } from './door.ts'
export { DocsLookup, type DocsLookupArgs, type DocumentationBodies, type Fetcher } from './docs.ts'
export { HelperFrame, HelperRunner, NodeSpawner, type HelperArgs, type HelperCommandBuilder, type HelperExit, type HelperJob, type HelperProcess, type HelperResult, type HelperSpawner, type ReadCheck } from './helpers.ts'
export { GuidelineSection, type GuidelineAgent } from './guideline.ts'
export { FactoryJob, type JobAnswer, type JobGuideline } from './job.ts'
export { ForkRequestShape, ForkSummary, ForkVerdictShape, StandInForkJudge, type ForkJudge, type ForkOption, type ForkRequest, type ForkVerdict } from './fork.ts'
export { LoopRefusal, LoopRunner, LoopTable, LoopTools, type FilledLoopCommand, type FinishedRun, type LoopCommandTable, type LoopJob, type LoopRunnerOptions, type OwnerMessages, type StartedRun, type StoryBuilder } from './loop.ts'
export { MainSessionWatch, type MainSessionJob } from './mainsession.ts'
export { DshSessionShelf, FactoryGuardModule, JudgeSession, JudgeSessions, ReadLedger, type SessionShelf, type AskedJudge, type ConsultOptions, type GuardSource, type HelperWindow, type JudgeGuard, type JudgeOpener, type JudgeReply, type JudgeTools, type JudgeToolCall } from './judge.ts'
export {
  FactoryRecordFile, FactoryRecordsModule, JobRecorder, LoopDecisionWriter, RecordsRefusal, ReviewWriter, type AutomaticAnswer, type GuidelineRead, type GuidelineSource, type GuidelineVersion, type JobLogKind, type JobLogLine, type JobsSource, type JobStep,
  type ProjectJobs, type ReadJobLog, type RecordedJob, type RecordsMasker, type RecordsReader, type RecordsSource, type ReviewLine, type TrendReport, type StepAsked, type StepDetail,
  type StepOutcome, type StepSource, type StepWhy, type TimelineStep,
} from './records.ts'
export { TextDiff, type DiffLine, type DiffMark, type DiffSides } from './diff.ts'
export { JobComments, ReviewAccess, ReviewPage, ReviewRefusal, ReviewRoute, ReviewSignIn, type GuidelineAnswerer, type ReviewConnection, type ReviewTokenSource, type ReviewView } from './review.ts'
export {
  FactoryRemote, FactoryRepoSave, GlabProgram, GuidelineFile, GuidelineSaver, RemoteGuidelineRecords, TrendReports, type GuidelineSaved, type RepoChange, type SaveFile, type SaveOutcome, type SaveStep,
} from './save.ts'
export { TrendPrompt, TrendReportFile, TrendWriter, type TrendAuthor, type TrendInput, type WrittenTrend } from './trends.ts'
export {
  ExecFileRunner, GuidelineProposals, OrcaLauncher, ReviewTalks, TalkComments, TalkFolder, TalkOpening, TalkRefusal, TalkTexts, type GuidelineProposal, type OrcaRun, type OrcaRunner, type RunOptions,
  type ReviewTalksOptions, type StepWords,
  type TalkServer, type TalkStart, type TalkState,
} from './talk.ts'
export { SessionTitle, type TitledRequest } from './titles.ts'
export { FactoryTierModule, type GateTierOfAsk, type TierSortFields, type TierSource } from './tier.ts'
export { SharedTokenFile } from './token.ts'
export { TokenTally, type TalliedEvent } from './usage.ts'
export { JudgeAnswer, JudgeQuestion, ModelJudge, UnusableAnswer } from './verdict.ts'
export { ForkAnswer, ForkBudgetVerdict, ForkQuestion, ModelForkJudge, OWNER_KINDS, type ForkBudgetSource, type OwnerKind } from './forkverdict.ts'
export { FactoryForkBudget } from './forkbudget.ts'
