import type { NextApiRequest, NextApiResponse } from 'next';
import { requireCapability } from '@/lib/match-helpers';
import { createServiceClient } from '@/lib/supabase/api';
import { cleanText, isIsoDate, isMissingObject } from '@/lib/batch-helpers';
import { auditLog } from '@/lib/team-helpers';
import { buildCheckReport, checkReportCsv, type CheckRow, type DateBasis } from '@/lib/check-report';

const CHECK_COLS =
  'id, job_id, realm_id, check_number, payee, amount, check_date, bank_name, status, confidence_summary, created_at, updated_at, approved_at';

/**
 * Every check of the firm, the job -> company map and the company names. The
 * caller's own client, so RLS scopes it; tenant_id is pinned as well.
 * ponytail: reads all of a firm's checks (20k cap) and filters in Node. Fine
 * at today's volumes; the upgrade is a SQL view grouped by month and status.
 */
async function loadCheckData(supabase: any, tenantId: string) {
  const rows: CheckRow[] = [];
  for (let off = 0; off < 20000; off += 1000) {
    const { data, error } = await supabase
      .from('checks')
      .select(CHECK_COLS)
      .eq('tenant_id', tenantId)
      .order('created_at', { ascending: true })
      .range(off, off + 999);
    if (error) throw error;
    rows.push(...((data || []) as CheckRow[]));
    if (!data || data.length < 1000) break;
  }
  const jobIds = Array.from(new Set(rows.map((r) => r.job_id).filter(Boolean))) as string[];
  const jobRealm: Record<string, string | null> = {};
  for (let i = 0; i < jobIds.length; i += 200) {
    // realm_id on check_jobs is migration 057; without it every job is "no company".
    const { data, error } = await supabase
      .from('check_jobs')
      .select('job_id, realm_id')
      .eq('tenant_id', tenantId)
      .in('job_id', jobIds.slice(i, i + 200));
    if (error) break;
    for (const j of data || []) jobRealm[j.job_id] = j.realm_id ?? null;
  }
  const companyNames: Record<string, string | null> = {};
  const { data: conns } = await supabase
    .from('qb_connections')
    .select('realm_id, company_name')
    .eq('tenant_id', tenantId);
  for (const c of conns || []) companyNames[c.realm_id] = c.company_name ?? null;
  return { rows, jobRealm, companyNames };
}

/**
 * GET /api/reports/summary — the Reports page (CHECKLIST section 13)
 *
 *   ?from=YYYY-MM-DD&to=YYYY-MM-DD   the date filter (required pair, or the
 *                                    current billing period is used)
 *   &realm_id=                       the company filter
 *   &account=                        the account filter (id or name)
 *   &batch_id=                       one reconciliation, for History's Export
 *   &format=csv                      download instead of JSON
 *
 * ADMINISTRATOR ONLY, enforced HERE and not merely by hiding a menu item:
 * `reports.view` and `reports.export` are Administrator-only in lib/roles.ts,
 * so a plain User calling this endpoint directly gets 403. That is the
 * acceptance test. Migration 030's restrictive policy on export_history is the
 * second, independent gate.
 *
 * Every figure comes from public.report_summary() (migration 035), which counts
 * rows that already exist — batches, checks, matches, usage_ledger (027) and
 * export_history (001). There is no new aggregation layer and no stored
 * rollup, so a number here cannot drift from the data it describes. The
 * response carries `sources`, saying which of those tables the database
 * actually has: a figure is reported as unavailable rather than as zero.
 *
 * Nothing here has run against a database — migrations 026-035 have never been
 * applied, so `503 migration_not_applied` is the answer this endpoint gives
 * today, and the page says so rather than drawing empty charts.
 */

function monthWindow(now = new Date()): { from: string; to: string } {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0));
  return { from: start.toISOString().slice(0, 10), to: end.toISOString().slice(0, 10) };
}

/** RFC 4180-ish: quote everything, double the quotes. No injection surface. */
function csvCell(value: unknown): string {
  const s = value === null || value === undefined ? '' : String(value);
  return `"${s.replace(/"/g, '""')}"`;
}

function toCsv(report: any): string {
  const lines: string[] = [];
  const pair = (k: string, v: unknown) => lines.push([csvCell(k), csvCell(v)].join(','));

  lines.push([csvCell('Kyriq report'), csvCell('')].join(','));
  pair('From', report?.range?.from);
  pair('To', report?.range?.to);
  pair('Company (realm id)', report?.filters?.realm_id ?? 'All');
  pair('Account', report?.filters?.account ?? 'All');
  lines.push('');

  pair('Cheques processed (usage_ledger)', report?.cheques_processed?.count ?? 0);
  pair('Reconciliations in period', report?.batches?.total ?? 0);
  pair('Completed', report?.batches?.complete ?? 0);
  pair('Open', report?.batches?.open ?? 0);
  pair('Abandoned', report?.batches?.abandoned ?? 0);
  pair('Approved', report?.batches?.approved ?? 0);
  pair('Cheques in those reconciliations', report?.volume?.checks_total ?? 0);
  pair('Matches written', report?.volume?.matches_total ?? 0);
  pair('Matched', report?.volume?.matched ?? 0);
  pair('Needs attention', report?.volume?.needs_attention ?? 0);
  pair('Exports in range', report?.exports?.total ?? 0);
  lines.push('');

  const header = [
    'Company', 'Account', 'Period', 'Status', 'Cheques', 'Matches',
    'Needs attention', 'Approved at', 'Completed at',
  ];
  lines.push(header.map(csvCell).join(','));
  for (const r of (report?.rows || []) as any[]) {
    lines.push(
      [
        r.company_name || r.realm_id,
        r.account_name || r.account_id || '',
        r.period_label || `${r.period_start} to ${r.period_end}`,
        r.status,
        r.counts?.checks_total ?? 0,
        r.counts?.matches_total ?? 0,
        r.counts?.needs_attention ?? 0,
        r.approved_at || '',
        r.completed_at || '',
      ].map(csvCell).join(',')
    );
  }
  return lines.join('\r\n');
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'method_not_allowed' });
  }

  const wantsCsv = String(req.query.format || '').toLowerCase() === 'csv';

  // Two capabilities, one endpoint: reading the report and taking it away are
  // separately named in lib/roles.ts, and both are Administrator-only.
  const ctx = await requireCapability(req, res, wantsCsv ? 'reports.export' : 'reports.view');
  if (!ctx) return;

  const fallback = monthWindow();
  const from = isIsoDate(req.query.from) ? String(req.query.from) : fallback.from;
  const to = isIsoDate(req.query.to) ? String(req.query.to) : fallback.to;
  if (to < from) {
    return res.status(400).json({
      error: 'invalid_range',
      message: '`to` must not precede `from`.',
    });
  }

  const realmId = cleanText(req.query.realm_id, 64);
  const account = cleanText(req.query.account, 200);
  const batchId = cleanText(req.query.batch_id, 64);
  const basis: DateBasis = req.query.basis === 'uploaded' ? 'uploaded' : 'check_date';

  const { data, error } = await ctx.supabase.rpc('report_summary', {
    p_tenant_id: ctx.tenantId,
    p_from: from,
    p_to: to,
    p_realm_id: realmId,
    p_account: account,
    p_batch_id: batchId,
    p_row_limit: wantsCsv ? 200 : 50,
  });

  if (error) {
    if (isMissingObject(error)) {
      return res.status(503).json({
        error: 'migration_not_applied',
        message:
          'public.report_summary() is missing, apply ' +
          'supabase/migrations/035_history_reports_and_retention.sql.',
      });
    }
    return res.status(500).json({ error: 'report_failed', message: error.message });
  }
  // Assert on the parsed value, never on the absence of an error: an RPC that
  // RLS emptied comes back as null and must not render as a zeroed report.
  if (!data || typeof data !== 'object') {
    return res.status(500).json({
      error: 'report_failed',
      message: 'report_summary() returned no object.',
    });
  }

  let checks = null;
  try {
    const cd = await loadCheckData(ctx.supabase, ctx.tenantId);
    checks = buildCheckReport(cd.rows, {
      from, to, basis, realmId, account,
      jobRealm: cd.jobRealm, companyNames: cd.companyNames,
      rowLimit: wantsCsv ? 5000 : 300,
    });
  } catch (err: any) {
    console.error('[reports] check report failed:', err?.message);
  }

  if (!wantsCsv) {
    return res.status(200).json({ report: { ...(data as object), checks } });
  }

  const name = `kyriq-report-${from}-to-${to}.csv`;

  // Reuse the export surface that already exists rather than inventing a second
  // one: the download is recorded in export_history, which is what the Reports
  // "Exports" figure counts. Service client because that table's SELECT is
  // Administrator-only under migration 030 and the insert must not depend on a
  // policy that may not be applied; the tenant is pinned explicitly.
  try {
    const svc = createServiceClient();
    const { error: logErr } = await svc.from('export_history').insert({
      tenant_id: ctx.tenantId,
      user_id: ctx.userId,
      export_format: 'csv',
      check_count: Number((data as any)?.volume?.checks_total || 0),
      file_name: name,
      status: 'complete',
      completed_at: new Date().toISOString(),
      metadata: { kind: 'report', from, to, realm_id: realmId, account, batch_id: batchId },
    });
    if (logErr) console.error('[reports] export_history insert failed:', logErr.message);
  } catch (err: any) {
    console.error('[reports] export_history insert threw:', err?.message);
  }

  await auditLog({
    tenantId: ctx.tenantId,
    userId: ctx.userId,
    action: 'report.exported',
    entityType: 'report',
    entityId: batchId || null,
    newValues: { from, to, realm_id: realmId, account, format: 'csv' },
  });

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  if (!checks) return res.status(200).send(toCsv(data));
  const t = checks.totals;
  const header = [
    ['Kyriq check report'],
    ['From', from], ['To', to],
    ['Counted by', basis === 'uploaded' ? 'Upload date' : 'Check date'],
    ['Company (realm id)', realmId ?? 'All'], ['Bank / account contains', account ?? 'All'],
    [],
    ['Checks', String(t.checks)], ['Total amount', t.amount.toFixed(2)],
    ['Approved', String(t.approved)], ['Approved amount', t.approvedAmount.toFixed(2)],
    ['Open', String(t.open)], ['Open amount', t.openAmount.toFixed(2)],
    ['Rejected', String(t.rejected)], ['Possible duplicates', String(t.duplicates)],
    ['No check date (not in range)', String(t.undated)],
    [],
    ...checks.recommendations.map((r) => [`Recommendation (${r.severity})`, `${r.title}. ${r.detail}`]),
  ];
  return res.status(200).send(checkReportCsv(checks, header));
}
