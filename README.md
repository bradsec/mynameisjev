# mynameisjev

[![CI](https://github.com/bradsec/mynameisjev/actions/workflows/ci.yml/badge.svg)](https://github.com/bradsec/mynameisjev/actions/workflows/ci.yml)

<p align="center">
  <img src="mynameisjev.png" alt="My Name is JEV" />
</p>

A Claude Code plugin that sizes every message you send and tells Claude when
a cheaper model, a stronger one, or Codex would handle it better.

It asks [Jev](https://openrouter.ai/docs/guides/community/jev), TypeSafe's
structured decision model on OpenRouter, a few typed questions about your
message (how big is the job, does it need the earlier conversation, will it
produce bulky output, is it coding, is it a new topic) and turns the answers
into a short routing note for Claude. One Jev call costs about $0.00002.
Jev gets up to 1,000 characters of your instruction text, with code blocks,
long pasted runs, emails, URLs, IP addresses, phone numbers and full paths
replaced (see [Privacy](#privacy)).

## Features

- **Model-aware delegation.** Knows which Claude model the session runs and
  only suggests a helper (`mynameisjev:tiny` on Haiku at medium effort,
  `:everyday` on Sonnet at medium effort, `:large` on Opus at high effort,
  `:hardest` on Opus at extra-high effort) when it is cheaper, stronger, or
  keeps bulky output out of your main context. Jev uses Fable only when you
  request it with `+fable`, ask for it in plain language, or select it with
  `/model`. `+fable` delegates to a general-purpose Fable subagent unless
  the session already runs Fable. Tiny jobs and
  jobs that need the conversation stay put. `/mynameisjev:enforce on` makes
  general-purpose subagents use the suggested model.
- **Topic-shift notices.** Tells you when a message starts an unrelated task,
  so you can `/clear` instead of paying for stale context.
  `/mynameisjev:handoff` saves a note of the old task first.
- **Session model advice.** After several messages in a row sized for a
  cheaper (or stronger) model than the session's, suggests `/model` for the
  whole session.
- **Compaction digest.** After a compaction, gives Claude your latest
  requests, the files it edited and how its last reply ended, in case the
  summary dropped them.
- **Codex routing (only if you use Codex).** With the Codex plugin installed,
  self-contained coding work goes to a Codex model picked by size, and all
  self-contained work moves to Codex when your Claude plan runs low.
- **Status line (optional).** Router state and OpenRouter access, context,
  Claude 5-hour and 7-day usage, cache health, git, cost, plus a Codex usage
  line when Codex is available.
- **Quick decisions.** `/mynameisjev:decide` asks Jev to pick between
  options you type, or the ones the conversation is weighing, and shows the
  probability of each. `/mynameisjev:compare` scores 2 to 4 code variants
  on a few criteria. See [Decide](docs/reference.md#decide) and [Compare](docs/reference.md#compare).

Everything else is opt-in (see [Optional features](docs/reference.md#optional-features)).

## Requirements

- [Claude Code](https://code.claude.com/docs) on Linux, macOS or Windows
- Node.js 22 or later on your `PATH`
- An [OpenRouter API key](https://openrouter.ai/keys) in `OPENROUTER_API_KEY`
- Optional: the [Codex CLI](https://github.com/openai/codex) and the
  [Codex plugin for Claude Code](https://github.com/openai/codex-plugin-cc),
  logged in to a ChatGPT plan

## Install

[Install Node.js](docs/reference.md#1-nodejs) and
[set your OpenRouter API key](docs/reference.md#2-openrouter-api-key).
Restart Claude Code after setting the key.

In Claude Code:

```text
/plugin marketplace add bradsec/mynameisjev
/plugin install mynameisjev@mynameisjev
/reload-plugins
/mynameisjev:on
```

`/mynameisjev:on` warns if it can't see `OPENROUTER_API_KEY`.

This marketplace is third-party, so Claude Code doesn't update the plugin in
the background. Update with `/plugin update mynameisjev@mynameisjev`, or turn
the update check on (`/mynameisjev:update on`) to be told when a release is
out.

See the optional setup for the [status line](docs/reference.md#4-status-line-optional)
and [Codex](docs/reference.md#5-codex-optional). Run `/mynameisjev:statusline uninstall`
before removing the plugin if you installed the status line. See [Files](docs/reference.md#files)
for the local data left behind.

## Quick start

Run `/mynameisjev:status` in Claude Code to see the router state, feature settings
and usage statistics. Send a task, then run `/mynameisjev:report` to see how
many routing notes led to hand-offs.

## Usage

- [Commands](docs/reference.md#commands) and [usage report](docs/reference.md#report)
- [How routing works](docs/reference.md#how-routing-works), [overrides](docs/reference.md#overrides) and [Codex hand-offs](docs/reference.md#claude-leads-codex-builds)
- [Per-project settings](docs/reference.md#per-project-settings) and [platform notes](docs/reference.md#platform-notes)

### Optional features

These features are off by default.
`/mynameisjev:sync on` **replaces** `~/.codex/AGENTS.md` and keeps one
backup as `AGENTS.md.jev.bak`. Auto-transfer copies sessions to Codex.
`/mynameisjev:update` applies updates. Use `--check` to report them only.

### Full access for Codex writes

`/mynameisjev:codex access` shows the current mode. The default is
`sandbox`. Use `/mynameisjev:codex access full` to let Codex handle web,
device, Docker and VM steps with `--write`, including access to `/dev/kvm`
when your account has permission. `/mynameisjev:codex access sandbox`
restores the default for future tasks. Tasks without `--write` stay read-only.

**Full access applies to all projects.** Jev runs `codex exec` with your
full rights, no sandbox and no approval prompts. A bad brief or prompt
injection can change any file you can access, use the network or control
your VMs.

See [Codex write access and background jobs](docs/reference.md#full-access-for-codex-writes).

## Privacy

- Jev's own status line (outside wrap mode) checks OpenRouter's `/api/v1/key`
  and `/api/v1/credits` with your key at most once a minute while the router
  is enabled and a key is set. It caches USD figures and a short key
  fingerprint locally. For non-USD display, Jev requests USD exchange rates
  from Frankfurter daily, without sending a key or user data. After a
  failed request, Jev waits an hour before trying again.
- Jev receives up to 1,000 characters of your instruction text. Code blocks,
  runs of eight or more non-empty lines beyond their first three, emails,
  URLs, IP addresses, phone numbers and full paths are replaced with
  placeholders or basenames; a code block's placeholder keeps its line count
  and a one-word language label such as `js`. The previous message used for
  topic-shift detection is sanitized the same way and stored locally in that
  form. This cannot be
  turned off while sizing is on. `/mynameisjev:off` stops router sends
  everywhere; `"router": false` stops them in one project.
- Check, decide, compare and tiebreak still send content as before, with
  likely-secret redaction but without strict router sanitization.
- With `/mynameisjev:check on`, each turn's request and Claude's final reply
  go to OpenRouter and TypeSafe, with that redaction.
- With `/mynameisjev:tiebreak on`, Claude may send the options or code it is
  choosing between, with a short summary of the task, as `decide` and
  `compare` do.
- `/mynameisjev:compare` sends the code it compares (file contents, or
  snippets Claude adds) to OpenRouter and TypeSafe, only when you run it,
  with the same redaction. It reads only files inside the project.
- `/mynameisjev:decide` sends its options, criteria and any context Claude
  adds to OpenRouter and TypeSafe, only when you run it, with the same
  redaction.
- Likely secrets are replaced with `[REDACTED]` first: common API key and
  token formats (OpenAI, Anthropic, OpenRouter, GitHub, AWS, Slack, Google,
  Stripe, JWTs, bearer tokens), private key blocks, credentials in URLs, and
  values assigned to names like `API_KEY`, `password` or `client_secret`.
  This is pattern matching, so a secret in an unusual format can still get
  through; turn sizing off for projects where that matters.
- The previous message is kept locally in `~/.claude/mynameisjev/state.json`.
- OpenRouter's general policy says it does not store prompts unless you opt in,
  but neither OpenRouter nor TypeSafe documents retention for the Jev decisions
  API, so treat sent text as shared with both.
- Nothing else leaves your machine except the calls the optional features
  make (GitHub release checks, marketplace refreshes, Codex).

## Development

```bash
npm test                      # node:test suite, no dependencies
claude plugin validate .      # marketplace manifest
claude plugin validate plugin # plugin manifest
```

To try local changes: `/plugin marketplace add /path/to/mynameisjev`, then
install `mynameisjev@mynameisjev`.

CI runs the tests on Linux, macOS and Windows with Node 22 and 26, and
validates the manifests.

See the [release and drift check instructions](docs/reference.md#development).

## Support

If you find this useful, please consider starring the repository. It helps others discover the project. You can also show your support for the development of this project through [Ko-fi](https://ko-fi.com/bradsec).

[Report a problem on GitHub](https://github.com/bradsec/mynameisjev/issues).

## Credits and acknowledgements

- **[Jev](https://openrouter.ai/docs/guides/community/jev)** by TypeSafe sizes messages through [OpenRouter](https://openrouter.ai/). It is a hosted service.
- **[Codex CLI](https://github.com/openai/codex)** and **[Codex plugin](https://github.com/openai/codex-plugin-cc)** by OpenAI, Apache-2.0. Handle delegated tasks.
- **[RTK](https://github.com/rtk-ai/rtk)** by the RTK team, Apache-2.0. Optional command output filtering.

## License

[MIT](LICENSE)
