# Kyriq premium redesign

Prepared 18 October 2026; corrected 19 October 2026 to retain Kyriq branding and the existing sidebar at the user's request. Design proposal and implementation prompts; the live application has not been restyled. Generated screens use fictional demonstration data and are not Chrome Web Store screenshots. The `*-indigo.png` boards supersede the earlier green concepts.

## Direction

Kyriq should feel like a precise accounting workspace. The current screens give decorative surfaces more prominence than the work: large pastel gradients, pill buttons, low contrast labels, oversized empty cards, repeated instructions and a comparison grid with too many competing controls.

Use a quiet canvas, readable financial data, predictable controls and one clear next step. Retain the existing Kyriq name, handwritten vector wordmark, indigo brand and original sidebar. This is a layout improvement, not a rebrand. Use existing web and extension brand tokens; green is limited to existing semantic success indicators and native QuickBooks branding, never primary Kyriq actions or navigation.

| Role | Proposed value | Use |
|---|---|---|
| Canvas | #F5F6FB | Cool neutral background |
| Surface | #FFFFFF | Tables, forms, panels |
| Ink | #0F172A | Headings and body |
| Secondary | #64748B | Supporting labels; verify contrast at final size |
| Brand | #6366F1 | Existing indigo identity, accents and focus |
| Primary action | #4F46E5 | Existing darker indigo for readable white button text |
| Primary hover | #4338CA | Existing deep indigo |
| Selected | #EEF2FF / #E0E7FF | Existing indigo wash/tint |
| Sidebar | Existing shell tokens | Preserve the original slate appearance shown in user screenshots |
| Border | #E2E8F0 | Existing neutral dividers |
| Attention | #8A5700 / #FFF4DC | Review required, with icon and text |
| Error | #B42318 / #FEF3F2 | Failed operation, destructive actions |
| Success | #065F46 / #D1FAE5 | Existing semantic success only; never primary branding |

Use a system/Inter-style sans-serif, 14–16px working text, 28px page titles, tabular numbers and right-aligned money. Use an 8px spacing system, 6–10px radii, 36–40px controls and at least 44px touch targets where needed. Avoid all-caps tracking on routine labels, blurred surfaces and decorative gradients. Verify WCAG AA contrast, keyboard focus and 200% zoom in implementation.

## Shared layout

Retain the existing 240px sidebar, original slate shell appearance, white Kyriq wordmark, icons, spacing, account footer and role-gated gold Super Admin link. Keep navigation labels, ordering, groups and routes exactly as implemented in `frontend/lib/shell-nav.ts`: Reconcile, Upload, History, Reports; REVIEW: QB Comparisons, Export; FIRM: Connections, Users, Billing, Settings. Do not replace it with a new sidebar, add invented Accounts/Payees/Assessments navigation, or rename Users to Team. Preserve active indigo treatment. The top context bar stays approximately 56px. Main content starts 32px from the shell and uses available width, with 1200px maximum for forms and full width for comparison tables.

The context bar shows company and account, with an actionable connection warning only when disconnected. Empty states explain the next useful action. Distinguish a genuine zero from loading, unavailable data or an error. Do not populate production with the fictional numbers in the concepts.

## Layout descriptions and page prompts

Prepend the shared implementation prompt below to each page prompt. Concept boards illustrate the direction; these written specifications govern behavior when an image is ambiguous.

### 01 — Overview / dashboard

Title and period at top left, Start reconciliation at right. A compact four-value summary emphasizes cheques, matches, exceptions and completion. The main section is Work requiring attention: a readable table of runs/documents with account, period, status and Resume action. A narrower adjacent summary shows the active run and next step. Recent documents sit below. First-use state replaces the metrics with a short checklist: connect account, add documents, review matches. Avoid four giant zero cards and a large blank panel.

Page prompt: Redesign `frontend/app/(app)/dashboard/page.tsx` as the described reconciliation overview. Read existing data sources first and use only metrics already supported. Keep document opening and processing navigation working. Put exceptions and resumable work above passive totals. Implement loading, first-use, populated and failed-load states without fabricated totals.

### 02 — Reconcile

Heading identifies period and bank account. A slim four-stage progress line shows Upload, Match, Review, Approve. Before creation show one short period/account form. After creation show current-stage work rather than the setup form and all four explanations. Review mode contains the exception queue with a selected item's evidence beside it. Approval shows the exact proposed scope and result; stage availability uses text as well as color.

Page prompt: Redesign `frontend/app/(app)/reconcile/page.tsx` around one current stage. Preserve existing period creation, batch state and approval safeguards. Show the current account and period throughout. Collapse setup after a run exists. Surface mismatches and missing transactions with a clear next action. Do not add bulk approval or alter matching rules.

### 03 — Upload / document selection

Use a moderate drop area with a real Browse files button, supported types and limits from implementation. Place short scan guidance alongside, not a long banner. Selected files appear once in a queue with size, state and remove action. The footer summarizes selection and has one continuation button. Subsequent preview uses page thumbnails with explicit selection controls and a sticky selected-page count.

Page prompt: Restyle `frontend/app/(app)/upload/page.tsx` and its existing upload components. Preserve accepted formats, limits and page-selection behavior. Reuse DropzoneUpload, MultiFileQueue and PageSelectGrid. Make drag-and-drop keyboard accessible. Use actual validation messages and clear per-file errors. Do not silently change extraction options or data handling.

### 04 — Processing

Show one Processing documents heading, counts by state and one row per file with its actual stage. Determinate bars are used only when measured progress exists; otherwise use a quiet activity indicator. A preview area shows the selected completed document. Let users open completed work or leave the screen when background processing truly supports it. Show retry on the failed file, with its error reason.

Page prompt: Refine existing UploadProgress and process/[id] views after verifying their relationship. Eliminate duplicated filenames and duplicate spinners across the queue and progress card. Derive states from existing jobs; never invent percentages or time estimates. Keep partial success and retry behavior intact. Do not introduce a new processing state machine for a visual change.

### 05 — Reports

Put period/company/account filters in a compact toolbar. Show concise metric labels with definitions available through disclosure. Add a volume chart only if an existing query supports its time series; otherwise the summary and detailed table are enough. Reconciliation rows provide period, company/account, completion and exceptions. Keep Export CSV near the result scope. Empty results show Clear filters and a readable date range.

Page prompt: Redesign `frontend/app/(app)/reports/page.tsx`. Preserve the current counting semantics: account filters do not necessarily apply to every metric. Put scope limitations next to the affected metric in concise language. Keep administrator authorization. Do not invent charts, previous-period changes or totals unavailable from existing data.

### 06 — QuickBooks comparisons

Use full working width. One header establishes company/account and source; a single toolbar contains search, status and filters. Compact status tabs reveal counts. Default columns: cheque number, payee, extracted amount, QuickBooks amount, difference, status and review action. Additional date/bank/source fields stay in Columns. Keep sticky headers, aligned numbers and a totals row. A selected row opens evidence with cheque image and paired source values. Red is reserved for specific problematic values; missing data need not tint every row red.

Page prompt: Redesign `frontend/app/(app)/qb-comparisons/page.tsx` using existing components and hooks. Preserve sorting, filtering, pagination, exports, column preferences, deduplication and discrepancy actions. Reduce default visible columns, not access to data. Verify currency and difference semantics from code. Support horizontal overflow and keyboard review. Never auto-approve a suggested match.

### 07 — Export

Completed documents are the main selection table. Use a small format list with radio controls; six equally large cards are unnecessary. An adjacent summary shows selected document/cheque counts and chosen format. Show a preview only if it can use the same real export mapping. The primary action is Download export, disabled with an explanation when nothing is selected. Offer Upload documents from the true empty state. Explain actual retention behavior concisely without roadmap promises.

Page prompt: Redesign `frontend/app/(app)/export/page.tsx`. Reuse current format definitions and export handlers. Keep all supported formats and field mappings unchanged. Update selection counts from real records, preserve errors and download behavior, and do not promise persistent export history unless implemented.

### 08 — Settings and connections

Use a secondary vertical settings menu rather than a decorative segmented pill. Connections presents company, connection state and last successful sync when available. Sync transactions is primary; Disconnect belongs in a management menu with existing safeguards. File import is a separate concise card. Diagnostics are collapsed under Advanced and disclose only user-safe information. Do not show token storage details as routine customer content.

Page prompt: Redesign `frontend/app/(app)/settings/page.tsx`, first tracing how Connections navigation resolves. Keep a single source of truth for connection status. Preserve OAuth, import, company switching and diagnostic handlers. Move developer-oriented diagnostics behind an explicit disclosure. Do not change OAuth configuration, expose credentials or infer a successful connection from saved credentials alone.

### 09 — Chrome extension

Design the actual 360–420px side panel. A small header identifies Kyriq, company and connection. Use the current supported tabs; prioritize the review queue without removing working Documents or Activity equivalents. The current item shows a compact cheque preview, key fields, match evidence and explicit exception text. Approval applies to that selected transaction only. A persistent footer provides the main action and Open Kyriq. Signed-out and expired-connection states have direct recovery actions. Options use labeled form rows, explanatory validation and consistent web tokens. The QuickBooks overlay should be a restrained outline/marker with an accessible review trigger, not a large competing app.

Page prompt: Restyle `chrome-extension/sidepanel/sidepanel.html`, `sidepanel.css`, `options/options.html`, related options styles and `content/qbo-overlay.css` using `chrome-extension/styles/tokens.css`. Inspect current event bindings before changing markup; preserve IDs, runtime messages, tab behavior and authentication. The manifest has no default_popup: do not spend the redesign on unused popup files or switch the product to a popup. Replace emoji interface icons with existing local SVG patterns. Preserve one-click/one-row approval and all permission boundaries. Keep Manifest V3 CSP; no remote scripts. Replace stale pricing only with verified current product copy.

### Remaining routes — complete the system

- History: searchable document/run table, account and period filters, meaningful statuses and row-level resume/view actions. Verify `frontend/app/(app)/history/page.tsx` before editing.
- Review detail: cheque image with zoom on the left, extracted versus QuickBooks fields on the right, validation next to its field, audit trail under disclosure, sticky scoped decision actions. Reuse `review/[id]` components.
- Team: member table, role labels, pending invitation states; preserve authorization. Trace settings/team and any Users navigation before implementation.
- Billing: current plan, actual usage and renewal details, invoices and payment action. Never invent pricing, savings or subscription state. Inspect billing/page.tsx.
- Firm dashboard: portfolio table with company, period, reconciliation state and exception count; prioritize client work requiring action. Inspect firm-dashboard/page.tsx.
- Super admin: dense operational tables with explicit tenant context and gated destructive actions; preserve role checks. Inspect super-admin/page.tsx.
- Authentication and public pages: carry the same typography, surface and action treatment; preserve existing forms and legal text. Do not imply that a visual proposal verifies legal claims.

## Shared implementation prompt

```text
You are improving Kyriq's existing interface in C:/Users/inkno/Documents/GitHub/cheque-extractor. Implement the attached page specification and the design system in docs/premium-redesign/DESIGN-BRIEF.md. Read AGENTS.md and apply brain, repo-cheque-extractor, capabilities and up-to-date before edits. Query graphify first; inspect real components and all affected callers. Verify paths and symbols instead of inventing them. State unknowns explicitly. Use existing dependencies and shared components; keep the smallest reversible diff. Preserve routes, tenant isolation, authentication, data mappings, currency semantics and approval scope. Concept images contain demo data, never production fixtures. Do not change business logic or add new APIs for visual polish. Retain the existing indigo brand tokens, original logo and sidebar navigation/layout. Do not change branding, replace the sidebar, or weaken existing palette/behavioral checks. Use existing brand tokens consistently across web and extension. Implement responsive layouts, accessible focus/labels, loading, empty, error and populated states. Run frontend type-check, lint and production build for frontend changes; run node chrome-extension/check-parity.mjs for extension changes, and verify affected workflows in the browser. Keep one meaningful runnable check for nontrivial new logic. Report what changed and what was actually verified in at most 200 words; name skipped checks. Do not commit, publish or claim unperformed verification.
```

## Image generation prompt set

Built-in image generation was used for three concept boards, corrected to retain the original brand. Common instruction: preserve the improved content layouts; restore original Kyriq indigo #6366F1 with #4F46E5 primary actions, #EEF2FF selected surfaces and #F5F6FB canvas. Restore the original slate sidebar, white handwritten Kyriq wordmark, full existing navigation in its original order/groups, account footer and gold Super Admin. Apply the same indigo accents to the extension. Green remains only for semantic success and native QuickBooks branding. No invented logo, replacement navigation or teal primary palette. Use fictional demo data.

Board 1: three complete screens, Dashboard with work queue and current run; Reconcile with four-stage progress and exception evidence drawer; Upload with dropzone, scan guidance, four-file queue and selected-page continuation.

Board 2: three complete screens, Processing with actual per-file stages and preview; Reports with compact filters, metric definitions, supported volume chart and detailed table; QuickBooks comparisons with concise columns, statuses and evidence drawer.

Board 3: three panels, Export with document selection, radio format list and summary; Settings/Connections with primary sync and collapsed diagnostics; Chrome side panel beside a muted QuickBooks register with selected cheque evidence plus a signed-out state.

These images express proposed layout and styling. Image text, arithmetic and individual controls are illustrative; implementation must follow real application behavior and verified data.
