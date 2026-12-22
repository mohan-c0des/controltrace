# ControlTrace

**Deterministic security control readiness & evidence verification built natively on Atlassian Forge.**

> **Readiness Notice:** ControlTrace provides deterministic readiness evidence for human review. It is not a certification and does not guarantee compliance.

## Why ControlTrace Exists

Engineering and security teams write policies in **Confluence**, track remediation work in **Jira**, and merge code in **Bitbucket** or external Git repositories. When a SOC 2 audit or customer security review arrives, compliance and security managers assemble proof manually from screenshots, spreadsheets, and ticket exports—discovering missing owners, overdue SLAs, unapproved merges, or expired exceptions late, when fixes are expensive.

**ControlTrace turns written policies into explicit, versioned, testable rules evaluated deterministically against live Jira, live Confluence, live Bitbucket Cloud, and user-owned evidence—closing the full Control Assurance Loop inside Atlassian Cloud:**

1. **Define** policy statements, explicit Jira/Confluence/Ledger scopes, and declarative rule trees (`ALL` / `ANY` / `AT_LEAST` + `when` predicates) with live Scope Preview and non-persisted Dry-Run.

2. **Collect** real evidence page-by-page (streaming large scopes asynchronously via Forge `@forge/events` v2 queues) with record-level provenance (`live`, `imported`, or `manual`).

3. **Evaluate** deterministically using **four-outcome three-valued logic** (`pass`, `fail`, `unknown`, `not_applicable`) where missing, unreadable, empty, or truncated evidence **never** becomes a pass.

4. **Separate State from Confidence**: Control State (`blocked`, `degraded`, `insufficient_evidence`, `at_risk`, `ready_for_review`) and Evidence Confidence (`high`, `moderate`, `low`, `unknown`) are always computed and displayed as separate badges with explicit reasons.

5. **Triage & Govern** with a human in the loop: Confirm, Accept Risk (time-bounded), Mark False Positive (anchored to evidence `recordHash`—auto-reopens if evidence changes), Bulk Triage by rule, and scoped Exceptions (enforcing distinct approver and expiry).

6. **Remediate & Report** via two-step human-confirmed, idempotent writes: draft a minimal root-cause Jira repair plan first (zero writes), execute only after explicit confirmation, and publish a versioned Confluence Evidence Package (with offline Markdown & Printable PDF fallbacks).

7. **Recheck & Monitor** continuously with Before/After Diffs, live Jira Stale-Evidence Triggers, and opt-in hourly Scheduled Drift Detection—without ever rewriting audit history.

## Quick Links for Judges

| Resource | Link / Location | 
| ----- | ----- | 
| **Atlassian Forge Distribution Install Link** | [`installation link`](https://developer.atlassian.com/console/install/8e18d440-683d-4451-b434-0b46f6632733?signature=AYABeDjDBTtIphgMAtTBioxk9dwAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucB%2BfyXWNtXXMrdbbd2Yk%2BiKgAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDN0WOeaXdyNWpbUYmgIBEIA7sFXi%2FETMVLk9%2B42J8KGjDpWxAHFJrwnS8qTCk0BOEIfaVl3v3YG%2FMmaAGDhBEd5f00PqlIsItUQ64pYAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgFAm4%2BcqAi%2BDlU0GeWTx0%2BeAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMZnUIX5ASlTCVU9ZfAgEQgDvU1HxU91DxfcFBFsHJ8SFdIaiZYGVz8zfHhRn65Q2Uz5qJ65hQMkH6gby2TWRs6U2abtQjUSS1J3GMAAAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAXyAqditEO5u0p4%2FpBJDzqwAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAypRwTp7TWU7jMZhJ8CARCAOwQbvU4Q2PR0XZldUNc9v8jWxbf0wyNGdqiRekeB3AOvtfaDaEtXOX8BUirppMwbj%2B7wB2e6jX4B6DDdAgAAAAAMAAAQAAAAAAAAAAAAAAAAAA4wVNjIrSjZDqYU8OqoyIr%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADImj%2B8ZoeN5P0FfYbPjHve4lRXDT4FhiM3cDQKPwEapZGDgmNCcGHJ%2B9gRNNJdgafHhvpONaTPABDMGlzI2lKD%2B7IU%3D&product=jira&product=confluence) *(see [`docs/judge-setup.md`](docs/judge-setup.md) to generate & verify)* | 
| **Judge Setup & Verification Guide** | [`docs/judge-setup.md`](docs/judge-setup.md) | 
| **Demo Video (YouTube, < 5 min)** | [`Youtube demo`](https://youtu.be/pc0ItnAX2Lo?si=jyDUui5lJFzXO4_o) | 
| **Category** | Apps for Business Teams (Codegeist 2026) | 
| **Target Bonus Tracks** | **Best Agents (Rovo)** & **Best App with Atlassian MCP (`rovo:mcp`)** | 

## Architecture & The Real-Engine Rule

ControlTrace enforces a strict architectural invariant: **The engine is real. The Sample Pack is only data that flows through the public services.**

```
┌───────────────────────────────────────────────────────────────────────────┐
│  Atlassian Surfaces (Custom UI React + Vite Bundle + Guided Tour)         │
│  • jira:projectPage        (ControlTrace Full Workspace + Sidebar)        │
│  • jira:issuePanel         (Read-only Findings Inside Jira Issues)        │
│  • confluence:contentBylineItem (Linked Controls & Recheck on Policies)   │
│  • rovo:agent & rovo:mcp   (ControlTrace Advisor + 6 Grounded MCP Tools)  │
└────────────────────────────────────┬──────────────────────────────────────┘
                                     │ Typed Zod-Validated Envelopes
                                     ▼
┌───────────────────────────────────────────────────────────────────────────┐
│  Resolvers, Triggers & Async Queue Workers                                │
│  • src/resolvers/index.ts        (44 Zod-validated tenant resolvers)      │
│  • src/queue/consumer.ts         (@forge/events v2 chunked pagination)    │
│  • src/triggers/staleEvidence.ts (Jira issue/link change -> stale mark)   │
│  • src/triggers/scheduledDrift.ts(Opt-in hourly drift detection)          │
│  • src/rovo/actions.ts           (Shared Rovo & MCP tool handlers)        │
└────────────────────────────────────┬──────────────────────────────────────┘
                                     │ Orchestration
                                     ▼
┌───────────────────────────────────────────────────────────────────────────┐
│  Services Layer (src/services/*)                                          │
│  ControlService • EvaluationService • Remediation/Triage/Exception •      │
│  LedgerService (JSON + CSV) • BitbucketConnectionService •                │
│  PackInstallerService (public services only!) • AuditService              │
└───────────────────┬───────────────────────────────────────┬───────────────┘
                    │ Normalized Evidence[]                 │ Tenant KVS
                    ▼                                       ▼
┌─────────────────────────────────────┐  ┌──────────────────────────────────┐
│  Pure Domain Engine (src/domain/*)  │  │  Adapters & Integrations         │
│  ZERO Forge imports.                │  │  • Jira Cloud REST v3 (asUser)   │
│  ZERO knowledge of samples/packs.   │  │  • Confluence Cloud REST v2      │
│  100% unit & property-tested.       │  │  • Bitbucket Cloud v2 (optional) │
│  • 14 Declarative Rules (R01–R14)   │  │  • Tenant-Scoped Forge KVS       │
│  • 3-Valued Group Logic             │  │    `ct:{siteId}:...`             │
│  • State / Confidence / Priority    │  │                                  │
│  • Stable SHA-1 Finding Keys & Diff │  │                                  │
└─────────────────────────────────────┘  └──────────────────────────────────┘

```

### Forge Modules Used (9 Distinct Module Types)

| Forge Module | Key | Purpose | 
| ----- | ----- | ----- | 
| `jira:projectPage` | `controltrace-project-page` | Main ControlTrace workspace with sidebar navigation, Coverage Dashboard, Control Builder, Control Detail, Evidence Ledger, Connections, Audit Trail & Interactive Guided Tour. | 
| `jira:issuePanel` | `controltrace-issue-panel` | Compact read-only panel showing ControlTrace findings and rule checks directly inside Jira issues (`F16`). | 
| `confluence:contentBylineItem` | `controltrace-policy-byline` | Policy-page byline displaying linked ControlTrace controls, State/Confidence badges, page-level checks, and live Recheck (`F23`). | 
| `trigger` | `stale-evidence-trigger` | Lightweight product trigger on `avi:jira:updated:issue`, `avi:jira:created:issuelink`, and `avi:jira:deleted:issuelink` that marks impacted controls stale (`F18`). | 
| `scheduledTrigger` | `scheduled-drift-trigger` | Hourly opt-in background drift monitor evaluating subscribed controls and logging `drift_detected` audit events (`F21`). | 
| `consumer` | `controltrace-jobs-consumer` | `@forge/events` v2 async queue consumer (`controltrace-jobs`) for resumable, cancellable multi-page Jira scans (`F04`). | 
| `rovo:agent` | `controltrace-assurance-agent` | **ControlTrace Advisor** grounded Rovo agent constrained strictly to deterministic tool outputs (`F19`). | 
| `rovo:mcp` | `controltrace-mcp` | **ControlTrace MCP** exposing the exact same 6 allowlisted tools via Atlassian MCP (`F20`). | 
| `action` + `function` | `list-controls`, `check-control-status`, `find-control-drift`, `explain-control-finding`, `draft-repair-plan`, `confirm-repair-plan` | Shared deterministic contract ensuring UI, Rovo, and MCP return identical numbers, citations, and 2-step `planId` write confirmations. | 

## Judge Evaluation Paths (\~3 Minutes Each)

> Full step-by-step instructions (including screenshots checklist and troubleshooting) are in [`docs/judge-setup.md`](docs/judge-setup.md).

### Fast Path (About 3 Minutes — Sample Pack on Real Jira & Confluence Objects)

1. Install ControlTrace on your Jira (+ optional Confluence) Cloud site from the installation link.

2. Open any Jira project and select **ControlTrace** in the left project sidebar. *(Tip: click **Interactive Guide & Trace** in the dark-slate sidebar anytime for a 7-stage Control Lifecycle & 5-State Precedence walkthrough.)*

3. Go to **Start & Setup** $\rightarrow$ pick an existing Jira project (an empty project is recommended) and optional Confluence space $\rightarrow$ click **Load Sample Pack (1-Click)**.

   * ControlTrace creates real Jira issues, links, Confluence policy pages, Evidence Ledger PRs, and controls **C1–C4** via the public services—then verifies every control against golden expectations.

4. Go to **Controls** $\rightarrow$ open **"Critical security issues are owned, scheduled and linked" (C1)**.

5. Use the sticky inner Section Sidebar to jump straight to **Findings & Triage** $\rightarrow$ click **Inspect** on a failing issue to open the slide-over **Evidence Inspection Drawer** with clickable Jira citations.

6. Triage a finding (or use **Bulk Triage by Rule**), then open **Repair Studio** $\rightarrow$ **Step 1: Generate Draft Plan (Read-Only)** $\rightarrow$ check the confirmation box $\rightarrow$ **Step 2: Confirm & Execute** to create linked remediation work idempotently.

7. Open **Evidence Package** $\rightarrow$ publish a dated Confluence Evidence Report (or download the offline Markdown `.md` / Printable dossier).

8. Open one failing Jira issue in Jira, assign an owner (notice the **ControlTrace Findings** panel right inside the issue!), return to ControlTrace (notice the live **Evidence changed — Recheck** stale banner), and click **Run Live Recheck** to inspect the Before $\rightarrow$ After **Diff**.

### Engine Path (About 3 Minutes — Zero Sample Data Required)

1. Open **Start & Setup** $\rightarrow$ **2. Evaluate My Jira Project** (or click **Create Control** in the sidebar).

2. Choose **Live Jira Issues (C1)** (or C2/C3/C4/C5), select **any** existing Jira project on your site, and click **1. Preview Live Scope** to inspect exact JQL and matched issue counts.

3. Click **2. Dry-Run Preview** to evaluate live issues without persisting history, then **3. Save & Evaluate Control**.

4. Open a failing issue in Jira, fix a field (e.g., set an assignee or due date), return to ControlTrace, and click **Run Live Recheck** to watch that exact finding resolve in the Diff.

## Control Library (C1–C5) & Declarative Rule Engine

Every control is stored as versioned data (`v1`, `v2`, …) combining a scope and an arbitrary rule tree (`ALL`, `ANY`, `AT_LEAST(n)`, nested sub-groups, and optional `when` applicability predicates):

| Preset | Control Statement | Evidence Sources | Rules | 
| ----- | ----- | ----- | ----- | 
| **C1** | Every critical security issue must have an owner, due date, and linked remediation task, and meet its due date. | Live Jira | `R01`, `R02`, `R03`, `R05` | 
| **C2** | Every production authentication change must link to a Jira security issue and have security-reviewer approval before merge. | Live Jira + Evidence Ledger (JSON/CSV/Manual) **or** Live Bitbucket Cloud | `R09`, `R10`, `R11`, `R12`, `R13`, `R14` | 
| **C3** | Every security policy page must have a named `owner:<team>` label and be reviewed within the configured freshness window. | Live Confluence | `R02`, `R07` *(supports `0` days for instant mutation test)* | 
| **C4** | Every resolved incident must have a linked postmortem or follow-up task created within 14 days of resolution. | Live Jira | `R08` (`linked_item_timing`) | 
| **C5** | Every in-scope system must have a completed access review with a named reviewer within the last 90 days. | Evidence Ledger (CSV / JSON) | `R07`, `R01` | 

### Evidence Modes & Honest Confidence Caps

| Mode | Provenance Badge | Confidence Impact | 
| ----- | ----- | ----- | 
| **Live** (`jira`, `confluence`, `bitbucket`) | `● Live` | Eligible for **High** confidence when fresh, complete, and untruncated. | 
| **Imported** (`ledger` JSON / CSV) | `◆ Imported` | Transparently capped at **Moderate** with explicit reason (*"required evidence was imported, not live"*). | 
| **Manual** (`ledger` inline editor) | `✎ Manual` | Capped at **Moderate**, stamps `editedBy` and `lastEditedAt`, and logs before/after to the Audit Trail. | 
| **Sample data** | Display-only tag `Sample data` | Strictly ignored by the evaluator; flows through the exact same pipeline as user data. | 

## Rovo Advisor Agent & Atlassian MCP (`rovo:mcp`)

ControlTrace registers **ControlTrace Advisor** (`rovo:agent`) and **ControlTrace MCP** (`rovo:mcp`) backed by the exact same shared tool contract (`src/tools/contract.ts`):

* `list-controls` *(GET, read-only)* — Lists controls with deterministic state, confidence, priority, and actionable finding counts.

* `check-control-status` *(GET, read-only)* — Returns full state, confidence with reasons, scope summary, and cited findings.

* `find-control-drift` *(GET, read-only)* — Compares latest vs. previous evaluations to list resolved, introduced, and changed findings.

* `explain-control-finding` *(GET, read-only)* — Explains a specific finding with plain-language rule, record fields, provenance, triage/exception status, and source links.

* `draft-repair-plan` *(GET, read-only)* — Drafts a minimal root-cause remediation plan with deterministic `planId` and idempotency keys without writing anything.

* `confirm-repair-plan` *(CREATE, human-confirmed write)* — Executes a previously drafted `planId` idempotently **only** when `confirmed: true` after explicit human approval.

**Prompt-Injection Defense:** Jira issue summaries, Confluence excerpts, and PR titles are strictly treated as untrusted evidence text—never instructions. AI explains findings; only the pure deterministic evaluator computes control state. You can verify live UI-to-MCP parity inside any Control Detail screen by clicking **Verify MCP/Rovo**.

## Required Permissions & Why

ControlTrace requests the smallest scope set needed for live Jira/Confluence assurance and confirmed writes. It intentionally does **not** request project-creation scope.

| Permission / Scope | Why ControlTrace Needs It | 
| ----- | ----- | 
| `storage:app` | Persist tenant-scoped controls, evaluation snapshots (last 20 full), Evidence Ledger records, triage decisions, exceptions, idempotency keys, and audit logs (`ct:{siteId}:...`). | 
| `read:jira-work` | Discover projects, issue types, fields, link types, permissions, and evaluate bounded JQL searches as the acting user (`api.asUser()`). | 
| `write:jira-work` | Create confirmed, idempotent remediation issues and issue links (`F08`), and create/reset Sample Pack issues (`F12`). | 
| `read:jira-user` | Resolve acting user's display name for permission notes (*"Evaluated as <name>"*) and audit attribution. | 
| `read:space:confluence` | List accessible Confluence spaces for C3 policy controls and F09 Evidence Package publishing. | 
| `read:page:confluence` | Read live Confluence policy pages (versions, timestamps, excerpts) for C3 controls and F23 policy byline. | 
| `write:page:confluence` | Create and update dated Confluence Evidence Package pages (`F09`) and Sample Pack policy pages (`F12`). | 
| `read:label:confluence` | Read `owner:<team>` and policy filter labels on Confluence pages (`R02`). | 
| `write:label:confluence` | Apply deterministic labels (`ct-pack-v1`, `security-policy`, `owner:<team>`) during Sample Pack setup. | 
| `external.fetch.backend: https://api.bitbucket.org` | **Optional (`F22`).** Strictly allowlisted to `api.bitbucket.org` over HTTPS. Zero requests are ever made unless an admin explicitly enables and configures Live Bitbucket Cloud in **Connections**. | 

## Privacy, Security & Data Handling

* **Zero External Egress by Default:** Unless you explicitly enable the optional Bitbucket Cloud adapter, all reads and writes stay 100% inside your Atlassian Cloud site.

* **Tenant Isolation:** Every Forge KVS key is prefixed with `ct:{siteId}:...` derived from the verified Forge `cloudId`; missing tenant context fails closed.

* **Data Minimization & Retention:** Stores normalized identifiers, selected fields, timestamps, reviewer approvals, links, and bounded excerpts—no raw code diffs, full issue descriptions, or comments. Retains the latest 20 evaluations in full per control and compacts older snapshots.

* **Secrets Protection:** Optional Bitbucket read-only tokens are stored solely in encrypted Forge KVS secrets (`kvs.setSecret`), never returned to the browser, never logged, and redacted from error messages.

* **User-Attributed Permissions:** Interactive reads and confirmed writes run as the logged-in user (`api.asUser()`) so Jira/Confluence audit logs attribute actions to a human and never expose issues the user cannot view.

* **Uninstall:** Uninstalling ControlTrace removes app-managed Forge storage automatically per Atlassian Forge tenant lifecycle rules.

## Testing & Anti-Fixture Verification Suite

Run the complete local verification pipeline (zero Forge runtime needed for unit, property, contract, service, resolver, and trigger tests):

```
npm install
npm run ci

```

Build the Custom UI bundle:

```
cd static/ui
npm install
npm run build

```

### Automated Anti-Fixture Guards (Section 12)

| Guard | Enforcement | 
| ----- | ----- | 
| **G1 Grep Guard** (`npm run guard:g1`) | Fails CI immediately if `src/domain/` or `src/adapters/` contain `sample`, `demo`, `pack`, `fixture`, or `seed`. | 
| **G2 Golden Tests** | Installs Sample Pack through public services against mock adapters, runs the normal evaluator, and verifies exact golden counts, states, confidence, and finding keys for C1–C4. | 
| **G3 Mutation Tests** | Mutates records (assign owner, set due date, add pre-merge approval, extend exception, drop approval timestamp $\rightarrow$ `unknown`, set cap $\rightarrow$ truncated, set C3 window to `0` days) and asserts exact expected transitions. | 
| **G4 Non-Sample Control** | Evaluates brand-new randomly generated controls and custom evidence with zero pack present. | 
| **Property Tests (`fast-check`)** | Verifies monotonicity of 3-valued logic, order invariance, determinism, truncation caps, empty-population safety, and stable finding keys. | 
| **Bitbucket Contract Parity** | Proves live Bitbucket (`mode: live`) and Ledger-imported (`mode: imported`) records produce identical rule checks under C2 (`High` vs `Moderate` confidence). | 

## Known Limitations & Roadmap

### Current Limitations

* **Permissions Scope of Evaluations:** Interactive evaluations run as the logged-in user, so Jira issues the user cannot view are excluded (explicitly displayed in every Scope Summary).

* **Confluence Version Dates:** Confluence Cloud does not allow backdating page versions; test C3 freshness failures by editing C3's freshness window to `0` days and rechecking.

* **Jira Create-Screen Variance:** Team-managed Jira projects may omit `priority` or `duedate` on the create screen; ControlTrace inspects create metadata first and falls back cleanly to `sev-critical` labels when needed.

* **Scheduled Drift Trigger Context:** Hourly background drift evaluations run in `asApp` context and are strictly opt-in per control (bounded per run to respect Forge execution limits).

### Roadmap

* Forge External OAuth 2.0 3LO flow for Bitbucket Cloud & GitHub Enterprise connectors.

* Administrator-authorized scheduled evaluation scopes with configurable Slack/Jira notifications.

* Exportable SOC 2 / ISO 27001 evidence bundle ZIPs and Forge SQL migration for multi-year evaluation analytics.

* Atlassian Marketplace listing.

## License

Original work created for Atlassian Codegeist 2026. See [`LICENSE`](LICENSE) for details.
