# 007 Architecture

This is the developer guide to the implementation. It maps the concepts in [001 Domain model](001-domain.md) through [006 Deployment](006-deployment.md) to classes, interfaces and files. Start with the runtime and Engine, then use the module and test tables as a code index.

## Core classes and glue

Core classes own domain concepts and external boundaries behind small interfaces. Glue translates tool arguments, HTTP requests, Source payloads and DeepSeek Harness events into calls to those classes, then turns results into cards, views and messages.

```mermaid
flowchart TB
  plugins[Source plugins] -->|SourceContext| engine
  tools[Session tools] --> engine
  http[Management routes] --> engine
  engine[Engine] -->|Repositories| store[Store]
  engine -->|Policy| policy[Policy]
  engine -->|SourceScope| registry[SourceRegistry]
  engine -->|Assessor| assessor[MasterAssessor]
  engine -->|Executor| executor[DshExecutor]
  assessor -->|decide| engine
  engine -->|Outbox| outbox[Outbox]
  executor -->|assignmentStarted, inputsDelivered, report| engine
  settings[Settings] -->|policyChanged| engine
  assessor & executor & sessions[Sessions] & outbox -->|enqueue| effects[Effects]
  effects --> store
```

`Runtime` (`src/app/runtime.ts`) constructs the application, supplies dependencies, and owns startup and shutdown. `Engine` constructs its own internal parts. The Executor and Assessor call back into the Engine, so Runtime gives them getters rather than requiring construction in a circular order.

### Runtime

`Runtime` is the composition root; it contains no domain rules. Its constructor locks the state directory, opens the Store and builds each component. If construction fails, it closes the Store and releases the lock.

Startup registers management routes and runs Setup. After setup resolves, it installs Session and Executor hooks, ensures the main Session exists, starts Policy syncs, resumes interrupted Assignments, and starts passes and effects. `ready` marks completion of startup.

Shutdown cancels turns, waits for passes, effects and agents, restores the process environment, closes the Store and releases the lock. Source plugins inject Runtime as the `orchestrator` service through the narrow `SourceHost` interface.

| Part | Module | Does |
| --- | --- | --- |
| Setup | `src/app/setup.ts` | Resolves the repository and the accounts by probing their CLIs the way worker shells run them, writes and applies the workers' environment and command shims, and keeps the setup problems; Settings checks a changed account through it, and restarts through it, which runs setup again |
| Passes | `src/app/passes.ts` | One pass at a time, every two seconds and whenever a command asks: the due effects, then `Engine.evaluateDue`; a Source's Trigger reaches the Engine through it |
| Outbox | `src/app/outbox.ts` | The Engine's `Outbox` port, and the only writer of the receipts: `send` keeps a message's receipt and queues its `reply` effect in one transaction, and the effect's handler sends it through `SourceRegistry.send`; a message waits while its Source is off, and is dropped when the conversation is gone or not listened to |
| Notices | `src/app/notices.ts` | Converts domain events and worker activity into main-Session messages. `eventNotice` handles domain notices; `reportRelay` forwards questions immediately, keeps ordinary progress on its Ticket, and relays other reports; `followupRelay` names the Tickets that own a human follow-up. Relays arriving during a turn are delivered together at its next step through the DeepSeek Harness inbox |

### Engine

`Engine` (`src/core/engine.ts`) is the only writer of Triggers, Threads, Decisions, Tickets and Assignments. It receives these ports from `src/core/ports.ts`: `Repositories`, a current-Policy getter, `SourceScope`, `Assessor`, `Executor` and `Outbox`. Optional dependencies are `prepareTicket`, `now` and `emit`.

All Engine methods are synchronous. Each command changes its aggregates in one transaction. `evaluateDue` uses a separate transaction for each Eval or Ticket it changes. Ports enqueue external work inside the transaction; adapters perform it after commit. Invalid requests throw `UserError`.

The Engine exposes one entry point and delegates to five internal parts. It owns each command's transaction. Commands spanning parts, such as `attach`, `evaluateDue` and `policyChanged`, call the parts in sequence.

Each part extends `EnginePart` (`src/core/part.ts`), which provides options and shared reads. Dependencies between the parts flow in one direction:

| Part | Responsibility | Depends on |
| --- | --- | --- |
| `Intake` | A Source's Trigger: stored once with its disposition, recorded on its Threads and their correlations, fanned out to the subscribed Tickets and, unless it is a person's message that reached one, queued for Eval on its primary Thread | Tickets |
| `Evals` | The Evals of Threads: batching, the gate's strength, actor and basis with the Trigger that gave them (`primary`), the deadline from the candidate's delivery and its shift by a pause, the requeue of an expired Eval, candidates, replays and hand-backs, the requeue on a Policy change, and the Decision each ends with: accept, stop, ignore or unavailable | Tickets |
| `Tickets` | The Ticket lifecycle: creation from an accept with its Mandate, Subscriptions and first Assignment, the Threads it follows and their closes (`followsDone`), attached Threads and Threads followed for context, Inputs and notes, resume and the messages a resume refuses, retry, restart, stop and end, the Subscriptions it drops, and the notice of a Policy change to the Tickets it bears on | Replies |
| `Assignments` | What the Executor and its workers report: an Assignment started, Inputs reached it or failed to, a restart interrupted it, and a worker's Report with its question for a person | Tickets, Replies |
| `Replies` | Channel writes through the `Outbox`: the acknowledgement, the answer, the result and the attention message, each by the rule that allows it | Nothing |

Commands use imperative names such as `stopTicket`; facts reported by adapters use past-tense names such as `assignmentStarted`. The query `candidate` uses a noun.

Callers receive only their role's `Pick` of the Engine: `EngineForSources`, `EngineForMainSession`, `EngineForPeople`, `EngineForSettings` or `EngineForExecutor`.

| Role | Method | Effect |
| --- | --- | --- |
| Sources | `receive(trigger)` | Stores a Trigger once and answers `stored`, `duplicate`, or `filtered` when no Source receives it; fans it out to the Tickets subscribed to its Threads, where a person's message resumes an ended Ticket at once unless processing is paused, and queues it for Eval on its primary Thread, unless it is a person's message that reached a Ticket, which stays that Ticket's |
| Sources | `bindThread(ticketId, thread, own)` | Makes an open Ticket follow one of the Source's Threads, such as a pull request's, `own` when the Ticket opened it; a closed Thread bound again is open again. The Threads' closes, not a `ready` Report, end the Ticket |
| Sources | `threadClosed(thread, outcome, at)` | A Thread closed: each open Ticket that follows it records the close, and ends once it is done with the Threads it follows (`followsDone`): no Thread it opened is open, or, when it opened none, every Thread it follows closed. It ends `merged` or `closed` as the latest of those closes did, unless work resumed after the close has not reported `ready`, or its Executor took up, by acknowledging or answering it, a person's follow-up it decides after its latest Report other than `progress`, or the end of its last turn; a `dropped` Report then ends it as the close did |
| Main Session | `candidate(triggerId)` | The Eval that holds a Trigger, as its assessor sees it |
| Main Session | `candidateDelivered(evalId)` | The Eval's candidate reached the main Session: its deadline counts from now |
| Main Session | `decide(triggerId, outcome)` | Records an Eval Decision, or a direct Decision for an explicit request. Accept creates the Ticket, Mandate, Assignment, Subscriptions and acknowledgement atomically. An inferred candidate ignored from its card records `ignoredFromCard` before the supplied reason. While `followupOwners` still owns a human follow-up, only stop is allowed |
| Main Session | `attach(ticketId, triggerId, note?)` | Routes a Trigger to a Ticket it points at, whose Executor then decides it as a follow-up, and ends the Eval that holds it, whose other Triggers wait for a fresh Eval; an ended Ticket resumes under its Mandate at once unless processing is paused. A follow-up an Executor still decides is refused, as is one routed back to the Ticket that handed it back |
| Main Session | `requestStatus(ticketId)` | Asks a waiting Executor Session for its status, and answers whether it asked |
| Main Session | `note(ticketId, text)` | Gives a Ticket's Executor a fact from other work as a text Input, which grants nothing |
| Main Session, Executor | `reply(request)` | Queues a message for the Channel its purpose names: `acknowledgement`, `answer`, `result` or `attention` |
| People | `stopTicket(ticketId, reason?)` | A person's stop, which withdraws the Mandate |
| People | `retryTicket(ticketId)` | Ends the stalled Assignment of a Ticket that waits for a person after a `failed` or `blocked` Report, or whose Input delivery failed (`canRetry`), and starts a new one |
| People | `reevaluate(triggerId)` | Queues a stored Trigger for a fresh Eval |
| People | `unsubscribe(thread)` | Drops every Subscription on a Thread, and the Tickets that followed it follow it no more; each keeps deciding the follow-ups it received there |
| People | `dismiss(decisionId)` | Dismisses the problem an `unavailable` Decision shows, which the Decision records |
| Executor | `assignmentStarted(ticketId, assignmentId)` | An Assignment runs; its waiting Inputs go out |
| Executor | `inputsDelivered(ticketId, assignmentId, inputIds)` | Inputs reached the Assignment's Executor Session, where each waits for a step to take it |
| Executor | `inputsRead(ticketId, inputIds)` | The Executor Session took the messages that carry these Inputs into its history (a `user/message` Session event), from which its model has them; a step that claimed them and was cancelled or failed before does not count. Each counts as read once a Report or the end of a turn follows, also after a restart, and its Ticket's end does not let go of it; an Input delivered before reads were recorded counts as read once a Report or the end of a turn followed its delivery |
| Executor | `turnEnded(ticketId, assignmentId)` | A turn of the Executor Session ended, also after a Report, once nothing runs for it in the background or as it hands off to a person. What a step took before, it read (`inputsRead`) |
| Executor | `deliveryFailed(ticketId, assignmentId, error)` | Delivering Inputs failed; the Ticket shows it until a delivery succeeds, a new Assignment starts or the Ticket ends |
| Executor | `report(ticketId, report)` | Records a Report and its question for a person; `dropped` ends the Ticket, and `ready` completes one that follows no Thread, and ends one done with the Threads it follows as they ended |
| Executor | `markUnrelated(ticketId, thread, reason)` | Drops only that Ticket's Subscription to an attached Thread it found unrelated, and hands back, with the reason, the follow-ups there that the Ticket decides |
| Executor | `followForContext(ticketId, thread)` | Subscribes an open Ticket to a related Thread for context: its messages reach the Ticket but lend it no follow-up strength and do not resume it |
| Executor | `handback(ticketId, triggerId, reason)` | Records that the Ticket hands back a Trigger that reached it, with the reason its candidate carries, and queues it for a fresh Eval once no other Ticket decides it, if this Ticket did; it answers whether it queued it. A Ticket hands back each Trigger once and keeps its Subscription |
| Executor | `assignmentInterrupted(ticketId, assignmentId)` | An Assignment was running when the host stopped: one interrupted mid-work, or one that received an Input after its latest Report, starts again with a recovery note and the Inputs delivered to it that its Executor Session did not take, as a retry does; one that had reported since keeps its Session. The DshExecutor reports each at start (`resume`), oldest Ticket first, and queues again a launch that waits |
| Passes | `evaluateDue()` | Unless processing is paused: starts the Evals of the Threads whose queued Triggers wait, one per Thread with the Triggers queued meanwhile as one batch; queues the Triggers of an Eval past its deadline again, twice in a row, and records it `unavailable` the third time; and resumes the ended Tickets a person's message reached during a pause, if their Mandates still hold. An Eval whose candidate has not reached the main Session does not expire. While processing is paused, no Eval expires, and once it resumes each deadline moves later by the pause's length |
| Settings | `policyChanged(from, to, effects)` | Tells each live Ticket the change bears on how (`policyEffects` in `src/policy.ts`: a rule it was accepted under changed or no longer applies, its requester may no longer start work, or proactive work is no longer accepted), and restarts the Evals in progress under the new version |

The Engine keeps batching, authorization, fan-out, resume and attention lifecycle rules private. Several shared predicates make these rules consistent:

- `waitsForPerson` (`src/core/model.ts`): the latest Assignment reported `blocked` or `failed`, and no human message has arrived since. Automatic Inputs and failed launches remain held while this is true.
- `followupOwners`: the Tickets still responsible for a human follow-up received on their own Threads. A Ticket can be live or ended without a human stop and waiting to resume. Handing back the message ends that ownership.
- `settled`: a Decision resolved the request; stop, unavailable, routed and refused-stop Decisions do not count.
- `ticketStage` (`src/core/stage.ts`): implements the stage table in [003 Execution](003-execution.md).

When a Ticket ends, unread follow-ups return to Eval unless another Ticket still owns them or another disposition settled them. Acknowledged, answered and handed-back messages are excluded. For older records without acknowledgement dispositions, the outbox receipt supplies that fact. A final Report also covers messages waiting when the Assignment began, including the message that resumed it. The message that stopped a Ticket is not automatically re-evaluated.

After a change, the Engine emits an event from `DomainEvents` in `src/core/ports.ts`:

`trigger.received`, `eval.started`, `decision.recorded`, `ticket.created`, `ticket.resumed`, `ticket.ended`, `assignment.started`, `assignment.ended`, `thread.subscribed`, `thread.unsubscribed`, `trigger.requeued`, or `policy.changed`.

Runtime turns `ticket.ended`, `trigger.requeued` and `thread.unsubscribed` into notices. A human `trigger.received` delivered to Tickets becomes a follow-up relay. `pullEndNotices` sends one chat notice, using a stable id, when a Ticket ends merged or closed. Other events currently have no consumer.

### Model

`src/core/model.ts` holds the domain types, and `src/core/stage.ts` the Ticket stages. A Decision records why as `reason`, a list of `Reason`s (`src/core/reasons.ts`): each a `code` with its `values` and, for one Trigger of a batch, its `triggerId`.

The core's codes, such as `timeout`, `policyChanged`, `routed` and `startedTicket`, are `REASONS`, with the English that agents read through `reasonText`; a gate or a Source scope gives its own, such as `not_a_member`; and `said` carries words an assessor or a person wrote. The panel words each code by `reason.<code>`, and a Trigger a Source filtered records the Source's code the same way.

A Ticket keeps each fact once. It is open while it has no `ended`, which records when, by whom, why and with what outcome it ended; what it last said is its latest Assignment Report (`latestReport`); and its Executor Session is named after it (`workerSessionId` in `src/executor/dsh.ts`).

Its fields are typed: `origin`, the admissible Trigger that gave its Eval's batch its strength and the batch itself (`triggerId`, `triggerIds`); `execution`, what the Executor chose (`name`, `directory` and `assignment`); `delivery`, the last failed Input delivery (`error`, `at`), until a delivery succeeds, a new Assignment starts or the Ticket ends; and `follows`, the Threads a Source made it follow, each `{thread, own, closed?}`: `own` when the Ticket opened it, and `closed` with `at` and `outcome` once it closed. Tickets alone writes `follows`; the GitHub Source reads its pull requests with `pullsOf` and `pullOf` (`src/sources/github-pull.ts`).

An Input that carries a Trigger records whether a person wrote it, which `waitsForPerson` reads. A Thread also lists in `context` the subscribed Tickets that follow it only for context, and counts in `expired` the Evals of its queued Triggers that expired in a row; an Evaluation records its `primary` Trigger and when its candidate was `delivered`.

A Trigger's disposition records the Tickets it reached, by fan-out or attachment, a person's requeue, each Ticket that handed it back, with the reason, and each Ticket whose Executor acknowledged or answered it.

A Mandate's `basis` (`MandateBasis`) records how the gate admitted its Trigger. Revalidation reads the receiving `source`, `scope` and `row`, the listed `sender`, matched `rules`, and `via`:

| `via` | Admission basis |
| --- | --- |
| `addressed` | An allowed sender addressed the agent |
| `followup` | A message arrived on a Thread with Tickets |
| `admission` | An admission-table cell; `observation` marks an inferred candidate |
| `bot` | A listed bot produced an inferred candidate |

Trigger and Thread `meta` belong to the Source. The core does not interpret them.

### Policy

`src/policy.ts` defines settings schemas, authorization and assessment rules. `settingsPolicy(settings, scope)` returns a fresh, stateless `Policy` on each use:

- `version`, `paused` and `evalTimeoutMs` describe its current state.
- `gate(trigger, thread, tickets)` returns admission strength and basis.
- `revalidate(mandate)` checks whether an existing Mandate still holds.
- `admitsInferred(rules)` permits proactive acceptance only in auto mode with enabled matching rules.

`assessmentOutcome(assessment, settings, strength)` converts the model's assessment to an Engine outcome. It requires a judgement for every enabled rule, settled direction, a matching rule and evidence of intent. Outside auto mode, an inferred accept becomes a “would accept” record.

`policyEffects(tickets, old, now, scope)` identifies which open Tickets a change affects and how. `Engine.policyChanged` notifies only those Tickets. `policyVersion` hashes rules, accept mode and the Sources' Policy parts, including bot lists.

### Store

`Store` (`src/app/store.ts`) owns one SQLite database. Runtime acquires the directory lock before opening it, preventing a second process from migrating or writing the same state.

Its interfaces are grouped by purpose:

- **Domain repositories:** `atomic`, plus `triggers`, `threads`, `tickets` and `decisions`, each with `get`, `save` and list queries. Indexed working sets are `threads.active()`, `tickets.open()`, `tickets.active()` and `read.subscribedThreads`.
- **Read queries:** `read` serves views, tools and Source polls through methods such as `threadTriggers`, `triggerStats`, `search` and `droppedReplies`. These methods never write.
- **Source metadata:** `threads.describe` and `threads.patchMeta` update Source-owned Thread metadata.
- **Settings:** `settings`, `saveSettings`, `blockRevision` and `settingsHistory`. Settings and prompts use numbered `Versions` (`src/app/versions.ts`).
- **Outbox receipts:** `replyStatus` and `receipts`, written only by Outbox. Receipt operations are `get`, `waiting`, `behind`, `add`, `settle` and `withdraw`. `behind` checks whether an earlier message for the same Ticket and conversation is waiting with fewer than three failures. A withdrawn message settles with `channelGone` or `channelIgnored`. Read queries expose failed and dropped replies through `failingReplies`, `droppedReplies` and `droppedSince`.
- **Typed key-value records:** `get`, `set`, `delete` and `keys`, using entries from `KV`.

`afterCommit` runs an action only after the transaction commits, never after rollback. Runtime reads records in their stored shape; the schema 11 migration converts older supported records at startup.

### Effects

`Effects` (`src/app/effects.ts`) is the durable side-effect queue. A command calls `enqueue(kind, key, payload)` inside its transaction; execution begins only after commit.

Each kind/key pair has one row. Enqueuing the same waiting key replaces its payload and makes it due immediately without changing queue order. `handle(kind, run, options)` registers one handler per kind. It processes due rows oldest first, up to the concurrency limit.

Failures retry with exponential backoff. Throwing `Later` defers work without counting a failure, for example when no worker slot is available. `start` begins processing after setup, `drain` stops it during shutdown while preserving pending rows, and `pending`/`idle` expose queue state.

| Kind | Handler | Does | At once | Retry |
| --- | --- | --- | --- | --- |
| `assessment` | MasterAssessor | Steers an Eval's candidate card into the main Session's turn, then tells the Engine it was delivered, which starts the Eval's deadline | 4, none while paused | 2 s doubling to 60 s |
| `launch` | DshExecutor | Launches a pending Assignment: prepare command, Executor Session, assignment message | The free worker slots, none while paused | A passing failure of the model provider or the network runs again after 5 s doubling to 300 s, three times; any other failure, and a failed prepare command, fails its Ticket. One held by a pause or by full worker slots tries again after 5 s |
| `delivery` | DshExecutor | Hands a Ticket's waiting Inputs to its running Assignment, in order | 4, none while paused | 2 s doubling to 60 s; one that waits for a worker slot tries again after 2 s |
| `relay` | Sessions | Steers a worker's report or question, or a person's follow-up, into the main Session's turn | 1, in queue order | 2 s doubling to 60 s |
| `notice` | Sessions | Injects a notice into the main Session without waking it | 1, in queue order | 2 s doubling to 60 s |
| `reply` | Outbox | Sends a message for a Channel through its Source, after the earlier messages of its Ticket to its conversation that have not failed three times; withdrawing the message cancels it | 1, none while paused | 5 s doubling to 300 s; one whose Source is off, or behind an earlier message, tries again after 5 s |

Each kind has a health entry under its name. It reports an error once one of its effects failed three times in a row, except `delivery`, whose failures show on their Ticket instead. Relays keep their order, and so do notices; a failed one holds back the later ones of its kind.

### Sources

Sources extend the host through `SourceKind`, defined in `src/sources/kind.ts`. A kind declares its identity, title, description, configuration `schema` and `fields`, derived `facts`, and `health` entries. Optional behavior includes `scope`, a `channel` (`allowed`, `send`, `link`), `threadContext`, `find`, `policy`, `environment` and `refreshLabels`.

`SourceRegistry` (`registry.ts`) owns registered kinds and stored instances, and implements the Engine's `SourceScope`. Registration claims health entries on `HealthBoard`; duplicate claims and reserved `sync:` names are refused. A SourceContext writes only through its registration's claimed entries, so reports after unregistration do nothing.

Registry configuration methods include `kind`, `instances`, `instance`, `validate`, `validatePolicy`, `policyPart`, `channelAllowed`, `declarations`, `environments`, `find` and `scope`. `find` asks each kind that supports search.

Generic code accesses Source behavior through the registry. `send(message, commands)` calls the kind's Channel and returns `sent`, `gone` or `waiting` if the kind is not installed. `link` resolves its Channel link. `threadContext` pairs a kind's reader with its configuration, or returns nothing when the kind has no reader. Invalid stored configuration disables the instance.

Plugins receive `SourceHost`: the registry and `context(kind)`. The kind itself uses a narrower `SourceContext`, built by `sourceContextOf` in `src/app/source-context.ts`.

That context supplies deployment and commands, setup readiness (`ready`, `configured`, `problem`), configuration, `receive`, `atomic`, and typed `state`. It also exposes Thread reads and metadata writes, Ticket reads and binding/closure commands, Trigger reads, `notify` through Outbox, and `report` for declared health entries.

### DshExecutor

`DshExecutor` (`src/executor/dsh.ts`) provides one Session and directory per Ticket. `start` and `deliver` enqueue `launch` and `delivery` effects. `stop` cancels the turn through `Store.afterCommit`, so a rolled-back end does not stop the worker.

`prepare(ticket, outcome)` supplies the Engine's `prepareTicket` hook: short name, directory and `ticketExecution` assignment text. `workerSessionId(ticket.id)` derives the Session id.

`WorkerSlots` reserves capacity before a launch or a delivery that wakes an idle worker. A human message can use one slot beyond `maxWorkers`, and wakes have priority over launches. `activeCount` supplies panel load.

Transient provider and network failures get three retries. Launches use effect backoff; failed turns receive continuation messages after 15, 30 and 60 seconds. `inputMessage` renders each Input from current Ticket state, and `mandateInstructions` adds the matched-rule limits for inferred work.

`install` subscribes to Session events; `dispose` unsubscribes. A turn end normally reports waiting, except after readiness or while human action is required. Errors report failed. At startup, `resume` reports interrupted Assignments through `assignmentInterrupted` and requeues pending launches that do not wait for a person, oldest Ticket first.

### MasterAssessor

`MasterAssessor` (`src/app/assessment.ts`) lets the main Session assess proactive candidates. `request` queues an assessment effect; `release` drops cached state when its Eval ends.

Its `context`, `read` and `decide` methods serve `orchestrator_eval`, `orchestrator_eval_read` and `orchestrator_eval_decide`. They provide bounded Thread context through `SourceRegistry.threadContext`, repository context, and decision submission. A kind without a context reader supplies only the Trigger and batch.

`assessmentOutcome` converts the model's answer for `Engine.decide`. Evals checks inferred acceptance against the current Policy again.

### Settings

`Settings` (`src/app/settings.ts`) reads and writes revisioned settings blocks. `current` and `view` read them; `save(block, value, revision, origin)` validates a save; `pause(paused, origin)` changes the separate `paused` setting.

Every save declares its origin: `panel`, `tool` or `sync`. Only `panel` can change the execution environment or fields listed in `SETUP_FIELDS` (`src/deployment.ts`).

A Policy-version change calculates `policyEffects`, records which Tickets were notified, and calls `Engine.policyChanged`. `syncable` and `sync(id)` refresh a Source's Policy part. `refreshLabels(id)` refreshes display names.

### Prompts

`Prompts` (`src/app/prompts.ts`) stores configurations as `Versions`. `current`, `version` and `history` read them; `validate`, `preview` and `save(value, baseRevision, source)` check and save them. `compose` and `skills` build Session text.

`builtInParts` lists override keys, roles, default text and required template placeholders. Each override stores team `text` and a `base`: the `builtInBase` key of its original default. Saves preserve that default under `KV.prompts.builtIn`. `defaultChanged` then reports changed defaults, their old text when available, and removed parts.

Validation inherits an omitted base from the saved override, drops removed parts already present in saved data, and rejects blank text or other unknown keys. This allows the save tool to round-trip a configuration it read. `environmentSection` and `policySection` substitute template values once, using own keys only. Configurations without overrides use defaults.

### Sessions

`Sessions` (`src/app/sessions.ts`) manages DeepSeek Harness Sessions for both roles. `ensure` creates a Session with its role's model. `install` follows agent events and registers prompts, skills and tools for managed Sessions.

`prompt` delivers once per request id. `relay` and `notify` enqueue main-Session messages handled by the `relay` and `notice` effects. `src/app/notices.ts` defines their content; `delivery` checks whether a message arrived.

Each model request binds the Session to the current prompt revision. The revisions it used are stored durably: `promptVersion` identifies the active one and `mayRead` restricts which versions a worker can inspect. Registrations are tracked in one map per agent.

`status` and `promptVersion` serve prompt pages. Saves go through `Prompts.save` and notify the main Session. `modelRetry` exposes model-budget retry state.

### Glue

| Glue | Translates |
| --- | --- |
| `src/app/runtime.ts` | The composition root: builds the parts with the interfaces they use, registers the routes and the Source host, and starts and stops dsh-superagent |
| `src/app/notices.ts` | Domain events and worker reports into notices and relays for the main Session |
| `src/app/tools/main.ts`, `src/app/tools/executor.ts` | Tool arguments of the main Session and the Executor Sessions into calls of the core classes, and their results into cards |
| `src/app/http.ts`, `src/app/views/`, `src/app/api.ts` | HTTP requests into calls, and Store reads into the panel's views; `api.ts` types every route for the panel |
| `src/app/resources.ts`, `src/app/links.ts`, `src/app/cards.ts` | Resource names into reads, source messages into links, records into compact cards for models |
| `src/sources/github*.ts`, `src/sources/feishu*.ts`, `src/sources/poll.ts` | GitHub and Feishu payloads into Triggers and Thread facts, and messages into CLI calls |
| `src/deployment.ts`, `src/setup.ts`, `src/infra/` | Setup probes and problems, CLI transport, the agent's process environment |

## Dependency rules

- **Explicit, narrow dependencies.** Each class receives an interface that names what it uses, mostly as `Pick` types of other classes: `ExecutorHost`, `AssessorHost`, `SessionsHost`, `SettingsHost`, `SetupHost`, `PassesHost` and `OutboxHost` for the core classes, and `HttpHost`, `MainToolsHost`, `ExecutorToolsHost`, `ResourceHost`, `LinkHost` and `SourceContextDeps` for the glue, with the Engine as the `Pick` of the role that calls it. The Runtime passes itself only behind such an interface. A Source plugin injects the `orchestrator` service, which its type names as a `SourceHost`: the registry and `context(kind)`; its kind's code sees only its `SourceContext`.
- **What may import what.** `src/core` imports nothing outside itself apart from Node's hashing, and does no I/O. `src/sources` imports nothing from `src/app`. `src/factory` imports nothing from the rest of `src`. The panel imports only types from the host side, and the plain values of `src/admission.ts`, `src/limits.ts`, `src/setup.ts`, `src/navigation.ts`, `src/sources/host.ts`, `src/core/errors.ts`, `src/core/reasons.ts` and the filter lists of `src/app/api.ts`.
- **One writer per state.** Each kind of state has one writer, and the others read it or ask that writer.

  | State | Writer |
  | --- | --- |
  | Triggers, Threads, Decisions, Tickets, Assignments | Engine |
  | A Source's read positions, and the meta it keeps on its Threads (`label`, `url`, `facts` and its own keys) | That Source, through `SourceContext` |
  | Settings and their history | Settings |
  | Prompt versions | Prompts |
  | Effect rows | Effects |
  | Outbox receipts | The Outbox: the Engine's messages and Sources' `notify` go through its `send`, and its `reply` effects mark them |
  | A health entry | The part that claimed it on the `HealthBoard` (`src/infra/health.ts`), which refuses a second claim: `runtime` the Runtime, which Passes report through, `evals` the Runtime after each pass, `models` Sessions, each effect kind Effects, `worker` the DshExecutor, a Source kind's entries the SourceRegistry for that kind's Source, `sync:<id>` Settings |

  A Source changes a Ticket only through `SourceContext.tickets.bindThread` and `threadClosed`, which call the Engine.
- **Requests and facts.** A method that asks for something is named by an imperative verb and its object, such as `stopTicket` or `bindThread`, and may be refused; a method that records what an adapter did is named in the past tense, such as `assignmentStarted` or `deliveryFailed`. Each host receives the Engine as the role type it needs.
- **Typed fields, and Source data under the Source.** The code reads typed fields of Tickets and Mandates. A Source keeps nothing on a Ticket: which of its Threads a Ticket follows is the Ticket's `follows`, and what it keeps about a Trigger or a Thread is in their `meta`.
- **Fixed refusals.** A refusal a person or an agent can cause is a `UserError(code, values)` from `USER_ERRORS` in `src/core/errors.ts`. The management API answers a `missing` code with 404 and the others with 400, and the panel words each code in its language. Setup problems are `SetupError` codes (`src/setup.ts`) and fixed health texts `HealthCode`s (`src/sources/host.ts`), worded the same way.
### Source-specific dependencies

Some generic modules still refer directly to GitHub or Feishu:

- Outbox applies the Feishu chat word limit.
- `src/app/links.ts` resolves Feishu message links and `repliedTo`. It and Runtime read settings with `feishuSettings`.
- `src/app/resources.ts` reads the `feishu/` and `github/` originals; `src/app/cards.ts` uses `pullOf` for Ticket cards.
- Runtime sends `pullEndNotices` for merged or closed Tickets.
- Executor tools bind reported pull requests with `readPull` and `claimPull`, using the GitHub context exposed by Runtime.
- MasterAssessor reads repository files with `readRepositoryPath`.
- Sessions and Prompts register built-in skills only for GitHub and Feishu. Migration converts their schema-10 records.
- Setup probes only GitHub and Feishu account fields (`SETUP_FIELDS`). Only those Sources receive account setup problems through `SourceContext.problem`.


## Modules

| Path | Responsibility |
| --- | --- |
| `src/index.ts` | The main plugin entry: reads the machine settings, starts the Runtime, and gives it the restart that a save of a Source's account uses |
| `src/deployment.ts` | The plugin `Config` and `Machine`; `resolveDeployment` and `resolveFeishuBot` read the repository and the accounts from the Source settings, each CLI run as Executor shells run it; `SETUP_FIELDS` lists the Source fields setup reads. The code names no person, account or organization |
| `src/setup.ts` | Setup problems: `SetupError`, with a code, the place that fixes it and the English text the log, the main Session and the panel share |
| `src/policy.ts` | The Policy: the settings schemas by block, the Policy version, the gate and Mandate revalidation |
| `src/admission.ts` | The admission table's values, each cell's options and defaults, shared with the panel |
| `src/limits.ts` | The limits of the values a person sets, which the settings schemas check and the panel's fields offer |
| `src/kv.ts` | `KV`: every family of `kv` records with its key, its value's type and its owner, and the `Key` and `Family` types the Store and `SourceContext.state` take |
| `src/navigation.ts` | Opens a DeepSeek Harness Session from the panel once the host's catalog lists it |
| `src/core/model.ts` | The domain types, among them the typed Ticket and `MandateBasis`, with `threadKey`, `ticketOutcome`, `reached`, `followupOwners`, `settled`, `waitsForPerson`, `liveTicket`, `runningAssignment`, `latestAssignment` and `latestReport` |
| `src/core/ports.ts` | The ports: `Repositories`, `Policy`, `SourceScope`, `Assessor`, `Executor`, `Outbox`, and the domain events |
| `src/core/engine.ts` | The Engine, the core's entry point, and the role interfaces `EngineForSources`, `EngineForMainSession`, `EngineForPeople`, `EngineForSettings` and `EngineForExecutor` |
| `src/core/part.ts` | `EnginePart`, the base of the Engine's parts, and `EngineOptions` |
| `src/core/intake.ts` | `Intake`: Triggers from Sources, to their Tickets and, unless a person's message reached one, to Eval |
| `src/core/evals.ts` | `Evals`: the Evals of Threads and their Decisions |
| `src/core/tickets.ts` | `Tickets`: the Ticket lifecycle, the Threads a Ticket follows, Subscriptions and Inputs |
| `src/core/assignments.ts` | `Assignments`: the Executor's facts and its workers' Reports |
| `src/core/replies.ts` | `Replies`: the Engine's Channel writes |
| `src/core/stage.ts` | `ticketStage` and `canRetry`: the Ticket stages of [003 Execution](003-execution.md) |
| `src/core/errors.ts` | `UserError` and `USER_ERRORS` |
| `src/core/reasons.ts` | `Reason`, `REASONS` and `reasonText`: why the core recorded a Decision or set a Trigger aside, by code |
| `src/core/ids.ts` | `key`: ids derived from their inputs, equal for equal inputs |
| `src/core/memory.ts` | `MemoryRepositories`: the Store's repositories in memory, in the Store's order and with its nested rollback, for domain tests |
| `src/core/index.ts` | The core's exports |
| `src/app/runtime.ts` | The Runtime, the composition root, with its start and stop |
| `src/app/setup.ts` | Setup, and `setupChanged`, whether a save changes a field setup reads |
| `src/app/passes.ts` | Passes, the pass scheduler |
| `src/app/outbox.ts` | The Outbox: the Engine's `Outbox` port, the receipts and the `reply` effects that send them |
| `src/app/notices.ts` | The main Session's notices and relays: `eventNotice`, `reportRelay`, `resultRelay` and `followupRelay` |
| `src/app/store.ts` | The Store, and `Receipt`, a message of the outbox |
| `src/app/store-read.ts` | `storeReads`: the Store's read queries for the views, the tools and the Sources' polls, which never write |
| `src/app/migration.ts` | The schema 11 migration: one step from schema 10 that writes every stored record in its current shape |
| `src/app/effects.ts` | Effects |
| `src/app/versions.ts` | `Versions`: a record kept as numbered snapshots with a pointer to the current one, for the settings and the prompts |
| `src/app/cache.ts` | `TextCache`: texts kept in memory within a size, the least recently used dropped first |
| `src/app/settings.ts` | Settings |
| `src/app/settings-history.ts` | `policyHistory`: each saved settings revision with what it changed from the one before |
| `src/app/prompts.ts` | Prompts, `builtInParts`, the built-in parts a team may override, and `promptParts`, the order of a role's prompt sections |
| `src/app/context.ts` | The built-in prompt text, read from `prompts/`, and the transcript entries Sessions read |
| `src/app/skill-files.ts` | Packaged text: `promptFile`, which joins a file's one-sentence lines into paragraphs, and the bundled skills |
| `src/app/sessions.ts` | Sessions; a worker's title gets the `[worker]` label in front |
| `src/app/delivery.ts` | `AgentDelivery`: delivers a message to a DeepSeek Harness agent once per request id, also across a restored Session |
| `src/app/retry-health.ts` | `RetryHealth`: which Sessions wait on a model budget retry, for the `models` health entry |
| `src/app/role-models.ts` | Resolves the Eval and Executor models, and seeds a new Session with its role's model |
| `src/app/assessment.ts` | The MasterAssessor, the assessment schema and the window `orchestrator_eval` answers |
| `src/app/execution-environment.ts` | The execution environment: its variables, a Ticket's values, the directory root and the lines of the prompt section, which `src/app/prompts.ts` fills into its template |
| `src/app/source-context.ts` | `sourceContextOf`: each Source kind's `SourceContext` |
| `src/app/links.ts` | `sourceLink`, the page of a Trigger's message, and `candidateCard` |
| `src/app/cards.ts` | Compact cards of Triggers, Tickets, Threads and Decisions for models, the closed set of ticket card states `TICKET_STATES`, and `textPage` |
| `src/app/resources.ts` | `RESOURCES` and `readResource`: what `orchestrator_read` reads, for each role |
| `src/app/tools/tool.ts` | The `Tool` type, `readTool`, the `orchestrator_read` of both roles, and `AcknowledgementSchema` |
| `src/app/tools/main.ts` | The main Session's tools |
| `src/app/tools/executor.ts` | An Executor Session's tools |
| `src/app/http.ts` | The `/orchestrator/api` routes: the same-origin check, request limits and one status per kind of failure |
| `src/app/api.ts` | `Api`, every route with its parameters, query, body and response, and the filters of the lists; it imports only types, so the panel bundles it |
| `src/app/views/text.ts` | The two forms of a view's text: `preview`, plain text on one line, and `markdown` without HTML; `plain` and `readable` |
| `src/app/views/records.ts` | The rows the views share: Triggers, Tickets, Threads, Decisions and Channel links, and `ownersOf`, the owners of follow-ups as one request reads them |
| `src/app/views/tickets.ts` | The Ticket lists by stage, a Ticket's page, the Mandate basis facts and the Executor's load |
| `src/app/views/threads.ts` | The Thread lists, a Thread's timeline, the search and the Decision list |
| `src/app/views/sources.ts` | The Source status: each Source instance's state, its last day's counts, and what it filtered and dropped in that day |
| `src/app/views/settings.ts` | The settings page's view: each block with its revision, each Source's settings with its kind's form, and the execution environment |
| `src/app/views/overview.ts` | The overview: Tickets that need a person, problems, the last day's flow and the Executor's load |
| `src/executor/dsh.ts` | The DshExecutor, `WorkerSlots`, `ticketExecution`, `inputMessage` and `mandateInstructions` |
| `src/executor/background.ts` | A worker's background work in DeepSeek Harness, the shell jobs its Session owns (`ctx.jobs`) and its subagents (`ctx.subagents`): `runningJobs`, `untilQuiet`, `killJobs`, `collectJobs`, `stopSubagents`, `stopBackground`, `until`, and `cancelled`, the workers whose turn a stop of their subagents cancelled |
| `src/infra/commands.ts` | `Commands`, the CLI transport: `run`; `api` and `pages`, limited to the configured repository and validated; `lark` as the bot; `git`. `CliError` carries the code a command's output reports, such as a GitHub HTTP status, and a command that prints nothing fails with how it ended, never with its arguments; `validItems` skips and counts the malformed items of a list |
| `src/infra/environment.ts` | The agent's process environment: command shims, the git configuration and credential helper, `runAsWorker`, and the checks of the environment and of a Ticket's directory |
| `src/infra/paths.ts` | The package's root, where packaged files are |
| `src/infra/text.ts` | Word counts and the chat message limit, `fill` and `sameName` |
| `src/infra/health.ts` | The `HealthBoard`, every part's health entry, each claimed by its one writer |
| `src/sources/kind.ts` | The `SourceKind` protocol |
| `src/sources/registry.ts` | `SourceRegistry` |
| `src/sources/host.ts` | `SourceHost`, `SourceContext`, `Health`, `health` and the fixed health texts |
| `src/sources/poll.ts` | What GitHub and Feishu polling share: `POLL_HORIZON_MS`, `polled`, `cursorAt`, and `pollThreads`, which keeps a failure on its Thread as `pollError` |
| `src/sources/github.ts` | The GitHub kind and plugin entry, exported as `./github-watch`: a poll round of notifications, the pull requests of open Tickets with their CI, and subscribed Threads |
| `src/sources/github-trigger.ts` | GitHub comments, reviews, Issue bodies and CI changes as Triggers, and GitHub addresses |
| `src/sources/github-pull.ts` | The pull request rules: which pull requests a Ticket follows (`claimPull`, `observePull`), the closes it reports to the Engine, and `pullEndNotices`, the chat notice of a Ticket that ended merged or closed |
| `src/sources/github-channel.ts` | The GitHub Channel: comments and review thread replies, `sent` or `gone` |
| `src/sources/github-read.ts` | CI snapshots, repository reads, the `github/` resources, and `githubThreadContext`: an Issue's or pull request's conversation by page |
| `src/sources/feishu.ts` | The Feishu kind and plugin entry, exported as `./feishu-watch` |
| `src/sources/feishu-trigger.ts` | Feishu messages as Triggers, by one rule for live events, history pages and topic pages |
| `src/sources/feishu-loops.ts` | The Feishu loops: the event consumer, history recovery, chat names and polling of subscribed topics |
| `src/factory/index.ts` | The factory plugin entry, exported as `./factory`: its `Config` lists the projects, names the save branch (`review.saveBranch`, optional, a plain branch name on the factory repository's remote: Accept and "Write trend report" save only onto it, through merge requests into it, and while it is set the guideline is read from it too; unset, the guideline is read from `main` and nothing is saved; since Epic 3 moved to main it is `main`), names the token file (`tokenFile`, by default `~/.config/zees-factory/superagent-token`), says how long an approval a worker asked for is held (`approvalSeconds`, 120 by default, 1 to 600), and names four built files of the factory, each an absolute path with no default: the mask file (`maskModule`), the judge guard file (`guardModule`), the job log file (`recordsModule`) and the tier sorter file (`tierModule`; without it an ask has no gate tier and nothing is refused). It mounts the `/assess`, `/ask` and `/claim` routes and gives them a `ModelJudge` (`verdict.ts`) that asks the `JudgeSessions`, for which it needs DSH's `agents`, `sessionController`, `workspaceRegistry` and `permissionPresets`. It also mounts the review page (`review.ts`) with its review talks (`talk.ts`: talk folders under `~/.config/zees-factory/review-talks/`, the configured token file, and the propose server `lib/dist/proposeServer.js` next to the job log file), makes one `FactoryJob` (`job.ts`) for the run, gives it to the route, has `MainSessionWatch` (`mainsession.ts`) watch DSH's session events for it, and stops the job when DSH stops the plugin. It runs without the main plugin |
| `src/factory/assess.ts` | `AssessRoute`, the loopback-only `POST /assess` route with its request limits. Before it reads the body it refuses, in this order, a Host header that is not loopback or a request with an Origin (403), a caller whose address is not loopback (403), any method but POST (405), a missing or unusable token file of its own (503) and a caller that does not send the shared token in the `x-factory-token` header (401); a 200 reply carries the token back in the same header, and the token is written nowhere else. A request must name its `request_id`, `project` and `session_id` (400 otherwise). For a listed project it asks its `Judge` for the decision, and waits for it; when the judge refuses (no judge Session, no usable answer, no answer in time) it answers 503 and writes nothing. It writes each decision through `DecisionWriter` and answers with the masked line, also when the caller has given up in the meantime; after writing it tells its `AnswerLog` (the plugin's `FactoryJob`) about the decision, which cannot change the answer. The decision's `seconds` is the whole time its judge took: opening its Session, waiting behind earlier questions of the same worker session, the question and, when there was one, the repair question. `Judge` is the interface of whatever decides: `ModelJudge` in the plugin, and `StubJudge`, the fixed `ask_owner` decision that asks no model, for the factory's contract check, which runs this file with Node straight from source. Two more routes serve "ask first". `POST /ask` is for a worker, before it acts: it is admitted like `/assess` but needs no shared token and gets none back, and it posts the call it is about to make (`project`, `session_id`, `tool_name`, `tool_input`), a `description` and an optional `context` (400 when one is missing or malformed). Once the body is read and before any judge is asked, it must carry the ask key of the body's `session_id` in the `x-zees-ask-key` header: `AskKey` in `token.ts`, the lowercase hex HMAC-SHA256 of `zees-ask-v1:<session_id>` keyed with the shared token, which the factory's session-start hook puts in each worker session's environment. A missing, wrong or other session's key is refused with 401, and a missing or unusable token file with 503, so no caller can ask in another session's name. The route computes the factory's `request_key` of the raw call, masks the fields with the factory's mask (503 and no judge asked when the mask module cannot do either), has the judge decide them as an `/assess` request with a new `request_id`, writes the decision as usual and answers `{ decision, pending_until }`; an `approve` is held in `PendingApprovals`. A decision that is not an approve leaves an approval already held for the same call as it is; only a newer approve of that call replaces it. `POST /claim` is for the factory's hook, with the shared token as `/assess`: it posts `request_id`, `request_key`, `session_id` and `project` and gets `{ claimed, request_id, decision_id, project }`, the held approval's `decision_id` once, with no judge asked and nothing written. An `/assess` request may carry a text `context` too (400 when it is not text) A request may carry `tier` and `tier_rule`, the checking tier the factory's gate sorted it into by plain code (1 project direction, 2 third-party tools, 3 low risk; both `null` when unsorted); `requestOf` refuses any other shape with 400, and `/ask` never takes one from a worker. The route sorts each ask itself, before masking, with `FactoryTierModule` (`tier.ts`) on the raw call, the ask's `cwd` (an absolute path, the project when left out; it may lie outside the project, as a git worktree of it does) and its `scratchpad_dir` (an absolute path apart from the project, or `null`); `askOf` refuses any other `cwd` or `scratchpad_dir` with 400, and an ask that is unsorted or cannot be sorted is judged without a gate tier. A decision that `/assess` writes for a request drops the approval held for that request (same key, session and project), and an ask whose approve comes back after `/assess` decided the same call holds nothing (`pending_until: null`). |
| `src/factory/approvals.ts` | `PendingApprovals`, the approvals of `/ask` that wait for a `/claim`: one for each request key, replaced only by a newer approve of the same key and never taken back by a later deny, handed out once, only to the same session and project, and only for `approvalSeconds`. At most 1000 are held; expired ones are dropped first, then the oldest. A decision that `/assess` writes for a request drops the approval held for that request's key (same session and project) and makes an ask that started before it hold nothing, so the same call sent again is judged again and never allowed on the older approval; an ask, a refused request and a request for another key, session or project drop nothing. They live in memory only and are written nowhere, so a DSH restart drops them and the hook asks `/assess` as before |
| `src/factory/verdict.ts` | How the judge decides one request. `ModelJudge` opens the judge Session of the request's worker session and asks it one question; an answer that cannot be used gets one more question that says what was wrong, and a second unusable answer, a judge that cannot be opened or asked, or more than `ModelJudge.TIMEOUT_MS` (120 s) for all of it is a 503. `JudgeQuestion` writes the question: the judge's brief, the masked request on one line as data, how to judge each kind of request (a run of a file edited in the session, which the judge opens and reads; a command that inserts another command's output or passes code to an interpreter; git, gh and glab commands that run other code, call a raw API or throw away local work; an ordinary edit to a skill's or command's text; a read of a secret file, judged without opening it) and the shape of the answer. For a request whose `temp` facts the temp-folder rule is about, the question also tells the judge that rule, and for a tool whose name does not say what it does (Bash and any tool not listed in `temprule.ts`) it asks for one more field, `temp`: what the action does to each such path, `read`, `write` or `delete`; the repair question asks for it too. `JudgeAnswer` reads the answer, the first JSON object in the judge's text with `decision`, `risk`, `undo`, `reason`, `alternative`, `cites` and `reads`, and holds it to rules that plain code checks: an `ask_owner` for an action the judge did not grade hard to undo becomes a `deny`, a kept `ask_owner` says in its reason that the judge graded the action hard to undo, a `deny` without an alternative gets a fixed one and no other decision carries an alternative, empty `cites` get a fixed text, and `reads` lists only files the judge read with the `read` tool, for this request or earlier in its Session. It then applies the temp-folder rule (`TempRule`): an answer that leaves out a path the rule needs, or gives it an unknown action, is unusable and gets the repair question; an action that breaks the rule becomes a `deny` with the rule's fixed reason, alternative and `cites`, also when the judge approved it; only an `ask_owner` for an action the judge grades hard to undo is kept, and it gains the rule's reason. For Bash and for a tool the rule does not know, whether the action reads, writes or deletes a path is the judge's own word. The rule never turns a `deny` into an `approve`. `undo` is not written to the decision. `tokens` is the sum of what `judge.ts` counted for every question asked for the request: the question and, when there was one, the repair question. It takes only types from `judge.ts` For a request the factory's gate marked hard to undo (`hard_to_undo`, one of `force_push`, `remote_delete`, `delete_outside`, `publish`, `spend`), the question has one more line after the request: what the mark means, to grade the undo as hard unless it is plainly easy to take back, and that the owner may decide it, so `ask_owner` is the answer when the judge is unsure. The question names the request's checking tier and how deep to check at it, or says that the judge's risk grade sets the tier when the gate set none; the verdict's `tier` and `tier_set_by` come from `TierChoice`. |
| `src/factory/temprule.ts` | `TempRule`, the temp-folder rule for one request, as plain code. It takes the request's `temp` facts as the factory's hook sent them and works none out again. A path counts only when it is outside both the session's own temp folder (`in_session_dir`) and the allowed shared folder (`in_exception`); with no such path and no delete through a variable the rule does nothing. What the action does to a path comes from the tool's name (`Read`, `Glob`, `Grep` read; `Write`, `Edit`, `MultiEdit`, `NotebookEdit` write) or, for any other tool, from the judge's answer: no command is parsed. A write breaks the rule, and so does a delete of a path the session did not create (`created_by_session`) and any delete through a variable (`variable_delete`); a read never does. The message of a break names the session temp folder (`session_dir`) and says to keep temp files there, or says that the session has no known temp folder and to use Claude Code's scratchpad; for a delete through a variable it asks for the path written out. It takes only types from `assess.ts` |
| `src/factory/judge.ts` | The judge Sessions of the route. `JudgeSessions` keeps one DSH Session for each (project, `session_id`) pair, under an id worked out from the pair (`factory-judge-` and 16 hex digits of a SHA-256), so a Session DSH kept is found again; requests that arrive together share one open, and a failed open is tried again by the next request. It creates the Session with the `dsh-superagent-judge` preset, titles it `[judge] <project folder>` once, and on every open sets DSH's `read-only` permission preset and puts the allow list (`read`, `grep`, `glob`, `bash`) and the guard on the Session's agent once. Around each question the judge works on its own DSH Session through a `SessionShelf` (`DshSessionShelf`): it restores the Session from DSH's archive, renames it to the question's title (`ConsultOptions.title`), sends the question, and archives the Session once the turn has ended, without `stopActivity`. A failed rename or archive fails nothing, a failed restore fails the question, and a question given up while its turn runs is not archived. `FactoryGuardModule` loads the factory's built guard file (`lib/dist/judgeGuard.js`, at the `guardModule` path) when the first judge is opened and keeps one guard, so a rebuilt file needs a DSH restart; with no guard module, or one that does not load or lacks `JudgeToolGuard.forHome`, no Session is opened and the request is refused with 503. The guard refuses every tool call that could change state, that cannot be checked, or that names a file on the factory's secret list; this package holds no such list of its own. `ReadLedger` remembers the files a judge read with the `read` tool, with their modification time, change time, file number and size, and lists those that changed. `JudgeSession` gives the brief that goes before a question (on first contact, start from the request and read the project only where something is missing or a claim must be checked; then only the changed files), `consult`, which sends a message and returns the judge's last answer with the files it read with the `read` tool for that question and the tokens the answer used (`TokenTally` of `usage.ts` on the events the Session recorded between the question and the end of its turn, so the reads a first question needs count), `ask`, which returns the answer's text alone, and `readPath`, which says whether the judge ever read a file. Stories 2.22 and 2.25: when the guard file also exports `JudgeToolGuard.forJudge` and `DocumentationQuery`, the judge's agent gets the `docs_lookup` tool (`docs.ts`), and when it also exports `HelperCommand`, the `ask_helper` tool (`helpers.ts`); both are registered on the agent itself, the allow list stays the four read tools, and both are checked by the judge variant. `JudgeSession` holds each question's helper budget (at most 3 helpers, started in the first 10 seconds, each stopped by 20 seconds after the question and when the question is answered) and the files its Claude helpers read, which are returned with the answer as helper reads. Every path a Claude helper read is checked with the judge variant first; one on the secret list drops the helper's answer and reads. An old guard file gives the judge only the four read tools, and one without `HelperCommand` gives it no helpers. Each question carries the gate's tier (`ConsultOptions.tier`); at a gate-set tier 3, `ask_helper` and `docs_lookup` are refused with a message that names tier 3. |
| `src/factory/docs.ts` | The judge's `docs_lookup` tool. `DocsLookup` asks DeepWiki (`ask_wiki_question`) or Context7 (`resolve-library-id`, then `query-docs`) over MCP's streamable HTTP, without a key, and sends only the bodies the factory's `DocumentationQuery` built from the tool or library name and the general question (the guard refuses any other lookup before it runs). It reads JSON or `text/event-stream` answers, caps the text at 6000 characters, gives up after 15 seconds, and turns any failure into a tool result that says the lookup failed without repeating the error's text. |
| `src/factory/helpers.ts` | The judge's helpers (story 2.25). `HelperRunner` runs one `ask_helper` call with the command lines and prompts of the factory's `HelperCommand` (in `lib/dist/judgeGuard.js`): a Claude helper (`claude -p --restricted`, Read, Grep and Glob only, deny rules for the factory's secret list) in the judged project, or a Codex helper (`codex exec`, read-only sandbox, every MCP server turned off by name, no shell or file tool) on the judge's text only, in a fresh empty folder that is removed. It reads Claude's JSON events (each Read, Grep and Glob path, then the result) and Codex's `agent_message` items, keeps at most 1 MiB of output and 6000 characters of answer, and kills the helper's process group with SIGKILL at its deadline (15 seconds from its start, or the question's, whichever is earlier). A failed, late, unreadable or secret-reading helper gives a "no evidence" text and no reads. `NodeSpawner` starts each process as its own process group. |
| `src/factory/decisions.ts` | How a decision reaches a listed project's `.factory/decisions.jsonl`. `DecisionWriter` masks the line, then appends it; `FactoryMaskModule` loads the factory's built mask file (`lib/dist/decisionMask.js`, at the `maskModule` path) on the first decision and builds one masker for each project, both kept for as long as the process runs, so a rebuilt mask file needs a DSH restart; `DecisionsFile` appends a line and never creates the folder. With no mask module, one that does not load or lacks `DecisionMask.forProject`, or a masker that throws, the request is refused with 503 and nothing is written. The file imports only Node's own modules, so the factory's contract test runs it with Node from source. For `/ask`, the same loaded file gives the factory's key of a request (`DecisionMask.requestKey`) and masks a request's fields (the masker's `maskRequest`); a mask file from a factory without them makes `/ask` answer 503. It also holds the `Decision` types and `AssessRefusal` Every decision carries `tier` (1, 2 or 3) and `tier_set_by` (`gate` or `judge`); `TierChoice` works them out from the gate's tier and the judge's risk grade (high 1, medium 2, low 3), the lower number winning, so a judge never lowers a gate tier. |
| `src/factory/tier.ts` | `FactoryTierModule`, the factory's own tier sorter for `/ask`: it loads the factory's built file (`lib/dist/gateTier.js`, at the `tierModule` path) on the first ask, builds one `GateTierSorter` and calls its `sort({ toolName, toolInput, cwd, scratchpadDir })`, the call the factory's hook makes for the real call. It returns `{ tier, tier_rule }` or `null`, and never throws: no path, a path that is not absolute, a file that does not load, a sorter that fails and a result in another shape or with an empty rule name all give `null`. |
| `src/factory/token.ts` | `SharedTokenFile`, the token the route shares with the factory: it reads the file on every request, counts it as no token unless it is a regular file (not a symlink) that only its owner can use and that holds one token of at least 32 characters from `A-Z a-z 0-9 _ -`, and compares two tokens in constant time (SHA-256 of each, then `timingSafeEqual`). It mirrors the factory's own class and never creates the file. `AskKey` beside it computes a worker session's ask key for `/ask` (`compute(token, session_id)`, HMAC-SHA256 of `zees-ask-v1:<session_id>` keyed with the trimmed token, lowercase hex; header `x-zees-ask-key`), mirroring the factory's `lib/askKey` |
| `src/factory/job.ts` | `FactoryJob`, the job of one run of the plugin and the one caller of `JobRecorder` in it: it holds the `job_id` and writes `job_start` once, at the first sign of work or at stop (DSH opens its sessions only after it starts, so the main session's id is known only then), then each line in the order it was asked for through one promise chain, then `job_stop`. `job_start`, `job_stop` and the message lines go to the folder DSH was started in when it is a listed project; a permission answer goes to its own project. It also writes the loop runner's lines: the agreed batch, each command it ran and each tab it opened (with the Orca handle as the summary), and tells the runner the home project. The calls for a steered session and a technical fork's answer are ready for later stories. It never rejects; a refused line is one warning. It imports only Node's own modules and `records.ts` |
| `src/factory/loop.ts` | The loop runner (the factory's AD-12): `LoopTable` loads the factory's built files beside the job log's built file: the fixed command table `lib/dist/loopCommands.js`, the readiness check `loopReady.js` and the pause classification `loopWatch.js`. `LoopRunner` records the batch the owner agreed once each epic shows stories (`tickets.py status <epic>`; an epic without any needs planning first), and starts `bmad-loop run --epic <epic>` for an epic on it only in a ready project (Orca lists it, `.bmad-loop/` exists, Claude Code's sandbox is off, every loop profile keeps permission prompts on, `bmad-loop validate` passes) and only while `bmad-loop list` shows no live run there; it reads the dry-run plan first, opens the run in a new Orca tab of the job's home project, learns the run's id from `bmad-loop list` and opens `bmad-loop attach <run>` in a second tab. `finish` reads `bmad-loop status`, and once it shows the run finished runs `bmad-loop cleanup`, closes that run's tabs by handle and starts the next epic of the batch; `stop` ends the batch (`batch_stopped`) and leaves a live run running. One-shot rows run through `ExecFileRunner` in the project's folder, tabs through `orca terminal create`, never a shell of its own; it closes only the tabs it opened and writes `batch_agreed`, `batch_stopped`, `loop_command` and `session_start` through `FactoryJob`. `LoopTools` gives every agent but a judge `agree_batch`, `start_loop`, `finish_loop` and `stop_batch`, which answer only in the main session. The model names only epics |
| `src/factory/loopwatch.ts` | The loop watcher (the factory's AD-12, story 8.5): every `loop.poll_seconds` (read through the factory's `lib/dist/loopReady.js`, `LoopPollSetting`) it has the runner look at the open run (`LoopRunner.look`: `status`, `confirm --list`, `decisions --list`, the run's `ATTENTION` file and resolve markers, classified by `lib/dist/loopWatch.js`; these reads are not job log lines). New pauses since the last look make one message: a `message_in` line from `bmad-loop` and the same text steered into the session the batch was agreed in (`DshSessionDelivery`: `resolveAgent`, then `steer` with the source kind `dsh-superagent-factory`). A finished run it closes through `finish`, which starts the next epic. At start it has the runner `restore` the batch (its `batch_agreed` line carries the session), the open run and its tabs from the job log and `bmad-loop list`, adopts the batch's session as the main one, and counts the pauses its last message named as told |
| `src/factory/guideline.ts` | `GuidelineSection`: the owner's current decision guideline as one DSH system prompt section (`factory-guideline`) of every agent DSH creates, the main session and each judge thread. The version is read when the agent is created and kept for its session for the rest of the run; a session created later gets the version current then. It gives `FactoryJob` the version for `job_start` (`v<N>`). Without a version it adds nothing and warns once |
| `src/factory/mainsession.ts` | `MainSessionWatch`: from DSH's `session/event`, the main session is the first top-level session, not a judge (`JudgeSessions.PREFIX`), that the owner writes in, or after a restart the session the running batch was agreed in (`adopt`, called by the loop watcher). Each owner message and subagent report into it is a `message_in`, and each turn's last assistant text is a `message_out` when the turn ends; the other sessions and injected context are left out |
| `src/factory/records.ts` | The job log and the owner's comments. `JobRecorder` masks a job log line and appends it to a listed project's `.factory/actions.jsonl`; its `record` builds a line from what the caller knows (`lineOf`, the one place that names the fields); its `start` begins a job (one `job_start` line with a new `step_id` and the `job_id` and main session id it is given, else a new random `job_id`) when the folder DSH was started in is a listed project that has its `.factory` folder, and otherwise writes nothing, gives one warning and never throws. `ReviewWriter` masks the owner's comment on a whole job and appends it to `.factory/reviews.jsonl`. `FactoryRecordsModule` loads the factory's built job log file (`lib/dist/jobLog.js`, at the `recordsModule` path) on first use and gives one masker for each project and four readers, `JobLogReader` for one project's lines, `JobsReader` for the listed projects' jobs, `StepDetailReader` for one step's detail and `GuidelineReader` for the decision guideline's versions in the factory repository, all kept for as long as the process runs; any failure is a `RecordsRefusal` with status 503. `FactoryRecordFile` appends to one of the two files, never creates `.factory` and refuses a symlink at the folder or the file (409). It imports only Node's own modules, so the factory's contract test runs it from source |
| `src/factory/talk.ts` | The review talk, a Claude Code session in Orca in which the owner and Claude talk one job through and can propose a guideline change. `ReviewTalks.start` prepares a job's talk folder (`TalkFolder`, `~/.config/zees-factory/review-talks/<project>-job-<n>-<short hash>/`, outside every repository), writes the whole opening message into it as `opening.md` (`TalkOpening`: the title line `Review talk · <project> job <n>`, the folder guard, what the talk is for, the lookup rule, the job, the comments and the guideline, with no length cut) and opens it in Orca (`OrcaLauncher`): `orca repo add --path <folder> --kind git`, skipped when `orca repo list --json` lists the folder, then `orca agent launch --agent claude --worktree path:<folder> --surface terminal --focus --prompt <title>. Read opening.md in this folder and follow it.`, each run as a program with plain arguments, never a shell. It refuses a job with no comment (409), a start with no `orca` found (503), one it cannot prepare (503: no mask, no `maskText`, a mask that changes a pinned file, no propose server, a folder that cannot be written) and a failed Orca step (503, naming the step; `talk.json` is removed, the other files stay), and a job whose talk was started opens nothing unless `fresh`. The folder holds the pinned `.claude/settings.json` (`TalkFolder.SETTINGS`, deny rules for `Write`, `Edit`, `NotebookEdit` and `Bash` only) and `.mcp.json` (`TalkFolder.mcpOf`, the one propose server started with the Node that runs DSH, the address and the token file's path, the home folder written as `${HOME}`), and `job.md`, `comments.md`, `guideline.md` (`TalkTexts`), `opening.md` and `talk.json`, the only state; every file passes through the factory's mask (`RecordsMasker.maskText`) first, and nothing is written when one cannot be masked. `GuidelineProposals` keeps the newest proposal per job in memory. It writes no record |
| `src/factory/save.ts` | The decision guideline in the factory repository (AD-18), read from its remote's `main`, or from the save branch the `review.saveBranch` setting names while it is set. `FactoryRemote` reads `guideline/` from the repository's copy of one branch of the remote, `main` or the save branch (`refs/remotes/origin/<branch>`, through `git ls-tree` and `git cat-file`), never from a checkout, and fetches it; `RemoteGuidelineRecords` is the records module with that read in place of the checkout's (a factory folder that is not a git repository is read as a folder). `FactoryRepoSave` is the save path, for any files in `guideline/`: fetch, a worktree of its own detached at the remote's branch under the system's temporary folder, write (never over a file), commit with the owner's git identity, push a new branch, `glab mr create --remove-source-branch=false`, `glab mr merge --auto-merge=false --sha <commit>`, remove the worktree; a failed step stops it and is named, one save at a time. `GuidelineSaver` is the page's Accept, busy from its first step: it refuses when the save branch moved past the version the page showed the proposal against, else writes the next version `v<N+1>.md` with front matter `version`, `date`, `from_job`, `from_version`, masked with the project's `maskText`. `GlabProgram.find` looks up glab: the `review.glab` setting, then `PATH`, then `/opt/homebrew/bin/glab`. git and glab run only through an `OrcaRunner` With the trend reports of `trends.ts` (`TrendReports`), Accept also writes the trend report of the version it replaces and saves it in the same commit, and `GuidelineSaver.report` saves the current version's report asked for on the page by the same branch and merge request route; `FactoryRemote.read` reads the reports (`v<N>-trends.md`) with the versions. **The save branch.** Accept and "Write trend report" save only onto the branch `review.saveBranch` names, on the factory repository's remote (the factory found through `ZEES_FACTORY_DIR` and its `origin`, as for reads); since Epic 3 moved to main it is `main`, so each save merges into `main` through its own merge request (AD-18). The trial branch and its guard (`TrialBranchGuard`) used while Epic 3 was built were removed at the move. `RemoteGuidelineRecords.factoryRemote()` is a `FactoryRemote` on that branch (`main` while it is unset), and every save step uses it: the fetch (`+refs/heads/<branch>:refs/remotes/origin/<branch>`), the commit the worktree is made from, the "moved past the version shown" check, the next version number, the merge request's `--target-branch` and the merge. The pushed branch keeps its `zees-factory/guideline-v<N>-<stamp>` or `zees-factory/trends-v<N>-<stamp>` name, and `FactoryRepoSave` refuses a new branch named like the save branch itself. Unset is the default: `GuidelineSaver.accept` and `GuidelineSaver.report` refuse first of all, before the mask, the fetch and `FactoryRepoSave.refusal()`, with "Not saved: no save branch is set (review.saveBranch)", and nothing runs (no fetch, worktree, git, glab or trend report thread). The name must be plain (`SaveBranchName`: letters, digits, `.`, `_`, `-`, `/`, no `..`, no `:` or other refspec character, not starting with `refs/`, `heads/`, `remotes/` or `tags/`, and not `zees-factory` or under it); the setting's schema refuses any other, and `RemoteGuidelineRecords` throws on one. One setting decides both where the guideline is saved and where it is read: while it is set, `RemoteGuidelineRecords.guidelineReader()` and `factoryRemote()` read the save branch, so every session's starting guideline, the review page's versions, the trend report's input and the start-up fetch all come from it, and a session started after an Accept gets the new version. While it is unset, reads come from `main` as before. The page's "Saving" notice names the factory's save branch. The trend report's input follows from that: its version texts come from the save branch as read right after the save's fetch (the same read that numbers the version), and its jobs are the job log's jobs whose `guideline_version` is that version; since sessions read their guideline from the save branch while the setting is set, those version numbers are the save branch's, so the report matches what is saved. Both glab calls get `--repo` with the push remote's address (user name and password taken out), and glab runs without its host or project variables (`GITLAB_HOST`, `GITLAB_URI`, `GL_HOST`, `GITLAB_API_HOST`, `GITLAB_REPO`, `GL_REPO`), so glab is told the project the commit was pushed to. |
| `src/factory/trends.ts` | Trend reports (AD-18): one per guideline version, the super agent's own review of its actions under that version. `TrendReportFile` writes and reads `guideline/v<N>-trends.md` (front matter `version`, `date`, `jobs`, `compared_with`, `written`); `TrendPrompt` builds the one question from the masked records: the version, the version before it, and each job whose `job_start` named it, with its steps and the owner's comments; `TrendWriter` asks a fresh read-only judge Session (`JudgeSessions`), which DSH gives the current guideline like every thread, and puts the fork's own title, the line naming the version before it and the `Spent:` and `Providers:` lines around the answer. The model only answers; it starts nothing. The thread is titled `[trend] <project folder> · guideline v<N>` and archived after its answer. |
| `src/factory/titles.ts` | `SessionTitle`, the one place that builds the title of every DSH Session the factory makes, by plain code and with no model call: `[judge] <project folder> · <what is judged>` from the masked request (its command, else its tool and file, else its reason, else `request`; the first 8 words, at most 60 characters, `…` when cut), `[judge] <project folder>` for a judge not asked yet, `[trend] <project folder> · guideline v<N>` for a trend report thread, and `[worker] <ticket title>` for a worker of the old runtime (`src/app/sessions.ts`). Only the project folder's name is shown; the project's full path is taken out of the text |
| `src/factory/diff.ts` | `TextDiff`, the proposal view's before → after: two texts in, each side's lines out, marked kept, removed or added, by the longest common run of lines; a pair too large for its table is shown wholly removed and added. No dependency |
| `src/factory/review.ts` | The owner's review page. `ReviewRoute` serves `GET /review`: left, the listed projects and the picked project's jobs, newest first ("Job N", its day and times, its duration or "ended without a stop", its steps and comments), then "Outside a job" when the project has answers that fell in no job; in the middle, the picked job's timeline (its job log lines and the fixed checks' automatic answers in time order, an automatic answer dimmed, named "automatic yes" or "automatic no", with what was asked and no comment field), above it the job's comments together ("Comments": the whole job's, then each step's in timeline order, each once with its newest text and a link to its step), and under each row the owner's comment on that step (the whole job's under "Job stopped"), or the answers outside a job, or "No job yet…"; each timeline row is a link that picks its step, and on the right the picked step's detail: what was asked, why, what it looked at, what happened next and the cost, each under its label, with "Not recorded" for a part no record holds, then the always-open comment field: the picked step's comment, or the whole job's when no step, "Job started" or "Job stopped" is picked, and none for an automatic answer. `JobComments` keeps a job's newest comment line for the whole job and for each step (`?project=<path>`, `&job=<id>`, `&step=<id>`, 404 for a step the job does not hold, `&outside=1`; the first project and its newest job by default). It groups and copies nothing itself: the factory's `JobsReader` builds the jobs and its `StepDetailReader` reads a step's detail through the step's pointers. `POST /review/comment` (`{ project, job_id, step_id?, comment }`, at most 64 KiB; a changed comment is one more line; 400 for an empty comment and for an automatic answer or the job's start or stop row as `step_id`, 404 for an unknown job or a step not in it, 413 over the limit; the page's only address that writes, and only comment lines), on a web server bound to 127.0.0.1 only. `ReviewAccess` refuses with 403, on every request and before anything is read, a Host header that is not loopback, an Origin that is not the page's own (a request other than GET must carry it) and a caller whose address is not loopback. The page has no sign-in of its own: `ReviewSignIn` asks DSH's connection service (`ctx.connection.admit`, handed over by the plugin while DSH has the service) to let each browser request in, with DSH's own Host and Origin checks and its `SameSite=Strict`, `HttpOnly` sign-in cookie, the one DSH's chat window uses. A browser not signed in to DSH, or a page opened from a link on another site (which DSH refuses and which carries no `SameSite=Strict` cookie), gets 401 and only the line "Open dsh first, then use its Review link."; a throwing or unknown answer of the service is 503; without the connection service every browser request gets 503 with a plain line, and there is no fallback. `ReviewPage` builds the HTML, escaping every text: the comment field has no button and a small script saves it when the owner leaves the field or pauses typing for a second ("Saving…", "Saved", or that it was not saved and the text is kept); the style names only DSH's design tokens, and a content security policy with a one-time nonce lets the page load nothing else. A second tab, `GET /review?tab=guideline` (and `&version=N`), lists the decision guideline's versions newest first, each with its date and the job whose review led to it, and shows the picked one's text (the current one by default); it says when there is no version yet or the factory repository was not found, answers 404 for a version that does not exist, and has no control. A job's header has "Start review talk": `POST /review/talk` (`{ project, job_id, fresh? }`, signed in to DSH) has `ReviewTalks` prepare the talk and opens it in Orca and answers the notice ("Review talk opened in Orca…"), or for a talk started before the notice that names it with "Start a fresh talk instead"; the page's script shows the notice without leaving the page, and a job whose talk was started shows that notice under its header. `POST /review/proposal` (`{ job_id, text }`) takes no sign-in: `ReviewAccess.admitTool` admits, as `/assess` does, only a loopback caller with no Origin that sends the shared token, and the 200 answer sends the token back; it keeps the text as the newest proposal of a listed job whose talk was started (400 for a bad body or a text equal to the current version, 404 for an unknown job, 409 for a job with no talk, 413 over 64 KiB). `GET /review/proposal` (signed in to DSH) says what waits; the page asks every 5 seconds and when its window gets focus, and shows "A guideline change is waiting for your answer" on both tabs. The Guideline tab lists waiting proposals above the versions and shows one (`&proposal=1&project=…&job=…`) whole, current version left and proposal right, removed lines as `<del>` and added lines as `<ins>` (`TextDiff`), under "Accept as v<N>", "Reject" and "Nothing is saved until you accept." `POST /review/answer` (signed in to DSH, with an Origin; `{ project, job_id, ts, answer }`) answers the proposal the page showed: Reject drops it and saves nothing; Accept saves it through `GuidelineSaver` (`save.ts`) and sends the page to the new version, and a failed save keeps the proposal and answers 503 with the step that failed and the merge request's address. 409 when a newer proposal replaced the one shown or a save runs; without a saver, Accept is refused |
| `src/factory/environments.ts` | The owner's Test environments page. `EnvironmentsRoute` serves `GET /environments`, `GET /environments/part` (the content its script swaps in every 5 seconds, keeping focus and scroll; `?env=<id>` for the selected environment; "not refreshing" when a refresh fails) and `POST /environments/close` (`{ env_id }`), all protected exactly as `/review` (`ReviewAccess`, `ReviewSignIn`). `EnvironmentsLedger` reads the test environment ledger through the factory's built contract `lib/dist/environments.js` beside the configured `recordsModule` (its `StateFolder` says where, its `Ledger.check` refuses a wrong shape); `EnvironmentsLogs` reads the tail of each project's `.factory/environments.jsonl` (the ledger's projects plus the configured `projects`), each line checked with the contract's `EnvironmentLog.checkLine`. Close is the page's one write: `EnvironmentsCloser` sends the contract's `close` request with the shared token (`token.ts`) to that project's manager over its unix socket, and the manager closes the environment whatever its holders; the page runs no container command. `EnvironmentsView` turns a ledger and a moment into the four figures, the memory bar's four parts (macOS and other apps, held for environments, free for new, always kept free, the last hatched), the running rows newest first (each with Close) and the waiting line with why each request waits; `EnvironmentsPanel` gives the detail panel: a selected environment's facts, log and up to five earlier environments of the same worktree and app, or the recent activity and today's totals; `EnvironmentsPage` writes the HTML with DSH's design tokens. |
| `src/factory/usage.ts` | `TokenTally`, the token count of one answer of a judge, from a slice of its Session's events. It counts as DSH's token meter does: only `assistant/message` and `assistant/attempt` events give a usage sample (a message's `usage`, else the last `usage` chunk of the stream); one sample is its input, output, cache-read and cache-write tokens, and `totalTokens` is not used; a sample for the same turn and step as the one before replaces it, unless an `llm/retry-started` event for that turn and step came between them, and then it adds. The result is a whole number of 0 or more |
| `src/sources/feishu-channel.ts` | The Feishu Channel: topic replies, `sent` or `gone` |
| `src/sources/feishu-read.ts` | The `feishu/` reads of a Trigger's message, its root, parent and topic, and `feishuThreadContext`, which gives them to assessments with their images |
| `src/sources/admission-context.ts` | The bounded window an assessment starts from: the first pages of a Trigger's Thread, read through its kind, and the messages around the Trigger |
| `src/sources/feishu-image.ts` | Reads a Feishu message's image as an attachment for the assessing Session |
| `src/client/index.tsx` | The client plugin entry: the sidebar entry, the main panel and the page in DeepSeek Harness's Plugin Manager |
| `src/client/app.tsx` | The panel: header, search, glossary, tabs and the page of the current route |
| `src/client/provider.tsx` | What every page reads from its host: copy, calls, navigation, notices, the state poll, and `restart`, which reads the state quickly while dsh-superagent restarts |
| `src/client/api.ts` | Calls and polls of the management API, typed by `src/app/api.ts`, and the Decision filters of the Eval status |
| `src/client/route.ts` | The tabs, the settings groups, the typed routes that `parseRoute` reads, and the route memory with the settings group opened last |
| `src/client/overview.tsx` | The overview |
| `src/client/source.tsx`, `trigger.tsx`, `eval.tsx`, `execution.tsx` | One file per stage: its status, and its settings where it has some |
| `src/client/thread.tsx`, `ticket.tsx` | The record pages: a Thread with its timeline, and a Ticket with its authorization, Inputs and Assignments |
| `src/client/settings.tsx` | The Settings tab: the group navigation and the group on screen |
| `src/client/settings-kit.tsx` | The building blocks of settings blocks: the settings the stage groups share, `useBlockDraft`, the fields, among them a Source kind's, and the history of saves |
| `src/client/prompts.tsx` | The Prompts settings: the page owns the view it read and its editor the draft, and the Edit, Full prompt and History tabs render from them; a built-in part's editor shows a changed default and keeps or drops the override |
| `src/client/prompt-config.ts` | The prompt configuration by section, by the team sections, skill names, built-in parts (`part/<key>`, with `withOverride`) and part headings the prompt views give, and the line diff of the full prompt, as pure functions |
| `src/client/deployment.tsx` | The Deployment settings, also shown in DeepSeek Harness's Plugin Manager |
| `src/client/draft.tsx` | Settings drafts: `draftReducer`, their states and their merge with a newer saved revision, `saveBarText`, the save bar's line, and the save bar |
| `src/client/controls.tsx` | Local copies of DeepSeek Harness's controls, which follow its markup, keyboard behaviour and design tokens, since the bundle does not import `@deepseek-ai/dsh-client-ui-primitives`; they read no context |
| `src/client/widgets.tsx` | The small components the pages share, which read the panel's context: sections, page heads, load states, times, links, confirmed actions, the setup check and Markdown |
| `src/client/rows.tsx` | The rows the pages share: a Ticket, a Thread and a Decision, a Thread's chip, and the folding of runs of automated messages |
| `src/client/markdown.ts` | The Markdown subset of reports and questions, and the bare addresses in messages, as blocks and inline parts |
| `src/client/text.ts` | Copy by key and the wording of domain values, reasons, senders and times |
| `src/client/marks.ts` | The marks of the states the views classify: a Ticket's or a Thread's stage, a Source's state and a Decision's outcome, each as a dot, an icon, a tone and a label |
| `src/client/locales.ts` | All copy in both languages, and the glossary of [001 Domain model](001-domain.md) |
| `src/client/client.css`, `css.d.ts` | The panel's stylesheet, loaded as text |
| `packages/review-link/src/index.ts` | The node half of the `dsh-superagent-review-link` package: an empty plugin, so the package has a row of its own in DSH's plugin list |
| `packages/review-link/src/client.tsx` | Its browser half: the "Review" and "Test environments" links at the foot of DSH's sidebar, beside Settings (slot `sidebar.footer.action`), a plain link to the factory's review page `/review` in the same tab: the word when the sidebar is wide, an icon named by it on the rail |

`src/sources/github.ts` and `src/sources/feishu.ts` are also the entries of the two Source plugins, built by `tsdown.config.ts` and exported in `package.json` as `./github-watch` and `./feishu-watch`. `src/factory/index.ts` is the entry of the factory plugin, exported as `./factory`. The bundle's `cordis.patch.yml` inserts the four plugins, with Feishu and the factory disabled, and the factory's judge preset (`dsh-superagent-judge-preset`), disabled too; `examples/factory-profile.cordis.patch.yml` is a profile that runs the factory plugin alone, with the judge preset turned on.

The "Review" link is a package of its own, `dsh-superagent-review-link` in `packages/review-link`, because DSH serves a plugin's browser part only for an enabled plugin row named by its bare package name (`@deepseek-ai/dsh-client-modules`, the same rule in 0.2.1 and 0.2.3): a row named by a subpath such as `dsh-superagent/factory` gets none, and the factory's profile turns the `dsh-superagent` row off. The package follows DSH's one-package-one-plugin pattern: an empty node half, a `./client` export declared by `dsh.client` (platform `web`), and a bundle layer (`packages/review-link/cordis.patch.yml`) that inserts its one row, `dsh-superagent-review-link`. The fork has no pnpm workspace: the package has no dependencies of its own, `tsdown.config.ts` and `tsconfig.json` at the root build and check it with the root's, its `lib/` is built by the root's `pnpm build`, and a profile links it with `dsh plugin --profile <name> add "link:<fork>/packages/review-link"`; the factory's example profile turns its row on.

## Tests

| Test | Covers |
| --- | --- |
| `tests/core-engine.spec.ts` | Domain rules on in-memory repositories: receiving, Eval, fan-out, resume and stop, interrupted Assignments, the pause, Policy changes, reports and outcomes, attaching, replies, failed deliveries and dismissed problems |
| `tests/stage.spec.ts` | The Ticket stages, row by row |
| `tests/policy.spec.ts` | Source scope, the gate, the admission table, Mandate revalidation, the Policy version, settings migrations and assessment outcomes |
| `tests/registry.spec.ts` | `SourceRegistry`: instances, validation, Policy parts, Channels and Thread context |
| `tests/sources.spec.ts` | The Feishu and GitHub Sources on a `SourceContext`: translation, polls and read positions, the pull request rules, health |
| `tests/commands.spec.ts` | CLI calls as the deployment's accounts, the Channels' answers, and repository-scoped GitHub calls |
| `tests/feishu-read.spec.ts`, `tests/github-read.spec.ts` | Feishu and GitHub reads |
| `tests/admission-context.spec.ts`, `tests/feishu-image.spec.ts` | The Thread window of assessments, and Feishu image reads |
| `tests/assessment.spec.ts` | What the MasterAssessor keeps per Eval, and when it lets go |
| `tests/background.spec.ts` | Waiting for a worker's shell jobs and subagents: an end that woke it, and a host that stops |
| `tests/bundle-patch.spec.ts` | The bundle's patch, read as DeepSeek Harness reads it, and the agent preset of Executor Sessions it defines |
| `tests/effects.spec.ts` | The effect queue: coalescing, limits, retries with backoff, health and shutdown |
| `tests/passes.spec.ts` | Passes: one at a time, the ones asked for during a pass run as one after it, and the runtime health a failed pass reports |
| `tests/outbox.spec.ts` | The Outbox on a running Runtime: messages wait while processing is paused or their Source is not installed |
| `tests/cache.spec.ts` | `TextCache` |
| `tests/queue.spec.ts` | The Runtime's work through the effect queue, and what earlier versions stored |
| `tests/followups.spec.ts` | A person's follow-up on a Ticket's Thread: its notice to the main Session, the tools that act on it, what a burst costs; a worker's hand-back and context follow, and the main Session's note |
| `tests/health.spec.ts` | One health entry per part, each cleared by its own next success |
| `tests/delivery.spec.ts` | `AgentDelivery` |
| `tests/retry-health.spec.ts`, `tests/role-models.spec.ts` | Model budget retries, and the models of the two roles |
| `tests/runtime.spec.ts` | The whole application on a simulated DeepSeek Harness host, through tools and HTTP |
| `tests/tools.spec.ts` | The Sessions' tools: what `orchestrator_read` reads for each role, and the shapes and checks of the other main Session tools |
| `tests/runtime-concurrency.spec.ts` | Work that overlaps: Triggers during a pass, Tickets that change during deliveries and launches |
| `tests/http.spec.ts` | The same-origin and loopback checks, the status of each kind of failure, the body limit, path parameters and queries |
| `tests/factory-assess.spec.ts` | The factory's `/assess`, `/ask` and `/claim` routes on a temporary project. For "ask first": an ask without the shared token but with its session's ask key is keyed and masked with the mask module, judged and written once, its approve is claimed once with the shared token, and nothing is held or handed out for a deny, another key, session or project, or after the expiry; an ask is refused with 401 before any judge when its ask key is missing, wrong or another session's (and an approval held for another session stays claimable), with 503 when the route has no token file, and with 503 before any judge when the mask module cannot key or mask a request; a later deny of the same call leaves its held approval claimable; the ask key matches the pinned test vector. For `/assess`: the decision line it answers and appends with the shared token in the reply's header, and each refusal, which writes nothing: no working mask module, no token or a wrong one, an unusable token file, a caller that is not on loopback, a request without a `session_id`, and the refused upload that is thrown away. Also the judge Sessions over real HTTP, asked by `ModelJudge`: two requests with one `session_id` reach one Session, another `session_id` gets its own, each request is one question to its judge, and without a guard module the route answers 503 Also: a malformed `tier` or `tier_rule` gets 400 and writes nothing, the stub's decision records the gate's tier, and an ask's tier is not taken. For the tier of an ask: a stand-in tier module sorts it on the raw call and the ask's folders and the decision records the gate's tier, the judge can raise it, an unsorted ask or an unusable tier module leaves the tier to the judge with no 503, and a `cwd` that is not an absolute path or a `scratchpad_dir` that touches the project gets 400, a `cwd` outside the project (a worktree) is taken and handed to the sorter, and the plugin's `tierModule` setting reaches the route before any judge is asked. |
| `tests/factory-tier.spec.ts` | `FactoryTierModule` with stand-in tier files in a temporary folder: the call it hands the sorter, one sorter built and kept, `null` for every module or result it cannot use, and a missing file tried again; with `ZEES_FACTORY_DIR`, the factory's real built sorter on a planning edit, a project check and a delete. |
| `tests/factory-approvals.spec.ts` | `PendingApprovals`: an approval is handed out once and only to the same key, session and project, it expires after its seconds, a newer one replaces it, and the cap drops expired ones first and then the oldest; nothing but a claim or the expiry takes one back |
| `tests/factory-decisions.spec.ts` | The decision writer on a temporary project, with stand-in mask modules: the masked line it appends, one masker for each project, and each case that is refused with 503 and writes nothing: no mask module, one that does not load or has the wrong export, and a masker that throws. For "ask first": the factory's key of a request and the masking of a request's fields through the mask module, and the 503 when the module cannot give either |
| `tests/factory-judge.spec.ts` | The judge Sessions on a stand-in DSH: one Session for each (project, `session_id`) pair, also for requests that arrive together, the preset, the `read-only` permission preset and the allow list it sets, the guard called with the project as its folder, a failed open tried again, each guard module failure as 503, the ledger of changed files, the brief, `ask`, and `consult` with the reads and the tokens of each question. A second block loads the factory's real built guard from `ZEES_FACTORY_DIR` and checks what it refuses and allows; it is skipped, with the reason shown, when that variable is not set. Stories 2.22 and 2.25: the registered `docs_lookup` and `ask_helper` tools and the brief lines for each, guard files without the judge variant or without `HelperCommand`, each question's helper budget, a Claude helper run in the project with its reads recorded, a secret read that drops them, a Codex helper in its own removed folder, a Codex helper refused when its MCP servers cannot be listed, a missing program, a helper stopped when the question is answered, and with the real guard the judge's own `ask_helper` and lookup arguments, the helpers' real command lines and deny rules, and a helper read of `.env` or of a link to it refused. Also: at a gate-set tier 3 the judge's `ask_helper` and `docs_lookup` are refused, naming tier 3, and the decision still completes. |
| `tests/factory-docs.spec.ts` | The judge's `docs_lookup` tool against a recording `fetch`: the MCP connection and session headers, Context7's two calls, the 6000-character cap and every failure as text; with the factory's real built guard (`ZEES_FACTORY_DIR`), every body equals what `DocumentationQuery` built from the name and question, and a refused lookup sends nothing. |
| `tests/factory-helpers.spec.ts` | `HelperRunner` with a stand-in spawner: a helper that never exits killed at its deadline with no evidence and no reads, the 15-second cap, no start without time or after the answer, a Claude helper's answer and reads, each kind of "no evidence", the answer cap, a Codex helper's folder and MCP names; `NodeSpawner`: its own process group killed with SIGKILL, the output cap, a missing program, and real processes. |
| `tests/factory-helpers.live.spec.ts` | Opt-in (`ZEES_LIVE_HELPERS=1` and `ZEES_FACTORY_DIR`): the real `claude` and `codex` programs with the factory's real command builder in a temporary project. A Claude helper writes nothing, runs nothing and is refused `.env` and `~/.ssh/config`, also when a plain prompt insists; a Codex helper cannot write, read a file or call an MCP tool. |
| `tests/factory-verdict.spec.ts` | The judge's decision on a stand-in DSH whose judge answers what the test tells it to, for recorded requests (`tests/fixtures/factory-requests.ts`): the question's text, the answer read from a code fence or from between words, each unusable answer, an edited script approved with the script in `reads`, a remote script denied with an alternative, a secret-file read whose file is never read or listed, `ask_owner` turned into `deny` for an action that is easy to undo and kept for one that is hard to undo, the fixed alternative and `cites`, claimed reads dropped, the one repair question, and each 503 (unusable twice, too slow, not opened, not asked). The temp-folder rule on recorded requests with `temp` facts: the rule's text and the `temp` answer field in the question only when they are needed, a write outside the session temp folder denied with that folder named (through Bash and through the Write tool), a read approved, a delete approved only for a file the session created, a delete through a variable denied, a kept `ask_owner`, a path in the session folder or the allowed folder left alone, a session without a temp folder, and the repair question and the 503 for an answer without the `temp` field. `tokens` is the sum of the answer and the repair answer and leaves out earlier requests' events. The route over real HTTP writes the judged decision to `decisions.jsonl`, also when the caller gave up first, and writes a write to the shared temp folder that the judge approved as a `deny` that names the session temp folder, with the tokens of a recorded answer (`tests/fixtures/judge-events.ts`), the seconds and the reads. A last block uses the factory's real built guard from `ZEES_FACTORY_DIR`; it is skipped, with the reason shown, when that variable is not set. The context of an ask: one more line in the question only when the request carries `context`, every other line word for word, and a `context` with line breaks kept inside the request's one line. The factory gate's hard-to-undo mark (factory story 8.10): one more line only for a request whose `hard_to_undo` is one of the five kinds, every other line word for word, nothing for no mark or an unknown value, and the route accepts a request line that carries it Also: `TierChoice` for every gate tier and risk grade, the question's tier lines, and the final tier on the verdict. |
| `tests/factory-temprule.spec.ts` | The temp-folder rule alone, on recorded requests (`tests/fixtures/factory-requests.ts`) with no judge: which requests it is about, which paths the judge is asked about for which tools, what is wrong with a judge's `temp` list, and each break with its message (a write, a delete of a file the session did not create, a delete through a variable, both together, a session without a temp folder) |
| `tests/factory-token.spec.ts` | The token file's rules on a temporary folder: the token it reads, each state that counts as no token, and the comparison |
| `tests/factory-records.spec.ts` | The job log writer and the comment writer on a temporary project, with stand-in records modules (`tests/fixtures/factory-records.ts`): the masked line each appends, the `job_start` line of a start in a listed project, each start that writes nothing and warns once (a folder that is not listed, no `.factory` folder, no working records module), one masker for each project, each records module failure as 503, the refused symlinks, the reader, and the plugin's own run: `job_start` and `job_stop` when it stops, or one warning |
| `tests/factory-job.spec.ts` | One run's job on a temporary project: every line in call order with one `job_id` and rising times, `job_start` first with the main session id or without it, a run with nothing in it, the projects lines go to, a start folder that is not listed or unknown, refused lines that warn once, the later stories' kinds, a sample run through the route and the session watcher, a refused line that leaves the route's answer unchanged, and a run killed with `SIGKILL` in a child process (`tests/fixtures/factory-job-child.mjs`) that leaves no `job_stop` |
| `tests/factory-loop.spec.ts` | The loop runner against a scripted world (a fake Orca, bmad-loop and ticket script) and a fake job log, with stand-ins for the factory's three built files and, when `ZEES_FACTORY_DIR` is set, again with the real ones: a batch agreed only with stories (an epic without them named as needing planning first), the checks, dry run, run tab and attach tab of a start in their order, every refusal of a project not ready (no `.bmad-loop/`, a profile naming bypassPermissions, Orca not knowing it, `validate` failing) and of a live run, a batch of two run one after the other with the first run's tabs closed before the second run's tab opens, the next epic refused after a finish, the owner's stop, refused starts and batches, and the four tools answering only in the main session and never on a judge |
| `tests/factory-loop-watch.spec.ts` | The loop watcher against a scripted world whose runs pause, finish or stop, a fake job log that is also the history, a fake main session and the test's own timer, on stand-ins and, with `ZEES_FACTORY_DIR`, the real built files: nothing while healthy, one message per look naming each new pause's kind and story, a finished run closed and the next epic watched, an unreadable status told once, an unreachable session warned about once, and after a restart the batch, run and tabs taken up with no pause repeated, nothing for a stopped batch, the batch kept without a run when `bmad-loop list` fails, and the owner's `loop.poll_seconds`; `DshSessionDelivery` and `MainSessionWatch.adopt` |
| `tests/factory-loop.live.spec.ts` | Opt-in (`ZEES_LIVE_LOOP=1`, `ZEES_FACTORY_DIR` and `ZEES_LOOP_TESTBED`, the factory's throwaway loop testbed): the real runner, Orca, bmad-loop, ticket script and job recorder. In the testbed before the owner set bmad-loop up there, a start is refused naming the missing `.bmad-loop/`, no tab opens, and `actions.jsonl` holds the job's lines; in a copy of the testbed whose profile names bypassPermissions, a start is refused naming the file and the word; once the testbed is set up, a batch of the two sample epics runs one after the other with real build sessions and the first run's tabs closed before the second starts. Story 8.5's case, once the testbed is set up: a failing `[environment]` probe planted for the case's length makes the run pause; the watcher, looking every 2 seconds, writes the `message_in` line within two looks; a restarted job, runner and watcher keep the batch, repeat nothing and tell the stop |
| `tests/factory-guideline.spec.ts` | The guideline section on real DSH system prompt registries with a stand-in reader: a session's version kept when a newer one is accepted, judges, `job_start`'s version, no guideline and a failing reader; with `ZEES_FACTORY_DIR`, the real reader, and the factory's hook leaving a never-decide action to the owner whatever the guideline says |
| `tests/factory-mainsession.spec.ts` | The main session watcher on a real cordis Context with a stand-in job: which session is the main one, the messages in and the one reply per turn, judges, subagents, a second session and injected context left out |
| `tests/factory-review.spec.ts` | The review page over real HTTP on a temporary project, behind a stand-in for DSH's connection service: a browser signed in to DSH let in with no sign-in step, the 401 page of one line "Open dsh first…" with no record content and no token field, the 503 without the connection service, the 403 for a wrong Host, a foreign or missing Origin, a cross-site fetch DSH refuses and a caller that is not on loopback, the project list and each project's jobs newest first, a job's lines in time order and its newest comment, automatic answers in a timeline and outside a job with no comment field, the step detail panel (a link per row, the picked row marked, the five parts in full, "Not recorded", a 404 step, no step reader), the factory's real built `JobsReader` and `StepDetailReader` on its review sample when `ZEES_FACTORY_DIR` is set, the content security policy and the design tokens, "No job yet", a saved comment as the last masked line of `reviews.jsonl`, each bad comment, comments on steps (the masked line with its `step_id`, the echo under its row, the "Comments" list, the step's field, a changed comment as a new line shown once, each refused step, nothing written but comment lines and no mark or setting on the page, and on the real built file a job comment, two step comments and a change as four masked lines), each wrong method, and no records module. The page's script runs in jsdom: it saves when the field is left or after a pause in typing, sends the picked step's id with a step's comment, and keeps the text when a save fails. The Guideline tab: the versions newest first and an escaped version text, an older version, the 404 for an unknown version, no version yet, no factory repository, the tab links and no control; on the real built file, the sample guideline's two versions and version 2's text, date and job. The review talk: a start on a click signed in to DSH (the folder's files, the link and its message, the notice when the job is opened later), a second click and a fresh talk, no comment and a talk that cannot be prepared, no DSH sign-in, a foreign or missing Origin and the wrong method; a proposal posted with the token (echoed back, the notice on both tabs, the before → after view with `<del>` and `<ins>`, what waits, escaped text), no token, a wrong one, DSH's cookie without the token, an Origin and a caller off loopback, each bad proposal, and no record written; in jsdom the button's notice and link, the second click, the fresh link, a refusal's reason, and the proposal notice on focus and every 5 seconds. On the real built files, the sample job's talk started and the built propose server, started with Node from `.mcp.json` and called over stdio twice, shown as the newer text with no record changed, and a secret and the owner's home path planted raw in the job log, the comments and the guideline found in no talk file and no part of the link The plugin wiring passes `review.saveBranch` through: set to a trial branch, the start fetch and every session read that branch (not main's newer version), and Accept merges the new version and the old one's trend report into it through a merge request whose target is that branch, with main unchanged; unset, sessions start with main's guideline (not the trial branch's), and "Write trend report" and Accept (after a talk and a proposal, which stays waiting) refuse with "Not saved: no save branch is set (review.saveBranch)" before any thread, git or glab. |
| `tests/factory-environments.spec.ts` | The Test environments page over real HTTP behind a stand-in for DSH's connection service, reading a ledger and logs through a stand-in for the factory's built contract: the story's sample (two copies in two projects, one waiting) with its figures, bar, rows and reason; nothing running, budget used up, no ledger, an unreadable ledger, no figures yet; the detail panel (a selected environment, one that has gone, recent activity and today's totals, an unreadable log); Close against stand-in managers on unix sockets (closed, refused, silent, no token, refusals that send nothing); the refresh, selection, keys and Close in JSDOM; the same refusals as `/review`. With `ZEES_FACTORY_DIR` set, the factory's real built contract, sample ledger, sample log lines and close request. |
| `tests/factory-talk.spec.ts` | The review talk on a temporary folder with a stand-in records module whose mask writes down every text: the pinned settings and server files byte for byte and with no other key, the folder's name, the opening message and its cut past 14,000 characters, the link's encoding, a start (exactly the pinned files and the job's files, owner-only, the link and its message), every file and the message only through the mask with a planted secret in none, a second start that opens and rewrites nothing and a fresh one, no comment (409), each way it cannot be prepared (503, nothing marked as started, no write through a symlink), the propose server found next to the records file, no guideline yet, and the newest proposal per job |
| `tests/factory-save.spec.ts` | The save path and the remote read on a throwaway factory: a bare repository as the remote, with `main` and the trial save branch, and a clone as the factory, real git with an empty global config, a stand-in glab whose merge moves the merge request's target branch on the bare repository. The save tests run with `review.saveBranch` set to the trial branch. Accept makes v2 from one commit with v1 unchanged and no worktree left, v1 with no `from_version` on an empty remote, numbering from the fetched save branch, a planted secret stored masked, a merge by branch name; a failed merge, merge request, push or fetch saves nothing and names the step; refusals before any git call; never over a file or outside `guideline/`; the next session starts with v2; with `ZEES_FACTORY_DIR`, the factory's real reader reads the saved file as the fork does Trend reports: accepting v2 leaves v1's report in the same commit, the button writes v2's report naming v1 on its own branch and merge request, and the page shows each beside its version (the ticket's check); the first version gets none, a report that fails stops the Accept, an old version is refused, asking again replaces it, a planted secret is masked. The save branch (`review.saveBranch`): unset, Accept and the button refuse with no mask, records, author, git, glab or worktree touched, and sessions and the page read main; set to a trial branch while main is at v5 and the trial branch at v2, both save onto the trial branch through merge requests into it, numbered from it, with main unchanged, each push a new branch of its own and each fetch only the trial branch; the moved check reads the trial branch (base 2 gives v3, base 5 is refused); a session started after an Accept gets the new version from the trial branch; with `main` as the save branch, Accept and the button merge into `main` through merge requests, with no `git ls-remote` call; a name that is not plain is refused when the records are made. |
| `tests/factory-trends.spec.ts` | The trend report file written and read back, the one question built from the records (the version, the one before it, each job's steps and comments, the cuts), and `TrendWriter` on a stand-in DSH: a fresh read-only judge Session per report, the fork's own title, the line naming the version before it and the closing `Spent:` and `Providers:` lines, and its plain refusals. |
| `tests/factory-titles.spec.ts` | `SessionTitle`: the judge title for a command, a file, a reason and none of them, the cut at 8 words and 60 characters, the project's full path never shown, and the trend and worker titles |
| `tests/factory-diff.spec.ts` | The before → after comparison: same texts, one changed line, an added and a removed line, several changes, an empty text, and texts too large for its table |
| `tests/factory-usage.spec.ts` | The token count on Session events in DSH's recorded shape (`tests/fixtures/judge-events.ts`): usage on the message or only in its stream, the cache counts, several steps, a failed attempt replaced, a retried attempt added, no usage, and events it does not read |
| `tests/settings.spec.ts` | Settings saves that race a model or account check, a Policy sync that a save outran, and the refusals of the pause, a sync and a block |
| `tests/views.spec.ts` | What the management views derive from the Store, such as the Thread a dropped message belongs to |
| `tests/timeline.spec.ts` | A Thread's pages and a Trigger's neighbours by time and then id, with every received Trigger's time in one form |
| `tests/migration.spec.ts` | The schema 11 migration: every stored record in its current shape, and the refusal of older schemas |
| `tests/store.spec.ts` | Repositories and their working sets, in SQLite as in memory, the kv area, with every key of `KV` spelled only in `src/kv.ts` and the migration, settings history and queries |
| `tests/prompts.spec.ts` | Prompt validation, assembly and versions |
| `tests/cards.spec.ts` | The rules the built-in text must state, file by file |
| `tests/model-surface.spec.ts` | Everything models read: tools, prompts, skills and inputs, checked against the tool schemas, the execution environment and the glossary, within a size budget per role |
| `tests/deployment.spec.ts`, `tests/environment.spec.ts`, `tests/index.spec.ts` | The plugin configuration and setup, the agent's process environment, the plugin entry |
| `tests/service-script.spec.ts` | `scripts/dsh-superagent` against fake `ps`, `tmux` and `dsh` |
| `tests/client.spec.tsx`, `tests/navigation.spec.ts`, `tests/controls.spec.tsx` | The client plugin's registration and polling, Session navigation and route memory, the local controls, and the panel's imports, which have no cycle |
| `tests/review-link.spec.tsx` | The link package: its two registrations, the "Review" link to `/review` and the "Test environments" link to `/environments` wide and on the rail, and the manifest and bundle row DSH needs to serve it |
| `tests/panel-overview.spec.tsx`, `panel-source.spec.tsx`, `panel-trigger.spec.tsx`, `panel-eval.spec.tsx`, `panel-execution.spec.tsx` | Each page of the panel, against a fake management API answered by route |
| `tests/panel-settings.spec.tsx`, `panel-prompts.spec.tsx`, `panel-deployment.spec.tsx`, `panel-panel.spec.tsx` | The settings groups, drafts and history, the prompts, the Deployment page, and the panel's search, glossary and route memory |
| `tests/draft.spec.ts`, `tests/prompt-config.spec.ts`, `tests/markdown.spec.ts`, `tests/marks.spec.ts` | Draft states, merges and the save bar's line; the prompt configuration by section and the line diff; the Markdown subset and its links; the mark of every state the views classify |
| `tests/locales.spec.ts`, `tests/styles.spec.ts` | The copy in both languages, the stylesheet |
| `tests/class-docs.spec.ts` | Every class in `src` has a JSDoc block before it |
| `tests/docs.spec.ts` | Numbered documents link only to earlier ones, every local link resolves, no document has merge conflict markers, and this document's tables list every module and every test |

`tests/fixtures/` holds what several tests share: `host.ts`, a simulated DeepSeek Harness host; `panel-server.ts` and `panel.tsx`, the fake management API and the panel around a page; `deployment.ts`, a resolved deployment; `git.ts`, the environment of every git the tests start, which names no repository; `factory-records.ts`, a stand-in for the factory's built job log file; and `async.ts`.

## Persistence

One SQLite file, `<stateDir>/orchestrator.sqlite`, which only the Store opens.

| Table | Holds | Written by |
| --- | --- | --- |
| `trigger` | Each Trigger, its time `at` in the one form `Date#toISOString` gives, set when the Engine receives it, so times compare as text | Engine |
| `disposition` | Where each Trigger went: `filtered` with the Source's reason code, its Eval and Decision, the Tickets it reached, by fan-out or attachment, whether it was requeued, the Tickets that handed it back with their reasons, and those whose Executor acknowledged or answered it | Engine |
| `trigger_thread` | Which Threads each Trigger is on, with its time and whether a person wrote it, so a Thread's Triggers are read without scanning every Trigger, in order of time and then id: a page of a Thread's timeline continues from a `<at>|<id>` cursor, and Triggers that share a time are not skipped | Store, with each Trigger |
| `thread` | Threads: Subscriptions, the Tickets that follow it for context, queued Triggers, the Eval in progress, the count of its expiries and `meta`; the generated columns `active`, set while Triggers are queued or an Eval runs, and `subscribed`, its Source while a Ticket subscribes to it | Engine; Sources write `meta` |
| `ticket` | Tickets with their Mandate, origin, execution, Assignments, Channels, Inputs and the Threads they follow; the generated columns `open`, set while it has not ended, and `active`, set while Inputs are undelivered or the latest Assignment is pending or running | Engine |
| `decision` | Decisions, by Thread | Engine |
| `effect` | The effect queue: per kind and key, the payload, its order, failed attempts with the last error, and when it is due | Effects; the schema 11 migration queues what earlier versions kept for the main Session |
| `outbox` | The receipt of each message for a Channel, by id, with the Ticket it is for and its `status`, `pending`, `sent` or `dropped`, kept so an id is never queued twice; for a dropped message, when and why, as the generated column `dropped`, its time, and a reason code. A message that waits has a `reply` effect, which holds its attempts | The Outbox |
| `kv` | Every other record, by key | The part that names it |

A generated column is computed from its row's JSON and is empty outside its set, and each has an index over its set, so a pass reads only active work. A database that predates a column gets it when the Store opens it.

`KV` (`src/kv.ts`) defines each key-value record's owner, key and type. All readers and writers use these entries; only migration code names older keys.

| Records | Keys or contents |
| --- | --- |
| Schema | Current schema version |
| Settings versions | `settings-revision`, `settings-version:<n>`, `settings-block-revision:<block>`; snapshots include origin, Policy version and affected Tickets |
| Prompt versions | `prompt-revision`, `prompt-version:<n>` |
| Main Session | `master-id` |
| Session prompt history | `session-prompts:<session id>` |
| Source state | Read positions such as `github-cursor:<number>`, PR CI fingerprints and seen Feishu-topic messages; keys begin with the kind or `thread-` plus a Thread key |
| Display names | `source-labels:<source id>` |

Dismissal is stored on its Decision. Input text is rendered from the Ticket when read, so neither needs a separate key-value record.

Read caches use bounded in-memory `TextCache` instances and are lost on restart. A Session paging through an original Source record or prompt preview must reread offset 0 after a restart. Feishu links resolved after intake are cached the same way; link-based search finds them only after that link has been read during the current process lifetime.

Nothing deletes old records yet, so these grow without bound: the `trigger`, `disposition` and `decision` rows; ended Tickets and their Threads; the outbox's receipts; and in `kv`, every saved settings revision and prompt version, the prompt revisions each Session worked under, and the Sources' records per Thread and per Issue or pull request.

`SCHEMA_VERSION` only increases. A database of a newer version refuses to start; `src/app/migration.ts` upgrades a database of the pre-release schema 10 once, at start, and refuses an older one.

## Model-facing interfaces

### Main Session tools

The main Session has 14 application tools:

| Purpose | Tools |
| --- | --- |
| Read and route | `orchestrator_read`, `orchestrator_route` |
| Manage Tickets | `orchestrator_ticket_retry`, `orchestrator_ticket_request_status`, `orchestrator_ticket_note` |
| Re-evaluate | `orchestrator_trigger_requeue` |
| Assess proactive work | `orchestrator_eval`, `orchestrator_eval_read`, `orchestrator_eval_decide` |
| Communicate and unsubscribe | `orchestrator_reply`, `orchestrator_thread_unsubscribe` |
| Configure | `orchestrator_settings_save`, `orchestrator_policy_sync`, `orchestrator_prompts_save` |

`orchestrator_route` accepts 1–20 decisions in order. Each accept, attach, stop or ignore runs as a separate Engine command. It also permits ignoring an inferred candidate directly from its card. `orchestrator_ticket_note` sends a fact as context, not authority.

Settings saves select `policy`, `eval`, `executor`, `pause`, or `source`; the last also names its Source id. A prompt save with `preview: true` composes text without saving.

The main Session also has DeepSeek Harness's `skill`, `bash`, `read`, `read_image`, `job_output`, `job_list` and `job_kill`. Avoiding code reads is a prompt rule, not a tool restriction.

### Presets and wait limits

New main Sessions use `dsh-superagent-router` (`ROUTER_PRESET`). Shell commands and job waits return after 5 seconds. If the Web UI selects another preset before the first turn, `Sessions` restores this preset, or `WORKER_PRESET` for a worker.

The `noWait` guard in `src/app/sessions.ts` refuses main-Session shell commands that invoke `sleep` at a command position, shell `timeoutMs` above 30 seconds, and `job_output` waits above 5 seconds. Reports and job results arrive automatically, so waiting only delays incoming candidates.

Existing main Sessions on `standard` also need explicit timeouts for foreground commands and job waits; otherwise that preset's defaults hold the step for 60 and 30 seconds respectively. The host determines the current preset through `presetForSession`, falls back to the Session projection or header, and assumes `standard` if it cannot read the value.

### Executor tools

Each Executor has six application tools:

| Tool | Purpose |
| --- | --- |
| `orchestrator_read` | Read resources available to its own Ticket |
| `orchestrator_ack` | Acknowledge a request |
| `orchestrator_report` | Report progress or an outcome, binding a pull request under the pull-request rules |
| `orchestrator_thread_unrelated` | Drop an unrelated attached Thread, hand back its owned follow-ups and tell the main Session why |
| `orchestrator_thread_follow` | Subscribe to a related Thread for context and tell the main Session |
| `orchestrator_trigger_handback` | Hand back a message once, with a reason carried by its candidate |

A hand-back returns `queued: false` if another Ticket still owns the message, or this Ticket never owned it. For example, a bot message went to Eval independently.

The worker preset is defined in `cordis.patch.yml` and selected through `WORKER_PRESET`. `WORK_TOOLS` in `src/app/sessions.ts` retains available file, search, shell, job, web, skill, todo and subagent tools. Workers do not receive tools for asking or presenting to a person, changing the profile, scheduling work outside worker slots, starting or messaging other Sessions, or editing external documents. Tool calls are refused after the Ticket ends.

### Result shapes and assessment context

Routing results use `{decision?, reason, ticket?}`. `orchestrator_route` returns `{results}`, preserving item order and adding each item's `trigger_id` and `kind`. Invalid or refused items return `refused` and a reason without stopping the batch.

Settings and prompt saves return the saved configuration. Policy sync returns the Source, allowed-list size, and `added` and `removed` names.

`orchestrator_eval` returns context rather than instructions. Assessment instructions live in `runtime/admission` (`prompts/admission.md`), and rules in `runtime/policy`. Its context includes:

- The Trigger text, up to 4,000 characters, with image ids and other Triggers in the batch.
- Up to eight `related_tickets`, open ones first, and `tickets_total`.
- The Eval's `policy_version`.
- A Thread window: the first five messages and five on either side of the Trigger. Messages use `{id, from, at, text}`, normally limited to 400 characters, or 1,200 for the two on either side. Truncated messages include `chars`; image references use `images`.
- Other loaded messages as `{id, from, preview}` stubs of 50 characters. `orchestrator_eval_read` expands them by id.

Ticket cards use the closed `TICKET_STATES` set from `src/app/cards.ts`: an open stage such as `person/review` or `working/queued`, or an ended outcome. Acknowledgements are limited to 100 words whether submitted through accept, assessment or `orchestrator_ack`.

### Read resources

`RESOURCES` in `src/app/resources.ts` defines the resources and generates the tool's `resource` description.

| Resources | Content |
| --- | --- |
| `tickets`, `triggers`, `threads`, `decisions` | Paged lists as `{items, next_offset}`; activity lists put newest first |
| `decision/<id>` | One Decision |
| `thread/<key>` | Label, Tickets, recent Decisions and a page of Triggers |
| `trigger/<id>` | Message text, replied-to Trigger and neighboring messages, excluding CI runs |
| `ticket/<id>` | Related ids, source-batch Triggers, Threads, and first pages of Assignments and Inputs |
| Ticket subresources | `/assignments`, `/inputs`, `/assignment`, `/result`, `/report/<assignment id>`, `/transcript`, `/message/<n>`, `/input/<id>` |
| `settings`, `settings/<block>` | Revisions and summaries, or a complete block ready to save |
| `prompts`, `prompts/<revision>`, `prompts/current`, `prompts/defaults`, `prompt-preview/<id>` | Prompt configurations and composed text |
| `models`, `models/<provider>` | Available models |
| `feishu/<trigger id>/…`, `github/…` | Original Source records, described in the Source skills |

Ticket Threads are marked `context` for context-only follows and `bound` for Source bindings. Assignment pages are newest first and include report previews. Continue lists with `next_offset`. `/input/<id>` accepts an Input's name or id. `settings` includes small blocks in full and summarizes Policy and Source blocks.

Source resources include message neighborhoods, `github/pulls/<n>/thread/<comment id>` and `github/commits/<sha>/checks`.

An original's messages read in one compact shape, `{id, from, at, text, reply_to?, path?, line?, url?}`, not as GitHub or Feishu records them.

An Executor Session reads only its own Ticket, its Threads, the Triggers that reached it or that its request held, the prompt versions it worked under and the originals, and its pages leave out the ids of what it cannot read, Decisions and other Tickets.

Every id a page shows reads through one of these, so a Session walks from one object to the next; hashes nothing reads by, such as an Eval's id or a Policy version, stay off the pages.

A text page has 4,000 UTF-16 code units by default and 8,000 at most, a list 20 items by default and 50 at most.

The names `event/`, `task/` and `observation/` of earlier versions still resolve.

### Messages delivered to Sessions

These messages are steered into the main Session's turn:

| Message | Content |
| --- | --- |
| Candidate | Batch Trigger cards, Thread, `related_tickets`, `tickets_total`, `delivered_to`, referenced Tickets from Issue/PR links, `handed_back` reasons and the next action |
| `follow_up` | One message as its Executor sees it, `replies_to`, receiving Tickets, and the reminder that Executors decide it while the main Session may only stop work |
| `worker_report` | Ticket card, originating Trigger, state and summary up to 600 characters; `chars` and a read pointer when truncated |
| `worker_attention` | Ticket card carrying the question |

Other notices are injected without waking the main Session: `ticket_ended`, `settings_saved`, prompt saves, Trigger requeues, dropped Subscriptions and context follows. A settings notice names the block, changed paths and `read: settings/<block>`. The main Session receives no redundant notice for a save, requeue, unsubscribe or attach it performed itself.

Workers receive assignments and Inputs inline. The first message includes the title, up to 1,500 characters of assignment text and the source Trigger card. Inputs carry a Trigger card with up to 600 characters and `replies_to`, or plain Input text. Read pointers appear only for truncated content.

### Panel-only actions

There is no tool for dismissing an unavailable Decision, rerunning setup, refreshing Source display names, or sending an Executor-owned human follow-up to Eval. The last action is deliberately refused by `orchestrator_trigger_requeue`. Other panel actions have equivalent tools.

Most built-in instructions live in `prompts/*.md`, with one sentence per line joined by `promptFile`. Source skills live in `skills/dsh-superagent-*/SKILL.md`. Tool descriptions and fixed notices such as restart recovery notes remain in code. Assessment instructions live only in `prompts/admission.md`.

`tests/model-surface.spec.ts` checks these surfaces for drift. [004 Prompts](004-prompts.md) explains the team's editable parts.

## Configuration reload

Every plugin configuration key except `stateDir` is volatile. The panel's Deployment settings and DeepSeek Harness's Plugin Manager edit them through DeepSeek Harness's configuration form; the host writes `cordis.patch.yml` and updates the values in place, and dsh-superagent reads each limit when it uses it, so a change applies without a restart.

A settings save that changes a Source field setup reads, such as an account's CLI, and any save while setup waits, restarts dsh-superagent. DeepSeek Harness's settings service does not serve the entry during that restart, so after its own restart dsh-superagent asks it to read the entry again, and an open form becomes editable again.

## Reviewing a change against real data

Point `DSH_HOME` at a temporary directory and create a new profile there. Copy the database from a backup, disable every Source, pause processing and remove the main Session id. Give the GitHub and Feishu CLIs read-only stand-ins.

## Open questions

- Trust: which Trigger fields are trusted, such as the Source's actor and Thread membership, and which are not, such as the body and quotes.
- Deployment isolation: the agent's profile on its own pinned DeepSeek Harness installation, so upgrading DeepSeek Harness elsewhere does not break it.
