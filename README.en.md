# Second Look · 过目

<p align="center">
  <img src="./assets/readme/hero.png" width="100%" alt="Second Look · 过目 Brand Banner" />
</p>

<p align="center">
  <a href="README.en.md">English</a> · <a href="README.md">简体中文</a>
</p>

<p align="center">
  <a href="https://github.com/MaRi23333/dsh-second-look/actions/workflows/ci.yml"><img src="https://github.com/MaRi23333/dsh-second-look/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue.svg?style=flat-square" alt="License: Apache-2.0" /></a>
  <img src="https://img.shields.io/badge/DeepSeek%20Harness-0.2%20%7C%200.3%20%7C%200.4--rc-4d6bfe?style=flat-square" alt="DeepSeek Harness 0.2 / 0.3 / 0.4 RC" />
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Anthropic-Boycott-c82026.svg?style=flat&amp;labelColor=404040" alt="Anthropic | Boycott" />
  <img src="https://img.shields.io/badge/Claude-Not%20Welcome-c82026.svg?style=flat-square&amp;labelColor=404040" alt="Claude | Not Welcome" />
  <img src="https://img.shields.io/badge/AI%20Research-Freedom%20First-168039.svg?style=flat-square&amp;labelColor=404040" alt="AI Research | Freedom First" />
</p>

**Usually work in Full access, but want a second opinion before your agent overwrites a file?**

In [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH), choose **Routine review** from the permissions menu in the message box. Your agent has the same filesystem access as in Full access mode. Routine reads and small in-workspace edits such as reading project docs or creating a new guide usually continue without stopping after parameter-contract, active-preset-scope, and official-module checks: when the host exposes per-registration provenance it is verified strictly, and on hosts without that capability yet Routine review trusts plugins the user has installed in the active preset (active global loader entries on older hosts). The specific registrant cannot be verified; detectable agent shadows and preset-to-global fallbacks still go to review. Whole-file overwrites, deletes, large patches or patches with impact that cannot be reliably verified, sensitive files, shell commands, and network actions still go to the reviewer model. If it tries to overwrite the entire README, a reviewer model you choose checks the action first. The reviewer can allow it, block it, or ask you to decide in DSH.

## Which review plugin fits your workflow?

If you want an AI to review shell commands while you approve file writes yourself, the upstream [dsh-auto-review](https://github.com/PerryLink/dsh-auto-review) plugin lets you set a policy for each tool. Second Look’s presets let you choose by task. Routine review keeps interruptions to a minimum: routine reads and small edits that pass contract, preset-scope, and official-module checks run directly, with the same strict check when the host exposes per-registration provenance. Switch that session to **Enhanced review** when you want a closer look at diffs or scripts; Enhanced review keeps provenance strictly fail-closed, so without host per-registration provenance even routine reads and edits go to the reviewer instead of trusting module-list presence alone. Sessions left in DSH’s built-in Full access mode keep their usual behavior.

**Stepping away from your desk?** Pair Second Look with [ServerChan Watchdog](https://github.com/MaRi23333/dsh-serverchan-watchdog). Once configured, it sends a phone notification when a tool approval has been waiting in DSH longer than your chosen delay (five minutes by default). Return to DSH to approve or decline.

> **0.1.9** supports default tool-free inline review on DSH `0.4.0-rc.1` and remains compatible with DSH `0.3.0-rc.4` and the 0.2 series. Configure a reviewer model you trust before use.

## Download and install

The **0.1.9** installation options below cover the host versions listed above.

1. In the sidebar, open **Plugins → Add plugin** and enter `dsh-second-look@latest`. To install this version specifically, enter `dsh-second-look@0.1.9`.
2. Select **Enable now** after installation. If a restart is requested, choose **Quit** from the application menu and reopen DSH.
3. Look for **Settings → Second Look** to confirm it is enabled.

**Prefer a download?** [Download dsh-second-look-0.1.9.tgz](https://github.com/MaRi23333/dsh-second-look/releases/download/v0.1.9/dsh-second-look-0.1.9.tgz). Leave it packed and enter its full path in the same **Add plugin** box, then enable it as above. [View on npm](https://www.npmjs.com/package/dsh-second-look)

<details>
<summary>Install with the desktop CLI</summary>

Start DSH Desktop once, select **Manage dsh Command… → Install** from the application menu, then quit the app. In a new terminal, run:

```sh
dsh plugin --profile desktop add dsh-second-look@0.1.9
dsh plugin --profile desktop list
```

Once you see `dsh-second-look@0.1.9`, reopen Desktop and enable the plugin. Use the `dsh` command bundled with Desktop; a standalone CLI installed with npm or run with `npx` cannot manage desktop plugins.

</details>

## Why was a request blocked?

<p align="center">
  <img src="assets/readme/approval-history.png" width="900" alt="Second Look approval history in use: denied and blocked events with reason summaries, search and outcome filters, plus refresh, export logs, and clear controls" />
</p>
<p align="center"><em>Open Denials and blocks to see why each of these requests was stopped before it was sent.</em></p>

Search events, filter by outcome, refresh, export redacted JSON, or clear the current category. Recent activity keeps the latest 500 events for the current process. Denials and blocks separately retains the latest 100 event summaries across restarts; routine approvals do not use those slots.

## Choose the review depth for the task

Open the permissions menu in the message box and choose Routine or Enhanced review for this session.

| Tier | Best suited to | How it reviews |
| --- | --- | --- |
| **Routine review** | Everyday development and tool use | Prioritizes low interruption: routine reads and small in-workspace edits pass by rule after contract, preset-scope, and official-module checks (per-registration provenance is still verified strictly when the host exposes it). Large patches or patches with impact that cannot be reliably verified, whole-file overwrites of existing non-empty files, deletes, sensitive files, shell commands, network actions, and shadowed tools go to the reviewer, which can make one more round of read-only checks. |
| **Enhanced review** | Tasks needing closer inspection of code changes, scripts, or outbound actions | Keeps provenance strictly fail-closed: without host per-registration provenance, even routine reads and edits go to the reviewer rather than trusting module-list presence alone. Adds inspection of diffs and scripts, up to three rounds of read-only checks, and a tool the agent can use to see which files have been reviewed before it finishes. |

Routine review passes main model requests through as written. Enhanced review checks them for sensitive content and uses a redacted copy when possible. Both tiers redact matched evidence before sending it to the independent reviewer. When you switch from Enhanced to Routine, the composer warns that future requests may send sensitive content from the conversation history as written.

You choose the reviewer model, and Enhanced review can use a separate one. Subagents use the review settings of their parent session. The interface and prompts follow the host's English or Simplified Chinese language setting.

## Try it

1. **Choose a reviewer:** open **Settings → Second Look → Review settings** and select a provider and model. Tool arguments, relevant context, and parts of code diffs may be sent to that model for review. The plugin cannot redact all sensitive content.
2. **Select a tier:** choose **Routine review** or **Enhanced review** from the composer permission menu. Ask the AI to read a file, then look for the result in Approval history.

## Before you start

- **The reviewer can miss things.** It may allow a risky action or block a harmless one. Calling the reviewer also takes time and uses extra tokens.
- **Only some actions are checked.** In sessions with review enabled, Second Look checks tool calls that go through DSH approval. It cannot stop another plugin from accessing files or the network directly. It does not replace an OS sandbox.
- **Rule-based exemptions check tool provenance by tier.** Routine reads, new files and ordinary edits check the dispatched definition and parameter contract. Both tiers strictly verify per-registration provenance when the host exposes it. Without it, Enhanced review sends these calls to the reviewer model. Routine review trusts plugins installed by the user in the active preset and checks the active official module, scope, tool name and contract (active global loader entries on older hosts). The specific registrant cannot be verified in this case; detectable agent shadows and preset-to-global fallbacks go to review. Second Look's own `second_look_finalize` is exempt by rule in Routine review. `apply_patch` impact is computed for each stage of actual DSH patch matching per host file identity (`targetKey`); if impact cannot be reliably determined, the call is sent to review.
- **Enhanced review can block a model request.** If a request contains matched sensitive content and disclosure is unauthorized, Second Look tries to redact it and checks the copy before sending. It returns a block error if it cannot safely send a copy. DSH approval dialogs are for tool calls.
- **The AI can reply before every file has been reviewed.** In Enhanced review, the agent has to run the final file check itself. You can ask it to list any files still awaiting review before it finishes.

See the [usage and technical guide](https://github.com/MaRi23333/dsh-second-look/blob/main/docs/TECHNICAL.en.md) for configuration, retention, and the full security boundaries.

## Origins and license

Second Look is adapted from [dsh-auto-review](https://github.com/PerryLink/dsh-auto-review), with code from dsh-heavy-approval and DSH's permission selector. The project uses **Apache-2.0**; included third-party MIT notices and source details are in [LICENSE](LICENSE) and [THIRD-PARTY-SOURCES.md](THIRD-PARTY-SOURCES.md).
