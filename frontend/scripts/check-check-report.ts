/**
 * Self-check for the check-level report behind /reports.
 *
 *   cd frontend && npx tsx scripts/check-check-report.ts
 */
import assert from 'node:assert/strict';
import { buildCheckReport, type CheckRow } from '../lib/check-report';

let n = 0;
const row = (p: Partial<CheckRow>): CheckRow => ({
  id: `c${++n}`, job_id: 'j1', realm_id: null, check_number: String(1000 + n), payee: 'Acme',
  amount: 100, check_date: '2026-07-10', bank_name: 'BOA', status: 'pending',
  confidence_summary: 0.9, created_at: '2026-11-13T10:00:00Z', updated_at: null, approved_at: null, ...p,
});

// Michael's case: checks dated in July and August, uploaded in November.
const rows = [
  row({ status: 'approved', amount: 3260.4 }),
  row({ status: 'approved', check_date: '2026-08-02' }),
  row({ status: 'pending', check_date: '2026-08-20', amount: 500 }),
  row({ status: 'rejected' }),
  row({ check_date: null }),
  row({ check_date: '2026-10-01' }),
  row({ check_number: '974209', amount: 42 }), row({ check_number: '974209', amount: 42 }),
];
const opts = { from: '2026-07-01', to: '2026-08-31', jobRealm: { j1: 'R1' }, companyNames: { R1: 'Vazquez' }, today: '2026-12-01' };

const byDate = buildCheckReport(rows, { ...opts, basis: 'check_date' });
assert.equal(byDate.totals.checks, 6, 'July+August by check date');
assert.equal(byDate.totals.approved, 2);
assert.equal(byDate.totals.rejected, 1);
assert.equal(byDate.totals.undated, 1, 'undated listed apart');
assert.equal(byDate.totals.duplicates, 2, 'same number and amount');
assert.equal(byDate.byCompany[0].label, 'Vazquez', 'company from the job');
assert.equal(byDate.totals.clearedRate, 40, "2 approved of 5 not rejected");
assert.ok(byDate.recommendations.some((r) => r.id === 'stale'), 'July/August open checks are 90+ days old');
assert.ok(byDate.recommendations.some((r) => r.id === 'duplicates'));

const byUpload = buildCheckReport(rows, { ...opts, basis: 'uploaded' });
assert.equal(byUpload.totals.checks, 0, 'nothing uploaded in July/August');
assert.equal(byUpload.recommendations[0].id, 'range-empty', 'empty range says where the data is');

const nov = buildCheckReport(rows, { ...opts, basis: 'uploaded', from: '2026-11-01', to: '2026-11-30' });
assert.equal(nov.totals.checks, rows.length, 'all uploaded in November');

const vaz = buildCheckReport(rows, { ...opts, basis: 'check_date', realmId: 'R2' });
assert.equal(vaz.totals.checks, 0, 'company filter');

console.log('check-report: all checks passed');
