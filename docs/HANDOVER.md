# Kyriq handover

Last updated 24 December 2026. Read this first on a new computer or in a new session. It is enough to
carry on without the conversations that produced the work.

**This repository is public**, and so is its deploy mirror. Nothing secret or commercially private
goes in it: no keys, client files, partner pricing or meeting notes. Where something lives outside
the repo, this file names the place.

---

## 1. What Kyriq is

Kyriq reads cheques from bank statement PDFs and check images, matches them to QuickBooks Online,
and clears the ones a person approves.

| Part | Where | Runs on |
|---|---|---|
| Web app and API proxy | `frontend/` (Next.js 16, port 3080) | Vercel, https://kyriq.com |
| OCR and processing | `backend/` (FastAPI, port 3090) | Railway |
| Database and file storage | `supabase/` (Postgres, row-level security per tenant) | Supabase project `yqbmzerdagqevjdwhlwh` |
| Chrome extension | `chrome-extension/` (Manifest V3) | Chrome Web Store |
| Terminal client | `cli/kyriq.mjs` (`node cli/kyriq.mjs help`) | Local |

The browser never calls the backend directly. Every call goes through `frontend/pages/api/*`,
which checks the Supabase session first. Architecture detail is in `.claude/CLAUDE.md`, and a code
graph is in `graphify-out/` (run `graphify query "<question>"`).

People: **James** owns the build. **Michael** is the client, tester and partner contact.

---

## 2. Setting up a new computer

1. Clone: `git clone https://github.com/imodoiepale/cheque-extractor.git`, then add the deploy remote
   with `git remote add itax https://github.com/iTaxhub/check-extractor.git`.
2. Sign in to GitHub CLI: `gh auth login`. Both repositories need push access.
3. Recreate the env files from your password manager. They are not in git and never should be:
   - `.env` (root): Supabase URL, anon key, service role key, Intuit client id and secret, Gemini
     keys, OpenAI key, Stripe secret and webhook secret, Resend key, RunPod keys, Railway and Vercel
     tokens.
   - `frontend/.env.local`: the `NEXT_PUBLIC_*` values plus the server keys the API routes use.
   - Template with the backend variable names: `.env.railway.example`.
4. Install: `npm install` (root), then `cd frontend && npm install`, then
   `cd ../backend && pip install -r requirements.txt`.
5. Run: `npm run dev` starts both services. The backend needs Poppler and Tesseract installed.
6. Optional tools: Python with `graphify`, `python-docx`, `pymupdf`, `pillow` and `beautifulsoup4`
   (partner documents), and Google Chrome (headless PDF builds and store screenshots).

---

## 3. How work is released

1. Branch from `main` (`fix/…`, `feat/…`, `docs/…`).
2. Verify: `cd frontend && npm run type-check && npm run lint && npm run build`. For the extension,
   also run `node --check` on changed files and `node chrome-extension/check-match-review.mjs`.
3. Commit through the hooks. Never use `--no-verify`. Subjects say why, for example
   `fix(match): bank-feed cheques with no payee could never be a clean match`.
4. Open a pull request on `imodoiepale/cheque-extractor`, then squash-merge it.
5. **Deploy:** `git push itax main`. Vercel builds from the `iTaxhub/check-extractor` mirror.
   Pushing to `origin` alone does not deploy.
6. **Extension releases:** bump `version` in `chrome-extension/manifest.json`, then zip to
   `dist/kyriq-extension-<version>.zip` using the previous zip's file list. Leave out
   `store-assets/`. Upload the zip by hand in the Chrome Web Store dashboard.

Database changes: migrations live in `supabase/migrations/` and are applied by hand in the Supabase
SQL editor. There is no migration runner. Every migration must be safe to run twice. Production reads
for diagnosis use the service key from `.env` through a small Python script, read-only, with narrow
column selects. Writes to production are pasted into the SQL editor by a person, never run by a script.

---

## 4. Where things stand (24 December 2026)

### Live now

| Version | What |
|---|---|
| Web `9841975` | Checks with no payee (only date, number and amount, as bank-feed checks often arrive) can now be clean matches. Signup badge reads "Your data is sent over HTTPS" instead of an unsupported SOC 2 claim. |
| Extension 1.2.33 | Company switching turns other companies off first, then the target on, and rolls back on failure. Date filter defaults to mm/dd/yyyy and clears on reset. |
| Extension 1.2.34 | Built (`dist/kyriq-extension-1.2.34.zip`), carrying the no-payee match fix. **Not yet uploaded to the Chrome Web Store.** |

Recent pull requests, newest first: #128 no-payee matching, #127 SOC 2 badge, #126 company switching
and the October/December filter, #125 store slides, #124 Intuit's 45-second query timeout, #123 app
sizing pass, #122 Reports counting checks.

### Waiting on a person

- **Upload extension 1.2.34** and the five store slides in `chrome-extension/store-assets/screenshots/`
  to the Chrome Web Store.
- **Intuit permission for SmartCode** (see section 5). The request has not been sent yet.
- **Older documents still mention SOC 2**: `docs/quickbooks-production/APP-DESCRIPTIONS.md` and
  `COMPLIANCE-STATEMENTS.md` (which also claims annual penetration testing), and
  `chrome-extension/WEB-STORE-SUBMISSION.md`. If that text was submitted to Intuit or Google, those
  listings need correcting. Kyriq holds no SOC 2 report of its own; its hosting providers do.
- **Demo account allowance**: a recent screenshot showed 312 of 250 checks used. Raise it before
  any demo.

### Known problems, not yet fixed

- `node chrome-extension/check-parity.mjs` fails on `main`: the extension asks for
  `https://*.intuit.com/*`. Narrow it to the origins actually used before Intuit reviews anything.
- `chrome-extension/check-reconcile-tick.mjs` is timing-sensitive and fails about one run in three.
- `service-worker.js` has a path that would create a Purchase in QuickBooks from a bank-feed
  `BankTransaction`. QuickBooks cannot return those through its API, so it probably never runs, but it
  contradicts the rule that Kyriq never creates a check. Remove it.
- Company switching (1.2.33) has not been tried on live companies.
- 18,000 checks a month for one client is untested. The largest job so far is 327 checks; one run
  read 283 checks from 50 pages in 2 min 42 s. Bulk approval runs three at a time.

---

## 5. SmartCode (proposed next product)

The spec is `Kyriq_SmartCode_Developer_Specification_v1.3.docx` from Michael, dated 23 December 2026.
It is **not in the repo**. Ask Michael for a copy. It proposes suggesting payee, memo and GL category for
checks that arrive with only a date, number and amount.

- **Main workflow (reading and filling Pending bank-feed rows): blocked.** QuickBooks has no API
  for Pending (For Review) rows, and Intuit's Developer Terms section 3.1 ban scraping. Do not build or
  test it until Intuit gives written permission covering Kyriq by name. The spec's Appendix A has the
  request text.
- **Backup workflow: allowed today.** The user posts check-only rows to Uncategorized Expense, then
  Kyriq updates payee, memo and category on those posted Purchases through the API.
- **Already exists:** OCR, full and partial number matching, duplicate flags, editing and the QuickBooks
  update path for posted transactions, login, companies and Stripe.
- **New work:** vendor suggestion from the QuickBooks vendor list, category from that vendor's history,
  the extra duplicate cases in spec section 2.3, a separate SmartCode workspace and a standalone plan.
- **Disclose to Intuit in the same request:** the current extension already automates QuickBooks
  pages. It ticks the cleared box on the reconcile page and sets cleared status in the register for
  rows a person approved. On bank-feed and transaction pages it only reads rows to show a badge.

---

## 6. Kept outside this repository

| What | Where | Why not here |
|---|---|---|
| Env files and keys | Password manager | Secrets |
| Partner meeting kit (overview, leaflet, private brief; HTML sources and build scripts) | James's PC: `docs/partner-kit/` and `dist/partner-kit/` (PDF and Word). Gitignored. | Partner and pricing strategy; the brief is for the Kyriq team only |
| Sample client statements | James's PC: `docs/testfiles/`. Gitignored. | Real bank documents |
| SmartCode spec | From Michael | Client document |
| Supabase, Vercel, Railway, Stripe, Intuit Developer and Chrome Web Store accounts | Their dashboards | Account access |

Copy the partner kit to the new computer by hand if it is still needed. Rebuild with
`python docs/partner-kit/build.py`, then `python docs/partner-kit/build_docx.py`.

Open branches not merged into `main`, all from October and probably stale: `chore/full-db-script`,
`chore/gemini-model-bench`, `docs/intuit-assessment-guide`, `seo/master-plan`. Check each before
deleting it. Old worktrees sit in sibling folders named `cheque-extractor-*` on James's PC.

---

## 7. House rules

Breaking these has caused shipped bugs here before.

- Every write carries `tenant_id`. If a write succeeds but does not persist, suspect row-level
  security first.
- Check table and column names against `supabase/migrations/` before writing a query. The tables are
  `check_jobs`, `checks`, `matches` and `audit_logs`; tables named `jobs` and `match_audit_log` do not exist.
- QuickBooks tokens live in `qb_connections` (preferred) and `integrations` (legacy). Refreshes
  update both. Only one company may be active per tenant (`idx_qb_connections_one_active`).
- QuickBooks OAuth credential resolution stays identical in `auth.ts` and `callback.ts`, with every
  value trimmed.
- QuickBooks updates are sparse. Handle empty 204 bodies. Queries use `minorversion=73` and pages of
  1,000. Each page must finish within Intuit's 45-second limit.
- Extension actions never fan out to rows the user did not click. Kyriq never posts, creates or
  deletes a check in QuickBooks.
- Marketing and legal text claims only what can be shown. No SOC 2, penetration-test or accuracy
  claims without a report or measurement behind them.
- Several files use Windows line endings. Scripted edits must detect and keep them.
