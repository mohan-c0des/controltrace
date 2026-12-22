# ControlTrace — Judge Setup & Verification Guide

> **Readiness Notice:** ControlTrace provides deterministic readiness evidence for human review. It is not a certification and does not guarantee compliance.

This guide provides everything a Codegeist 2026 judge needs to install, test, verify, and cleanly reset **ControlTrace** on an Atlassian Cloud site—with **zero external servers, zero API keys, and zero manual seeding required**.

---

## 1. Prerequisites & One-Click Installation

### What You Need
- An Atlassian Cloud test site with **Jira** (required) and **Confluence** (optional, recommended to test C3 policy controls, F09 Confluence Evidence Packages, and the F23 Confluence Policy Byline).
- Site administrator access to install the Forge app, and a Jira user with standard project permissions (`BROWSE_PROJECTS`, `CREATE_ISSUES`, `LINK_ISSUES`, `EDIT_ISSUES`) on at least one existing Jira project.

### Install ControlTrace
1. Open the **Forge Distribution Install Link**:
   > [`installation link`](https://developer.atlassian.com/console/install/8e18d440-683d-4451-b434-0b46f6632733?signature=AYABeDjDBTtIphgMAtTBioxk9dwAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucB%2BfyXWNtXXMrdbbd2Yk%2BiKgAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDN0WOeaXdyNWpbUYmgIBEIA7sFXi%2FETMVLk9%2B42J8KGjDpWxAHFJrwnS8qTCk0BOEIfaVl3v3YG%2FMmaAGDhBEd5f00PqlIsItUQ64pYAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgFAm4%2BcqAi%2BDlU0GeWTx0%2BeAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMZnUIX5ASlTCVU9ZfAgEQgDvU1HxU91DxfcFBFsHJ8SFdIaiZYGVz8zfHhRn65Q2Uz5qJ65hQMkH6gby2TWRs6U2abtQjUSS1J3GMAAAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAXyAqditEO5u0p4%2FpBJDzqwAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAypRwTp7TWU7jMZhJ8CARCAOwQbvU4Q2PR0XZldUNc9v8jWxbf0wyNGdqiRekeB3AOvtfaDaEtXOX8BUirppMwbj%2B7wB2e6jX4B6DDdAgAAAAAMAAAQAAAAAAAAAAAAAAAAAA4wVNjIrSjZDqYU8OqoyIr%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADImj%2B8ZoeN5P0FfYbPjHve4lRXDT4FhiM3cDQKPwEapZGDgmNCcGHJ%2B9gRNNJdgafHhvpONaTPABDMGlzI2lKD%2B7IU%3D&product=jira&product=confluence)
2. Select your Atlassian Cloud site.
3. Install ControlTrace onto **Jira** and **Confluence** *(selecting both enables Jira project page, Jira issue panel, Confluence policy controls, Confluence evidence publishing, and the Confluence policy byline)*.
4. Open any Jira project on your site and click **ControlTrace** in the left project navigation sidebar.

*(Tip: Click **Interactive Guide & Trace** in the dark-slate left sidebar anytime to step through the 7-stage Control Lifecycle and interactive 5-State Precedence Explorer.)*

---

## 2. Fast Path (~3 Minutes — Full Assurance Loop via Sample Pack)

Use this path to experience the full Control Assurance Loop (**Define → Collect → Evaluate → Triage → Remediate → Report → Recheck**) on real Jira issues, Confluence policy pages, and Evidence Ledger pull requests.

> **The Real-Engine Rule:** Sample Pack records are real Jira issues, Confluence pages, and Ledger entries created through ControlTrace's public services (labeled `ct-pack-v1`). The domain engine has zero knowledge of samples or fixtures.

### Step 1: Load the 1-Click Sample Pack
1. Open **Start & Setup** in the left sidebar.
2. Under **Identity & Security Sample Pack v1**:
   - Select any existing **Jira Project** *(an empty test project is recommended so pack objects stay isolated)*.
   - Select an accessible **Confluence Space** *(optional; if Confluence is unavailable, C1, C2, and C4 still install cleanly)*.
3. Click **Load Sample Pack (1-Click)**.
4. Wait ~15–25 seconds for the live checklist to finish and confirm **✓ Golden Verification Passed** across controls **C1–C4**.

### Step 2: Inspect Live Jira Control (C1) & Evidence Drawer
1. Click **Controls** in the left sidebar to view the interactive **Coverage Dashboard** (every KPI card filters the list) and segmented Pass/Fail/Unknown health meters.
2. Click **"Critical security issues are owned, scheduled and linked" (C1)** to open Control Detail.
3. Observe:
   - Separate **Degraded** state and **High confidence** badges (never combined).
   - The clickable 6-stage **Live Control Trace** bar at the top and sticky inner **Section Sidebar** on the left.
4. Click **Rules & Scope** in the inner sidebar and expand any failing rule (e.g., `owner_required`).
5. Click **Findings & Triage** → click **Inspect** on a failing issue to open the slide-over **Evidence Inspection Drawer** showing normalized Jira fields, provenance (`● Live · jira`), deterministic rule reason, and a clickable Jira link.

### Step 3: Verify Honest Provenance on Cross-System Control (C2)
1. Return to **Controls** and open **C2 ("Production auth changes...")**.
2. Confirm that **State** is **Degraded** while **Evidence Confidence** is transparently capped at **Moderate** with the explicit reason: *"required evidence was imported, not live."*
3. Open **Findings & Triage** to see expired exception handling (`R12`), missing security approval (`R10`), and missing approval timestamps (`unknown`, never `pass`).

### Step 4: Human Triage, Confirmed Remediation & Evidence Package
1. Re-open **C1** → **Findings & Triage**.
2. Click **Triage** on one finding, choose **Accept risk (time-bounded)** with a future expiry date and reason, and click **Save Only** *(you can also test **Bulk Triage by Rule**)*.
3. Click **Repair Studio** in the inner sidebar → click **Step 1: Generate Draft Plan (Read-Only)**.
   - Confirm a `planId` and minimal root-cause actions appear with **No External Writes Yet**.
4. Check the human confirmation box and click **Step 2: Confirm & Execute** to create linked Jira remediation work idempotently.
5. Click **Evidence Package** → click **Publish Confluence Evidence Report** (or test **Download Markdown (.md)** / **Printable View** as offline fallbacks).

### Step 5: Jira Issue Panel, Live Stale Trigger & Recheck Diff
1. Click a failing Jira issue link (for example, *Fix session fixation*) to open the ticket directly in Jira.
2. Scroll down to view the read-only **ControlTrace Findings** panel inside the Jira issue (`F16`).
3. Assign an **Assignee** to that Jira issue.
4. Return to **ControlTrace** on C1 and refresh briefly—notice the amber **"Evidence changed since last evaluation. Recheck."** banner triggered automatically by `stale-evidence-trigger` (`F18`).
5. Click **Run Live Recheck** and inspect the **Latest Recheck Diff (Before → After)** showing the resolved finding while keeping previous evaluation runs intact under **Evaluation History**.

---

## 3. Engine Path (~3 Minutes — Zero Sample Data Required)

Use this path to prove ControlTrace works on **any** Jira project without relying on the Sample Pack:

1. Click **Create Control** in the left sidebar (or **Start & Setup → 2. Evaluate My Jira Project**).
2. Choose **Live Jira Issues (C1)** (or try **C3 Confluence Policies**, **C4 Incident Follow-Up**, or **C5 Access Reviews**).
3. Walk through the Builder steps (`01 Identity` → `02 Scope & Filters` → `03 Rules & Logic` → `04 Drift & Preview`):
   - Pick **any** Jira project on your site.
   - Click **1. Preview Live Scope** to verify exact JQL and matched issue counts before saving.
   - Click **2. Dry-Run Preview** to test your rules non-destructively against live issues.
   - Optionally enable **Scheduled Drift Detection (`F21`)** in Step 04.
4. Click **3. Save & Evaluate Control**.
5. Edit one failing issue in Jira (e.g., set an assignee or due date), return to ControlTrace, and click **Run Live Recheck** to watch the finding resolve in the Diff.

---

## 4. Testing Bonus Tracks & Advanced Features

### A. Best Agents — Rovo (`ControlTrace Advisor`)
1. Open **Rovo Chat** on your Atlassian Cloud site and select **ControlTrace Advisor**.
2. Try these prompts:
   - *"Which security controls are currently degraded or at risk?"*
   - *"Explain the highest-priority finding in control C1 and cite the exact evidence."*
   - *"Check if any controls have drifted since the previous evaluation."*
   - *"Draft a repair plan for control C1 without making any changes yet."*
3. Confirm that:
   - State and Evidence Confidence are reported separately with source citations and the non-certification notice.
   - `draft-repair-plan` returns a `planId` without creating any Jira issues until you explicitly confirm `confirm-repair-plan`.

### B. Best App with Atlassian MCP (`rovo:mcp`)
1. ControlTrace exposes the exact same 6 allowlisted tools via `rovo:mcp` (`controltrace-mcp`):
   - `list-controls`, `check-control-status`, `find-control-drift`, `explain-control-finding`, `draft-repair-plan` (read-only `GET`), and `confirm-repair-plan` (human-confirmed `CREATE`).
2. **Quick UI Contract Parity Check:** Open any Control Detail screen and click **Verify MCP/Rovo** in the top action bar to inspect the exact structured JSON returned by `check_control_status` and verify 1-for-1 parity with the UI.
3. **External MCP Client:** Connect your MCP client to your site's Atlassian MCP endpoint and invoke `list-controls` followed by `check-control-status` with a `controlId`.

### C. Confluence Policy Byline (`F23`)
1. Open **Confluence** on your site and navigate to any Sample Pack policy page (e.g., *Security Policy*) or any page evaluated by a C3 control.
2. Click **ControlTrace** in the page byline right beneath the page title.
3. Verify linked controls, separate State & Confidence badges, page-level rule outcomes, and the one-click **Recheck** button.

### D. CSV Evidence Ledger Import & C5 Quarterly Access Reviews
1. Click **Evidence Ledger** in the left sidebar → switch to **Import JSON / CSV Batch** → choose **CSV Format**.
2. Click **Insert C5 Access Review CSV** → click **Validate & Import CSV**.
3. Go to **Create Control** → pick **Access Reviews (C5)** → click **Dry-Run** → **Save & Evaluate Control**.
4. Verify fresh systems pass (`R07` 90-day freshness + `R01` reviewer), stale/unreviewed systems fail, and Confidence is capped at **Moderate**.

### E. Optional Live Bitbucket Cloud Connector (`F22`)
1. Click **Connections** in the left sidebar.
2. Without Bitbucket configured, confirm ControlTrace clearly states Bitbucket is disconnected and performs **zero external egress**.
3. *(Optional)* Enter a Bitbucket Cloud workspace slug, repository slug(s), and a read-only access token (stored encrypted in Forge KVS secrets, never echoed back), then click **Test 6-Part Capabilities** to probe Repositories, Pull Requests, Approvals, Diffstat Paths, Merge Metadata, and Jira Keys individually.

---

## 5. Clean Sample Pack Reset

To remove all Sample Pack objects when finished:
1. Go to **Start & Setup** → click **Reset Sample Pack** → confirm **Yes, Remove Pack Objects Only**.
2. ControlTrace deletes only the Jira issues, Confluence pages, Ledger records, and controls tracked in the Sample Pack manifest—leaving any user-created controls and issues completely untouched. *(If a Jira project denies issue deletion, ControlTrace safely retires pack issues with the `ct-pack-retired` label.)*

---

## 6. Troubleshooting

| Symptom | Likely Cause & Resolution |
| :--- | :--- |
| **ControlTrace sidebar item not visible in Jira** | Ensure the app was installed onto **Jira** for that site, then hard-refresh (`Ctrl+Shift+R`). |
| **Confluence Unavailable badge in sidebar** | Confluence was not selected during install or the current user lacks access to any Confluence space. Jira controls, Ledger, Rovo, MCP, and offline Markdown/Print exports continue working with zero blockers. |
| **Confirm & Execute disabled in Repair Studio** | The current Jira user lacks `CREATE_ISSUES` permission in the selected target project (intentional `F15` permission guard). Pick a project where you have `CREATE_ISSUES` permission. |
| **C3 Policy Freshness passes immediately** | Confluence Cloud does not allow backdating page version timestamps. Edit C3 and set its freshness window to `0` days, then recheck to observe an immediate deterministic freshness failure. |

---
