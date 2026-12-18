# Second Look: Usage & Technical Guide

[Back to the overview](../README.en.md) · [简体中文](TECHNICAL.zh-CN.md)

`dsh-second-look@0.1.7` · Node.js `^22.19.0 || >=24.0.0`

The host and Web client were tested on DSH `0.3.0-rc.4`, with regression checks on `0.2.1-rc.5` and `0.2.2-rc.5`. Second Look uses the available tool declaration and model catalog APIs. Installation and activation have no DSH version ceiling.

Before exempting routine reads and ordinary edits, Second Look checks the dispatched definition and parameter contract. Its own `second_look_finalize` is exempt by rule only in Routine review. When the host exposes per-registration provenance, both tiers verify the registration record and active fiber, and where agent presets are supported also compare the definition, active fiber and lease scope with the preset; a shadowed tool, mismatched source, global fallback or changed contract goes to review. Without per-registration provenance, Enhanced review sends these calls to the reviewer model. Routine review trusts plugins installed by the user in the active preset (active global loader entries on older hosts) and checks the active official module, tool name, contract and scope. The specific registrant cannot be verified in this case; detectable agent shadows and preset-to-global fallbacks go to review. An unfamiliar name alone does not trigger manual confirmation.

Second Look simulates `apply_patch` operations sequentially against the host's actual matching rules per host file identity (`targetKey`) and computes impact from the resulting before/after lines, so edits under `a.txt` and `./a.txt` count together when both resolve to the same file; loose whitespace, Unicode-punctuation matches and CRLF line endings are measured by actual matched lines. Before execution it inspects up to 8 distinct local paths. Exceeding that limit, failing to verify file identity or failing to compute actual impact reliably sends the entire call for review. Delivery checks retain paths beyond the limit, apply a separate collection budget and report gaps.

Actual impact is measured from the line bytes removed by the simulated result rather than estimated from the patch text: clearing an existing non-empty file signals `mass-clear`, replacing most of its content signals `important-replacement`, and adding over an existing non-empty file is reviewed as an overwrite. Small edits and writes to verified empty files remain eligible for exemption. If impact cannot be verified safely, the call goes to review without a claim that the file is cleared. Remote actions never use local files at matching paths for exemptions or follow-up evidence.

Approvals bind to the tool definition, execution host and working directory. A detectable change before dispatch invalidates the approval. Explicit or inherited remote targets and persistent terminals with no known current directory cannot use the local session directory for evidence. Enhanced delivery checks report gaps for those operations even after switching back to the local machine.

On DSH 0.3, see **Settings → Second Look → Approval history** for review details. Second Look keeps native approval events and avoids adding custom events that could interfere with session recovery.

## How It Works

- **Two Per-Session Review Tiers**: Selected per conversation from the composer permission menu. Subagents use their parent session’s review settings. Switching tiers cancels pending reviews and invalidates cached approvals for the session and its descendants.
  - **Routine review** (preset ID `second-look-daily`): Prioritizes low interruption. Allows routine reads, ordinary small edits, ordinary new-file writes, and ordinary writes to verified empty files by rule after contract, preset-scope, and official-module checks (per-registration provenance is still verified strictly when the host exposes it). Large patches or patches with impact that cannot be reliably verified, whole-file overwrites of existing non-empty files, deletes, sensitive files, shell commands, network actions, and shadowed tools are still reviewed; high-risk deletions, critical overwrites, suspicious shell commands, and apparent credential exfiltration are sent to the reviewer model, with up to 1 read-only evidence round.
  - **Enhanced review** (preset ID `second-look-strict`): Keeps provenance strictly fail-closed; without host per-registration provenance, even routine reads and edits are sent to review instead of trusting module-list presence alone. Adds inspection of file diffs, scripts, outbound network actions, and persistence mechanisms, with up to 3 read-only evidence rounds plus file-batch code review before execution and before delivery.
- **User-Configured Independent Reviewer**: You explicitly configure the reviewer route (`reviewerModelProvider`, `reviewerModel`, and optional `reasoningEffort`), and the plugin does not fall back to the active working model. Enhanced review can use a separate route or inherit the base route when left empty. API credentials remain managed by the DSH host; local plugin settings do not store secret keys. Reviewer responses resolve to four structured verdicts: `allow`, `ask_user`, `deny`, or `need_evidence`.
- **Each approval is valid for one call**: Each approval token is bound to six fields—execution token, call ID, session ID, tool name, argument digest, and configuration version—and is consumed once at dispatch, blocking cross-call replay or post-approval argument changes.
- **Host Locale Synchronization**: Client settings, session permission menus, review prompts, block notices, and finalize reports follow the active DSH host language (English / Simplified Chinese).
- **Main model requests and review evidence**. Routine review passes main model requests through as written. Enhanced review checks them against known credential patterns and tries to continue with a redacted copy when disclosure is unauthorized. The first redacted request can reduce prompt cache reuse. Both tiers replace matched sensitive content in arguments, context, and diffs with `[REDACTED]` before sending them to the independent reviewer.
- **Switching tiers during a conversation**. Each new main model request follows the tier active when it starts, including requests after tool results in the same turn. A pending Enhanced request still follows Enhanced privacy rules. Pending decisions and disclosure grants tied to work awaiting completion are invalidated on a switch. The desktop and web composer displays a notice when it observes a switch from Enhanced to Routine in the current conversation.

---

## Local Build & Trial Setup

Desktop users can [install the prebuilt plugin](../README.en.md#download-and-install). Follow the build steps below if you are modifying the source.

### 1. Install Dependencies & Build

From the plugin source directory, run:

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
```

The default tests use pinned 0.2 dependencies and simulate 0.3 tool interfaces and new session origins. To test with native 0.3 sessions and patch matching, set `SECOND_LOOK_DSH_03_ROOT` to a trusted, unpacked DSH 0.3 runtime directory containing `package.json` and `node_modules/@deepseek-ai`. Run `pnpm exec vitest run test/dsh-03-compat.spec.ts` and check the host version in the output. The tool bus and reviewer responses remain simulated.

You can also run `pnpm lint` during local development. The directory ships `cordis.patch.yml` (declaring plugin ID `dsh-second-look`) alongside brand assets (`assets/readme/hero.png` and `assets/brand/logo.png`).

### 2. Local Mounting & Reviewer Setup

1. **Mount the Plugin**: Install or link the plugin from its local directory using the DSH plugin manager.
2. **Choose a reviewer model**: Open **Settings → Second Look** in the DSH client. Under **Review settings**, pick or manually enter `reviewerModelProvider` and `reviewerModel`, along with optional reasoning effort and evidence/timeout budgets. Configure provider API credentials in the host's own model settings. Saved plugin settings are written atomically to `$DSH_HOME/second-look/settings.json`.
3. **Check that the plugin is enabled**: Choose **Routine review** or **Enhanced review** from the session permission menu in the composer bar, ask the AI to read a file, and check **Settings → Second Look → Approval history** to confirm a record appears. This step only verifies plugin wiring and audit recording; it does not measure reviewer decision accuracy.

---

## Audit History & `second_look_finalize`

### Audit Retention

**Settings → Second Look → Approval history** provides two views with search, outcome filtering, redacted JSON export, and per-scope clearing:

- **Recent activity**: Keeps up to **500** recent review events in memory for the current host process; cleared on restart.
- **Denials and blocks**: Persists up to **100** recent denied or blocked event summaries on disk (`$DSH_HOME/second-look/blocked-audit.json`) across restarts; routine approvals do not consume these slots.

### Pre-Delivery Check (`second_look_finalize`)

In **Enhanced review**, agents can call `second_look_finalize` before final delivery to re-hash modified files and produce a four-bucket summary:

- **Reviewed (`reviewed`)**: Files whose current content hash matches a valid batch review.
- **Pending (`pending`)**: Modified files without a valid batch review or modified again after review.
- **User-Allowed (`userAllowed`)**: Individual tool actions explicitly approved by the user through host prompts.
- **Coverage Gaps (`gaps`)**: Binary files, files exceeding count or size budgets, deleted files, or untracked non-Git changes.

Because the host has no end-of-turn hook capable of blocking final assistant text, `second_look_finalize` relies on the agent calling it voluntarily and cannot prevent final text output. Receiving a final assistant reply does not mean all file modifications passed review.

---

## What can slip through?

1. **No OS Sandbox**: The plugin operates at the DSH application and tool-dispatch layer, not as an operating-system or kernel sandbox. When disabled or unmounted, sessions use native host permissions. Reviews also evaluate a call-time snapshot, leaving a race window if external processes modify files before execution completes.
2. **Model Misjudgment & Pending Full Acceptance**: Review quality depends on the configured language model, which can produce both false positives (blocking benign actions) and false negatives (missing obfuscated or indirect risks). Automated tests verify state transitions, rules, and dispatch guards; end-to-end host upgrade testing and comprehensive accuracy validation with live models have not yet been completed.
3. **Incomplete I/O Coverage**: Only actions routed through governed DSH tool-dispatch seams in gated sessions are inspected. Direct unmanaged Node I/O, direct adapter network traffic, third-party plugin I/O, and peer sessions running under native non-gated presets are outside its scope.
4. **Voluntary `second_look_finalize` & Per-File Batch Reuse**: `second_look_finalize` cannot block final text emission, and batch review reuse validates content hashes per individual file (within file-count and byte budgets) without re-evaluating newly formed cross-file interactions among previously reviewed files.
5. **Secret detection and Enhanced outbound checks**. Scanning relies on finite pattern rules, including private-key blocks, known token prefixes, JWTs, Bearer headers, and `KEY=VALUE` assignments. Other secret formats, natural-language confidential text, or encoded payloads may be missed. DSH loads attachment bodies after the outbound check. Enhanced review blocks the original request when sensitive content matches and disclosure is unauthorized. It continues with a redacted copy that passes a second check or returns a block error for that request. Tool-level `ask_user` uses the host approval dialog. The independent reviewer makes outbound disclosure decisions. Reviewer requests that still contain matched sensitive content after redaction are blocked without a recursive review.
6. **Settings and audit endpoints** accept loopback requests from a DSH-authenticated owner. Hosts with route authentication pass the admitted identity to the handler. On older hosts, the handler checks admission through Connection before reading views or parsing request bodies.
7. **Latency & Token Cost**: Calling an independent reviewer model and running automated evidence rounds add latency and token usage to governed turns.

---

## Provenance & License

Distributed under the **Apache-2.0** license; see [LICENSE](../LICENSE). This project incorporates and adapts code from the following sources:

- **Upstream Foundation**: Core review state machine, prompt structure, and audit foundations derived from [dsh-auto-review](https://github.com/PerryLink/dsh-auto-review) `0.15.0` (Tag `v0.15.0`, Apache-2.0).
- **Inspection Rules & Settings Patterns**: Sensitive-marker detection, shell-risk regular expressions, path inspection, and client settings patterns ported and adapted from `dsh-heavy-approval` (derived from `dsh-smart-approval`, Copyright (c) 2026 JimDeng891, MIT).
- **Permission Selector UI**: Session permission menu components adapted from DeepSeek Harness `packages/client/ui-permission-presets` (Copyright (c) 2026 DeepSeek, MIT).

For module-level modification notes and source attributions, see [THIRD-PARTY-SOURCES.md](../THIRD-PARTY-SOURCES.md) and [LICENSE](../LICENSE).

## Identity change in 0.1.0

Install as `dsh-second-look`. Settings and retained audit history live under `$DSH_HOME/second-look`; choose `second-look-daily` or `second-look-strict` per conversation. Old package IDs, settings, history and permission presets are not imported or aliased. Reconfigure the reviewer after installation. Existing non-empty whole-file writes are reviewed; ordinary new-file writes and small edits remain eligible for exemptions. Sensitive batch files are omitted with explicit coverage gaps.
