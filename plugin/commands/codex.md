---
description: Show or change Codex write access or the model and effort per task size
argument-hint: [show | set <tier> <model> [effort] | reset | access [full | sandbox]]
allowed-tools: Bash(node:*)
disable-model-invocation: true
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/jev-cli.js" codex $ARGUMENTS`

Show the output above to the user exactly as printed, including any WARNING line. Do not summarize it or add commentary.
