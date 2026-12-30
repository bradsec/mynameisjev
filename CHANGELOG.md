# Changelog

## 0.5.0

- Jev's status line combines Claude Code's estimated cost and OpenRouter
  key spend into one session amount, with the OpenRouter balance when space
  permits. Amounts use two decimals and session totals below 0.01 stay hidden.
  Set the display currency with `/mynameisjev:statusline currency EUR`
  (default AUD).

## 0.4.2

- A hung `codex plugin list` no longer holds up `/mynameisjev:update` for two
  minutes: Jev gives up after 20 seconds and says the check timed out.

## 0.4.1

- `/mynameisjev:update` no longer says "Everything is up to date" when a new
  release is out. It checks afresh instead of trusting the daily result, covers
  marketplaces Claude Code auto-updates, and reports checks that failed.
- Codex plugin checks work again: `codex plugin list` had outgrown the output
  limit.

## 0.4.0

- Claude's review of Codex work now rejects overbuilt code (needless
  abstraction) as well as out-of-scope changes, and checks Codex's
  recommendations against the code before adopting them.
- Jev tells you once per session when a model below Opus will review Codex's
  work.
- The status line shows the repo name, or the directory name outside git, at
  every terminal width. On phone widths it leads the third row.

## 0.3.48

- The full-access runner checks that full access is on before every launch,
  not only when the wrapper routes a task to it, so no other caller can start
  an unsandboxed Codex task while full access is off.

## 0.3.47

- `/mynameisjev:codex access full` lets Codex `--write` tasks use your full
  rights, including the network, devices, Docker and VMs, without a sandbox
  or approvals. Use `access sandbox` to restore the default. Tasks without
  `--write` stay read-only.
- Full-access writes can resume the last successful thread in the repository
  and run in the background. Jev prints the status and result commands for
  each `jevfull-` job.

## 0.3.46

- A resumed session no longer keeps work on Claude because of a Codex limit
  that has since reset. When the cached Codex usage is over 15 minutes old,
  or was read before a usage window reset, the router reads Codex again
  before routing the prompt (about 0.7 s) instead of only refreshing in the
  background for the next prompt. The status line drops a stale LIMIT flag
  once its window resets.

## 0.3.45

- CI tests on Node 22 and 26 (the current LTS) instead of 22 and 24. The
  release, validate and drift jobs run on Node 26. Jev still supports
  Node 22 and later.

## 0.3.44

- The phone-width status line is now at most three rows (four while a Codex
  task runs): Claude usage, Codex usage, then model, router and branch. Rows
  shorten themselves instead of wrapping, so Claude Code no longer drops
  the last ones (Codex's 7D went missing). Bars are left out there, since
  phone fonts draw their empty part as a dark gap.

## 0.3.43

- The status line fits phone-width terminals (an iPhone over SSH, for
  example). When even its compact first line is too wide, it switches to a
  narrow layout: context, 5h and 7d usage with reset times come first, then
  the model and router, the project, and Codex usage. Segments wrap onto new
  rows instead of being cut off; bars stay only when they cost no extra row.
- The status line leaves four columns spare, as Claude Code's docs advise,
  and takes `JEV_STATUSLINE_COLUMNS` to set the usable width by hand.
- The Codex row shows how full the context window is of the Codex thread
  this session last used (its companion tasks, or an automatic transfer),
  read from Codex's local session log the way Codex's own display counts it.
- The status line shows a gateway spend limit (`SPEND`) next to the usage
  bars, and the branch's open pull request with its review state.

## 0.3.42

- Jev keeps tiny and everyday tasks on Luna and Sol when Codex defaults to
  Astra. Automatic large and hardest tasks use Astra at low effort. Asking
  for either size raises effort to medium or high, respectively.

## 0.3.41

- The weekly drift check closes its open `drift` issue when a run finds no
  drift, so the issue no longer stays open after the baseline is updated.

## 0.3.40

- A shared file that briefly refuses a read (Windows, often antivirus) no
  longer counts as empty. Session effort, prompt-cache and state updates
  used to write over other sessions' entries and saved settings then; they
  now retry briefly and skip the write if the file stays unreadable.
- On Windows, a hook waiting for a lock no longer drops its update when the
  holder releases the lock at that moment (Windows reports EPERM while the
  lock file is being deleted).
- A released lock file is renamed away before it is deleted, so the lock
  is free at once even while Windows antivirus still holds the old file.
- Near the end of its budget, the prompt hook waits for the state lock only
  as long as the budget allows.
- The prompt hook counts its 4 s budget from process start, as Claude
  Code's 5 s hook timeout does, so slow Node startup no longer eats into
  the margin.

## 0.3.39

- Session effort and prompt-cache updates wait up to 1 s for their lock,
  not 200 ms. Windows can hold the lock longer than 200 ms, and the waiting
  session's update was lost.

## 0.3.38

- The drift baseline tracks Claude Code 2.1.335 and Codex rust-v0.173.0.
- The `mynameisjev:tiny` Haiku helper now uses medium effort, including
  routing advice and its agent definition.
- The suggested `CLAUDE.md` rule scopes delegation to Jev router notes and
  allows tasks that need conversation context to stay inline.

## 0.3.37

- **Breaking:** Node.js 22 or later is required. Node 18 and 20 are past
  end of life. CI now tests Node 22 and 24.
- The state file is never written without its lock. A hook that cannot get
  the lock within 500 ms skips its write; settings commands wait up to 5 s
  and report "could not save settings" if the file stays locked.
- On Windows, a rename that keeps failing no longer falls back to a direct
  overwrite: the old file is kept and the write is reported as failed.
- Session effort and prompt-cache data shared between processes are updated
  under their own locks.
- The prompt hook works to a 4 s budget inside its 5 s limit: later network
  and Codex steps get only the time left, and optional steps are skipped
  when less than 300 ms remains.

## 0.3.36

- Strict router privacy is now the only mode. `/mynameisjev:privacy` and
  the `standard` mode are removed, and a project's `"privacy"` key is
  ignored, so no setting can send Jev the full message again.
  `/mynameisjev:off` or `"router": false` still stop sizing.
- Strict mode also masks code blocks indented up to three spaces, closed by
  a longer fence or left unclosed, and paths after `=`, `:` or a quote and
  in `file://` URLs. A code block keeps only a one-word language label, not
  the rest of its opening line.
- Secret redaction keeps the text after a secret in a URL (`');`, `&page=2`)
  and no longer cuts a value at `#`, so `password=abc#123` is fully removed.
- Redaction and sanitizing run in linear time: a long crafted message could
  take over 40 seconds and stall the prompt hook.
- The generated `~/.codex/AGENTS.md` and its backup are written atomically.

## 0.3.35

- Strict router privacy, on by default. Jev receives up to 1,000
  characters of your instruction text, with code blocks, long pasted runs
  (after their first three lines), emails, URLs, IP addresses, phone numbers
  and full paths replaced by placeholders or file names. The previous message
  used for topic-shift detection is sanitized the same way, and stored in
  that form.
- `/mynameisjev:privacy [strict | standard]` shows or sets the mode;
  `standard` restores the earlier behaviour (secret redaction, 4,000
  characters). A project can override it with `"privacy"` in
  `.claude/mynameisjev.json`. `/mynameisjev:status` shows the mode.
- Check, decide, compare and tiebreak send content as before.

## 0.3.34

- Fix Codex routing: tiny jobs ran on Codex's new default model,
  `gpt-6.2-sol`, because its description says "Fast". Tiny now skips the
  default model and picks `gpt-6-luna` again. Specialised models such as
  `gpt-6.1-terra` ("Efficient model...") no longer count as fast.
- The built-in Codex models used when Codex has no model list are now
  `gpt-6.2-sol` (everyday) and `gpt-6.2-astra` (large, hardest, and the
  quota-heavy list).
- A weekly drift check (maintainers only) opens a GitHub issue when new
  Claude, GPT or Gemini models, Claude Code or Codex releases, or a missing
  pinned Jev or Codex model mean the plugin may need an update.

## 0.3.33

- The first Claude helper note in a session, and the first after a
  compaction, tells Claude to brief the helper with "Done when" and "Verify
  with", check its report against them, and send it back at most twice.
- The `tiny` and `everyday` helpers stop after 25 and 40 turns
  (`maxTurns`).
- `/mynameisjev:report` shows Codex review outcomes per Codex model,
  with the send-back rate.

## 0.3.32

- Fix the Codex wrapper on Windows: a task that exits before reading its
  whole brief no longer adds a stray `write EOF` error to its output.

## 0.3.31

- Codex hand-offs run through a new wrapper, `jev-codex-run.js`, so each
  routed command is a short `node ... <<'JEV_BRIEF_x'` call instead of a
  shell snippet. The wrapper also runs `status` and `result` for background
  jobs.
- After a foreground `--write` task, the wrapper prints the files the task
  changed and their diff (cut at 12,000 characters), so review needs no
  separate `git diff` calls. Files already dirty before the task are left out.
- The first Codex note is about 26% shorter. Codex and the helper subagents
  add Notes for the lead only when they have something material, and still
  report failed or skipped checks, blockers and uncertainty.
- Sizing criteria now include coding examples, so a one-file fix or small
  feature can size as EVERYDAY.
- Jev now asks whether a task needs the web. Web work is not handed to
  Codex whole, since its sandbox may have no network, and the sub-step note
  tells Claude to do web steps itself.
- In prefer-Codex mode or with Claude low, a message Jev could not size gets
  the sub-step note only for coding or heavy work that is not a likely tiny
  job.
- Network-denial detection now catches DNS failures such as
  `Could not resolve host` and `getaddrinfo ENOTFOUND`.
- Auto-transfer copies a session into Codex again at most every 10 minutes,
  instead of on every prompt past 90%.
- The hand-off ledger records why a task found no Codex job, and
  `/mynameisjev:report` lists the reasons. The Stop hook no longer reads the
  transcript when no hand-off is waiting to be settled.

## 0.3.30

- Codex briefs now ask for each check's expected result, and Codex reports
  checks with their results, saying plainly if one failed or was skipped.
- With review on, Claude checks that every change traces to the brief,
  rejects out-of-scope changes, reads what new tests assert, and stops and
  reports to you after two send-backs on the same task.

## 0.3.29

- Route explicit `+fable` and plain-language Fable requests to a Fable
  subagent, or handle them in the session when it already runs Fable.
- Route explicit `+astra`, `+codex:astra`, and plain-language Astra requests
  to Codex's current frontier model. A request to work in the session wins
  over a plain-language model request.
- Plain-language Fable and Astra requests now work in short messages such as
  "have Astra do it", are ignored below 60% confidence so a mention like
  "write a fable" does not start the most expensive route, keep the new-task
  notice, and count as helper or Codex notes instead of `+` overrides.
- Plain-language Fable and Astra requests are read strictly: a name in
  quoted or pasted text, "don't use Fable", or another thing with the same
  name is not meant to count as a request.
- An Astra, `+codex:large` or other sized Codex request now tells you when
  Codex's model list has no model for it and the work runs on Codex's default
  model instead.
- `+fable` on the first message of a session, before Jev knows the session's
  model, now tells Claude to do the work itself if the session already runs
  Fable instead of always starting a Fable subagent.
- The report no longer counts a Codex thread's earlier turns again for each
  `--resume-last` follow-up. Hand-offs recorded before this release keep
  their old figures until they age out of the ledger.
- Codex tokens in the report stay equal to the thread's total when two
  hand-offs on one thread are recorded at the same time.
- A background `--resume-last` task recorded before its turn used any tokens
  now picks them up when its result is read.
- Sessions with more than 100 hand-offs no longer move the tokens of dropped
  tasks onto the next task on the same thread.
- Claude's hand-off overhead is measured from the right place in transcripts
  over 8 MB that contain non-ASCII text.
- Hooks that run at the same time no longer drop each other's Codex hand-offs
  from the report, and the update-check time is no longer pushed a day ahead.
- When two hooks start tracking the same session or record the first cost of
  a feature at the same time, both changes are now kept, so the full Codex
  brief or mid-turn note is no longer repeated and the report no longer
  misses a call.
- The tiebreak limit of two calls per turn now holds per session: a prompt in
  another session no longer grants more calls.
- With sync on, Jev now says once per session when it could not regenerate
  `~/.codex/AGENTS.md`, and why.
- Fable subagent runs now count as Claude helper runs in the report.
- The `/codex:rescue` resume probe is no longer counted as a Codex run.
- With several sessions open, each one now gets the mid-turn hand-off note
  when Claude usage crosses a threshold; the user notice still shows once.
- A session copied into Codex at prompt time is no longer copied again on its
  first tool call.
- A prompt that starts with pasted markup such as `<div ...>` is no longer
  mistaken for a Claude Code system message, so the completeness check covers
  that turn and the compaction digest keeps the request.
- Sync no longer copies the generated `AGENTS.md` into itself when an
  import's file name differs from `AGENTS.md` only by letter case on a
  case-insensitive disk (macOS and Windows defaults), which grew the file on
  every prompt.
- Sync no longer reads the generated `AGENTS.md` or its backup back in when
  `CLAUDE.md` imports that file, directly or through a link, which grew the
  file on every prompt.
- Sync no longer includes `~/.codex/AGENTS.local.md` twice when an import in
  `CLAUDE.md` has the same file name.
- Sync no longer includes `~/.codex/AGENTS.local.md` twice when `CLAUDE.md`
  imports that file: the import is skipped and the rules appear once, at the
  end.
- Sync no longer appends the generated `AGENTS.md` or its backup to itself
  when `~/.codex/AGENTS.local.md` is a link to one of them.
- Sync now skips with a clear reason when `~/.claude/CLAUDE.md` is a link to
  the generated `AGENTS.md` or its backup, where it used to rewrite the file
  from its own output on every prompt.
- `/mynameisjev:statusline wrap` on Windows now runs your status line command
  through Git Bash, or PowerShell when Git Bash is not installed, as Claude
  Code does. It used `cmd.exe` before, so a command that worked unwrapped
  could fail once wrapped.
- On Windows, Jev no longer starts programs from the current directory: git,
  PowerShell, Git Bash and the Codex, Claude and RTK CLIs are started by full
  path from absolute PATH entries only, so a file planted in a project (for
  example `git.exe` or `powershell.exe`) cannot run in their place. On every
  platform git is started by full path, and a CLI that is only reachable
  through a relative PATH entry such as `.` now counts as not installed.

## 0.3.28

- Record the Codex job and token use for foreground Codex hand-offs. The
  hand-off command now prints the Codex thread ID on success, and the ledger
  matches it, choosing the newest unclaimed job when a resumed thread has
  several.
- Stop the AGENTS.md sync from reading its own output back in when
  `~/.claude/CLAUDE.md` imports a file named `AGENTS.md`, which grew
  `~/.codex/AGENTS.md` by one copy per prompt.
- Record an error and release the lock when `codex app-server` exits at once
  during a limits refresh, instead of crashing with `EPIPE`.
- Ignore subagent tool calls for usage threshold notices, so a subagent can
  no longer consume the main session's 80% notice.

## 0.3.27

- At each session end, stop Codex background servers whose starting Claude
  Code process has exited and that have no task connected on two checks 2
  seconds apart (Linux). Servers started in other directories after `cd`
  used to keep running for days.

## 0.3.26

- Refuse extra arguments to commands, such as `check on extra`, before
  changing any setting, and reject `report` arguments other than `--session`.
- `/mynameisjev:transfer` with an argument other than `on` or `off` now shows
  its usage error, like the other toggles.
- `/mynameisjev:handoff` adds a numeric suffix instead of returning the path of
  a note written earlier in the same second.

## 0.3.25

- Reject future-dated Codex routes when deciding whether edits are allowed.
- Match hand-offs to Codex jobs by response ID or an unambiguous call window,
  and keep Claude token windows separate for concurrent tasks.
- Show Claude hand-off input, cache write, cache read and output separately.

## 0.3.24

- Record local Codex rollout tokens and Claude hand-off overhead in the report,
  with a per-session view and unknown values for missing data.

## 0.3.23

- Record session effort from main-session tool-use hooks, allowing `/effort`
  suggestions without Jev's status line after a tool call.
- Report Codex project instruction discovery in status and sync, and mention
  loaded project rules in the first full Codex note. Warn about raw Claude
  imports, Claude-only blocks and the default instruction size limit.

## 0.3.22

- Read a Codex job's log only from inside its workspace, even through a
  symlink. Escape `$`, `"` and backticks in the companion path of the
  generated Codex task command.
- Track the cold-cache guard per session, so a block in one session no
  longer re-arms it in another.
- `/clear` no longer carries one session's `prefer` and `review` to another
  session's replacement: when two sessions in one directory are cleared
  within a minute, both new sessions start with the defaults.
- `/mynameisjev:statusline install` writes `$HOME` only for paths inside the
  home directory, not paths that merely start with its name.
- `jev-codex-jobs.js watch` reads the job log in 64 KiB chunks instead of
  all unread bytes at once.
- Ignore env files, caches, and IDE and AI tool files.

## 0.3.21

- Close redaction gaps for Basic auth, npm tokens, credentialed URLs and
  compaction digests. Reject credentialed Git remotes while allowing
  `ssh://git@` URLs; keep raw Git arguments out of stored errors.
- Lock state writes, merge per-session fields, and retry Windows rename
  failures. Fix `/compare` handling of `..name` paths.
- Hide routine Codex progress stderr unless a task fails. Use random heredoc
  delimiters, explain read-only and resumed-thread sandbox limits, remember
  Codex denials for seven days, and add a blocked-command rule to synced
  `AGENTS.md`. Report `Codex results returned`.
- Treat unknown containment as not self-contained, suppress tiny non-heavy
  step hand-offs, and shorten repeat Codex notes after the first guidance.

## 0.3.20

- Codex briefs use quoted heredocs, preserving shell-sensitive text, and
  request files changed, checks run and Notes for the lead. Follow-ups use
  `--resume-last` to retain task context. Codex stops and reports when the
  brief conflicts with the code. Claude weighs Codex's notes and works
  token-efficiently too; later notes in a session keep that rule.
- Codex notes name skills by role, not by plugin name.
- Discover installed plugins and skills at runtime instead of hard-coded
  plugin requirements. Sync reports missing or disabled Codex counterparts
  without installing or enabling plugins. RTK setup and update checks stay.
- Pick each size's Codex model from Codex's live model list (newest fast,
  default and frontier models, by description; upgrade pointers otherwise),
  so new Codex models need no release. Jev announces a change once. Efforts
  a model does not support fall back to Codex's default.
- Replace `/mynameisjev:caveman` with `/mynameisjev:style [auto | off | <skill id>]`.
  Mirror the selected enabled Claude skill into Codex's managed output-style
  block. Auto selects only a single persistent terse-output candidate.
  Migrate the previous enabled style setting to `auto`.

## 0.3.19

- Claude leads Codex hand-offs as the senior developer with the final say.
  Every Codex note tells Claude to write Codex a brief (goal, context,
  constraints, done when, verify with) instead of passing the message
  through, and to do the work itself when the user asks it to directly.
  The brief asks Codex to work token-efficiently and use its installed
  skills (ponytail, superpowers, and any that save tokens without lowering
  quality) where they fit; Claude uses its own the same way.
  With the `rtk` CLI on `PATH`, the brief tells Codex to prefix its shell
  commands with `rtk`.
- Review of Codex work, on by default: Claude reads the diff, runs the
  smallest relevant check, fixes small issues itself and sends larger ones
  back to Codex. `/mynameisjev:review on | off` sets it per session,
  `--default` for new sessions. With `/mynameisjev:enforce on`, Claude's
  edits are allowed once Codex's result is back.
- `/mynameisjev:prefer codex | claude` now changes only the current session.
  `/mynameisjev:prefer --default` sets new sessions (the old global
  setting). A session's choice wins over the project's
  `.claude/mynameisjev.json`.
- The full brief and review guidance goes in the first Codex note of a
  session; later notes point back to it in one line. A compaction or a
  review toggle brings the full text back.
- Jev's sizing call also asks whether the message asks Claude itself to do
  the work; then nothing is routed and the edit guard stays off.
- A Codex `result` call on a job that is still running no longer opens
  Claude's edits for review.
- `/clear` carries the session's `prefer` and `review` settings to the new
  session (new `SessionEnd` and `SessionStart` hooks, `jev-session.js`).
- `/mynameisjev:report` counts Codex results reviewed, fixed by Claude and
  sent back. The status line shows `review off` when review is off.

## 0.3.18

- The status line shows a running Codex task on a fourth line: elapsed time,
  phase and its latest step. After the task ends, the line shows the outcome
  for 5 minutes.
- For long `--background` Codex tasks, the router tells Claude to follow
  progress with the Monitor tool through `jev-codex-jobs.js watch <job-id>`.
- Codex usage refreshes every minute while a Codex task runs, and right
  after a Codex task returns, instead of every 5 minutes.

## 0.3.17

- Automatic Codex routing no longer uses `gpt-6-astra`: large and hardest
  work goes to the everyday model (`gpt-6.1-sol`) at the tier's own effort.
  `+codex:large`, `+codex:hardest` and tiers set with `/mynameisjev:codex set`
  still use the model asked for. `/mynameisjev:codex show` lists both.
- Jev never suggests Fable; a test now guards this.
- `/mynameisjev:report` counts each helper reply's last recorded usage.
  Before Claude Code 2.1.307 the first entry of a streamed subagent reply
  held placeholder usage, so helper token totals read low.
- A compaction clears the session's cold-cache record, so the cold-cache
  guard no longer blocks the next message over the pre-compaction size when
  the status line has not redrawn (for example after an idle compaction).
- With `/mynameisjev:enforce on`, a general-purpose subagent also gets the
  suggested helper's effort, using the Agent tool's `effort` parameter. An
  effort Claude chose stays.

## 0.3.16

- Sizing uses Jev 1.14 (`typesafe/jev-1.14`), at the same price as 1.13.
- The default Codex model for everyday work is `gpt-6.1-sol`, Codex's
  current default; `gpt-6-sol` is now its previous generation. Overrides set
  with `/mynameisjev:codex set` are unchanged.
- `mynameisjev:tiny` runs Haiku at low effort. Haiku 5.5 takes an effort
  setting; it defaulted to medium.
- Each session keeps its own route. With two sessions open, a prompt in one
  no longer lifts hand-off enforcement or the Codex edit guard in the other,
  and each status line shows its own session's route.
- Hooks that update the state file at the same time no longer lose each
  other's changes: a write merges into the file's current contents. State
  and shared cache files are written to a temp file and renamed into place,
  so a reader never sees a half-written file.
- A Jev size answer with no confidence counts as unsure instead of failing
  the hook after counting the message.

## 0.3.15

- The completeness check now reads the files Claude edited this turn (Edit,
  MultiEdit, Write, NotebookEdit). Edits count as evidence that a part was
  done, so finished work the reply does not mention is no longer flagged.
  Each edited file (up to 8) also gets a yes/no on whether the request
  needed it, and files that look unrelated are quoted in the block reason.
  `/mynameisjev:status` counts these blocks.

## 0.3.14

- `/mynameisjev:report` shows Jev calls and cost per feature: sizing, the
  completeness check, `decide`, `compare` and tiebreak. Cost recorded
  before this version shows as one `earlier` row.
- `decide` and `compare` now count toward the Jev cost; before, their calls
  were not recorded.

## 0.3.13

- Effort advice: the router's Jev call also scores the reasoning effort
  each message needs (low to xhigh). After 5 messages in a row needing
  less effort than the session's level, or 3 needing more, Jev suggests
  `/effort <level>`. The status line records the session's effort level for
  this, in `session-effort.json`.

## 0.3.12

- `/mynameisjev:tiebreak on` (opt-in): a Claude-only `jev-tiebreak` skill
  lets Claude ask Jev (`decide` or `compare`) at a reversible fork mid-task,
  then tell you the pick in one line. It asks you instead about product,
  security, data, cost or public API choices. Capped at 2 calls per turn;
  `/mynameisjev:status` counts them.
- The router records `promptAt` on every prompt, to mark the turn.

## 0.3.11

- `/mynameisjev:compare`: Jev scores 2 to 4 code variants (project files,
  line ranges, or versions Claude takes from the conversation) on up to 4
  criteria, picks the best overall, and flags a toss-up. Files outside the
  project are refused.

## 0.3.10

- `/mynameisjev:check on` (opt-in): a Stop hook asks Jev whether Claude's
  final reply covers each part of the request (list items, else sentences).
  If a part looks missed and Claude is not waiting on the user, Claude
  continues once with the missed parts quoted. Never blocks twice in a turn
  or on a failed call. `/mynameisjev:status` counts checks and continues.

## 0.3.9

- `/mynameisjev:decide`: Jev picks between 2 to 8 options, typed as
  `A | B -- criteria` or taken by Claude from the conversation, and shows
  each option's probability, a toss-up note when the top two are close, and
  the cost. Claude adds one line with its own reason, labelled as such.
- The Jev request moved into `jev-api.js`, shared by the router and decide.

## 0.3.8

- Codex steps hand-offs now happen. Near Claude's limit the note told
  Claude to hand self-contained steps to Codex, but Claude often made the
  edits itself, so Codex usage stayed flat and Claude hit its limit. The
  note is now a directive ("Delegate without asking", no edits through
  Edit/Write or Bash).
- `/mynameisjev:enforce on` also denies Claude's own Edit, Write and
  NotebookEdit calls while the message is routed to Codex, and gives the
  Codex companion command instead. The guard holds for the rest of the turn
  after a Codex task runs. Edits through Bash are not blocked.
- A threshold crossed mid-turn now sets the `→ codex steps` route, so the
  status line and the edit guard follow it.
- `/mynameisjev:report` counts Claude edits sent to Codex.

## 0.3.7

- Usage pace: the status line records 5h usage over time and shows
  `→100% ~40m` when the window would run out before its reset. From 60%,
  a pace that runs out within 90 minutes moves work to Codex early.
- When a turn ends because Claude hit its usage limit, a `StopFailure`
  hook sends a desktop notification. With auto-transfer on it first copies
  the session into Codex and names the `codex resume` command.
- New opt-in `/mynameisjev:enforce on`: general-purpose subagents that
  Claude starts without a model run on the Claude helper model Jev
  suggested for the message.
- Helpers carry a reasoning effort: `everyday` medium, `large` high, and a
  new `hardest` helper on Opus at extra-high effort (Haiku takes none).
- `/mynameisjev:report` counts subagent models set by enforce and turns
  that ended at the usage limit.

## 0.3.6

- `/mynameisjev:statusline install` also saves your previous status line in
  `~/.claude/statusline.jev-backup.json`, so `uninstall` can restore it
  after `~/.claude/mynameisjev` is deleted.
- `settings.json` is replaced in one step (temp file, then rename), and
  written through a symlink to its target.
- Install sets `refreshInterval` to 60 seconds on Jev's status line, and
  renders it once to warn when it doesn't work.
- New `/mynameisjev:statusline wrap --with-jev`: your status line plus the
  JEV segment on its own line.
- The status line shows `guard armed` when the cold-cache guard will block
  the next message.
- Follows `NO_COLOR`. Critical usage is bold red instead of blinking.
- Fits narrow terminals: drops the account name, then shortens the bars,
  then the reset times, using the `COLUMNS` Claude Code sets.
- Reads `~/.claude.json` only when it changes, and the Jev state once per
  render.

## 0.3.5

- New `/mynameisjev:statusline wrap`: keeps your own status line (its output
  is printed unchanged) while Jev records the usage and prompt cache data
  its features need. `install` and `wrap` switch between the two.
- `/mynameisjev:statusline install` works without an existing
  `~/.claude/settings.json`, and stops without changing a settings file it
  can't parse.
- `/mynameisjev:statusline` and `/mynameisjev:status` warn when a project's
  `.claude/settings.json` or `settings.local.json` sets its own `statusLine`,
  which hides Jev's there.
- Git status in the status line takes one `git status --porcelain=v2
  --branch` call instead of up to six.
- Removed the "current task" segment: Claude Code no longer writes the
  `~/.claude/todos` files it read.

## 0.3.4

- Session model advice: after 5 messages in a row sized for a cheaper model
  than the session's (or 3 for a stronger one), Jev suggests `/model` for
  the whole session.
- Compaction digest: a `PreCompact` hook saves your latest requests, the
  files edited and the end of Claude's last reply, and a `SessionStart`
  hook gives them to Claude right after the compaction.
- New `/mynameisjev:handoff`: Claude writes a note of the current task to
  `~/.claude/mynameisjev/handoffs/`, to `/clear` and pick it up later. The
  topic-shift notice mentions it.
- New opt-in `/mynameisjev:coldguard on`: blocks the first message after the
  prompt cache expired on a context of 100k tokens or more, once, so you can
  `/compact` or `/clear` first. The status line now records each session's
  cache expiry for it.

## 0.3.3

- Likely secrets (API keys, tokens, private keys, `password=...`-style
  values, credentials in URLs) are replaced with `[REDACTED]` before a
  message is sent to Jev or stored as the previous prompt.
- Per-project settings in `<project>/.claude/mynameisjev.json`:
  `"router": false` stops sizing (nothing is sent) in that project, and
  `"prefer"` overrides `/mynameisjev:prefer` there. A file that can't be read
  turns sizing off until fixed. The status line and `/mynameisjev:status`
  show it.
- Routing overrides: start a message with `+tiny`, `+everyday`, `+large`,
  `+hardest`, `+codex` (or `+codex:<size>`) or `+claude` to route it without
  a Jev call. They work without an API key and in projects with sizing off.
- New `/mynameisjev:report`: notes given vs hand-offs that ran, per Claude
  helper and Codex, and the tokens `mynameisjev:*` subagents used per model
  (read from their transcripts by a new `SubagentStop` hook).

## 0.3.2

- New `/mynameisjev:prefer codex`: routes work to Codex first at any Claude
  usage (whole self-contained tasks, and the self-contained steps of work
  that needs the conversation). Tiny jobs stay on Claude and a busy Codex
  falls back to Claude. `/mynameisjev:prefer claude` restores the default.
  The status line shows `codex-first` while it's on.

## 0.3.1

- Default Codex models now use the GPT-6 line: `gpt-6-luna` for tiny tasks
  (was `gpt-5.6-luna`) and `gpt-6-sol` for everyday tasks (was
  `gpt-5.6-terra`). Large and hardest stay on `gpt-6-astra`. Custom models set
  with `/mynameisjev:codex set` are unchanged.

## 0.3.0

- The status line shows where the latest message went, after the JEV state:
  `→ opus` (the session's own model), `→ sonnet?` or `→ codex gpt-6-sol?`
  (suggested), and `→ sonnet ✓` or `→ codex gpt-6-sol ✓` once the hand-off
  actually ran. The usage watch hook detects Codex companion tasks and
  `mynameisjev:*` subagents as they run.

## 0.2.0

Claude usage limits are handled well before 100%:

- Thresholds lowered: work moves to Codex from 80% Claude plan usage (was
  85%), the warning and `/codex:transfer` suggestion come at 85% (was 90%),
  and auto-transfer starts at 90% (was 95%).
- New mid-turn usage watch (PostToolUse hook): usage is checked after every
  tool call, so a long Claude turn that crosses a threshold is caught before
  it runs out, not at the next message.
- Messages that need the conversation can't go to Codex whole; above 80%
  Claude is now told to hand their self-contained steps to Codex instead of
  getting no note.
- The `codex resume` command from an automatic transfer gets its own line in
  the notice and stays on the status line's Codex line for 5 hours.

## 0.1.2

Security fixes:

- The update check validates git remotes and refs taken from third-party
  marketplace files before passing them to `git ls-remote`, so a value like
  `--upload-pack=...` can't run a command.
- On Windows, only `.cmd`/`.bat` shims run through the shell, and only with
  arguments free of shell metacharacters; real executables run directly.
- The `/mynameisjev:*` commands can only be run by you, not invoked by
  Claude, since they pass their arguments to a shell.

## 0.1.1

- Status line shows the router state and whether OpenRouter access works
  (`JEV ✓`, `JEV no key`, `JEV HTTP 401`, `JEV off`), based on the router's
  last Jev call.

## 0.1.0

First release as a Claude Code plugin.

- Jev sizing on every prompt, with model-aware delegation notes for the
  `mynameisjev:tiny`, `:everyday` and `:large` helper agents.
- Topic-shift notices.
- Codex routing, usage limits and model choice per size, active only when the
  Codex plugin and CLI are present.
- Claude and Codex plan usage notices; optional auto-transfer into Codex.
- Status line with Claude usage and an optional Codex line, installed with
  `/mynameisjev:statusline install`.
- Opt-in sync (Codex AGENTS.md from CLAUDE.md), caveman, and daily update
  checks.
- Linux, macOS and Windows support.
