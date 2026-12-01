'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import {
  AlertOctagon,
  AlertTriangle,
  CheckCircle2,
  CircleDashed,
  Download,
  Info,
  Lock,
  XCircle,
} from 'lucide-react';
import {
  Badge,
  Button,
  Field,
  GlassCard,
  GlassCardTitle,
  Input,
  KpiTile,
  Select,
  Skeleton,
  Table,
  TableEmpty,
  TableScroll,
  TableShell,
  Tbody,
  Td,
  Th,
  Thead,
  Tr,
} from '@/components/ui';
import {
  downloadReportCsv,
  loadMyRole,
  loadReport,
  type DataFailure,
  type ReportSummary,
} from '@/lib/history-client';
import { statusGroup, type CheckReport, type DateBasis, type Recommendation } from '@/lib/check-report';
import { useSpelling } from '@/hooks/useSpelling';

/**
 * Reports — date, company and account filters (CHECKLIST section 13).
 *
 * ADMINISTRATOR ONLY, enforced by GET /api/reports/summary (`reports.view`).
 *
 * The figures come from the checks themselves (lib/check-report.ts), counted
 * by the date written on the check or by the upload date. Reports used to
 * count only reconciliation batches, so a firm working in the extension saw
 * zeros for every range (Michael, 1 Dec). Batches and exports are still here,
 * under "Reconciliations and exports".
 *
 * Layout follows Astryx's design conventions (4px grid, spacing that grows
 * with grouping, one type scale with real steps, status as icon + text,
 * never colour alone).
 */

const iso = (d: Date) => d.toISOString().slice(0, 10);
function monthWindow(offset = 0): { from: string; to: string } {
  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset + 1, 0));
  return { from: iso(start), to: iso(end) };
}
function presets(): { label: string; from: string; to: string }[] {
  const now = new Date();
  const today = iso(now);
  return [
    { label: 'This month', ...monthWindow(0) },
    { label: 'Last month', ...monthWindow(-1) },
    { label: 'Last 90 days', from: iso(new Date(now.getTime() - 89 * 86_400_000)), to: today },
    { label: 'This year', from: `${now.getUTCFullYear()}-01-01`, to: `${now.getUTCFullYear()}-12-31` },
    { label: 'All time', from: '2000-01-01', to: today },
  ];
}

const fmtDate = (d: string) =>
  new Date(`${d}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const fmtRange = (from: string, to: string) => `${fmtDate(from)} – ${fmtDate(to)}`;
const money = (n: number) =>
  n.toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2 });
const pct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 100) : 0);

const SEVERITY: Record<Recommendation['severity'], { icon: typeof Info; cls: string; label: string }> = {
  high: { icon: AlertOctagon, cls: 'text-error', label: 'Act now' },
  medium: { icon: AlertTriangle, cls: 'text-warning', label: 'Worth a look' },
  low: { icon: Info, cls: 'text-brand', label: 'Tip' },
  good: { icon: CheckCircle2, cls: 'text-success', label: 'All clear' },
};

function StatusBadge({ status }: { status: string }) {
  const g = statusGroup(status);
  const Icon = g === 'approved' ? CheckCircle2 : g === 'rejected' ? XCircle : CircleDashed;
  const tone = g === 'approved' ? 'success' : g === 'rejected' ? 'neutral' : 'warning';
  return (
    <Badge tone={tone} size="sm" className="gap-1 capitalize">
      <Icon size={12} aria-hidden />
      {status}
    </Badge>
  );
}

/** A two-part bar: approved (solid) and open (tint), out of the largest row. */
function SplitBar({ approved, open, total, max }: { approved: number; open: number; total: number; max: number }) {
  const w = max > 0 ? (total / max) * 100 : 0;
  return (
    <div className="h-2 w-full rounded-full bg-ink-strong/5" aria-hidden>
      <div className="flex h-2 overflow-hidden rounded-full" style={{ width: `${w}%` }}>
        <div className="bg-success" style={{ width: `${pct(approved, total)}%` }} />
        <div className="bg-warning/70" style={{ width: `${pct(open, total)}%` }} />
      </div>
    </div>
  );
}

function Section({ title, aside, children }: { title: string; aside?: React.ReactNode; children: React.ReactNode }) {
  return (
    <GlassCard padding="md">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <GlassCardTitle className="text-base">{title}</GlassCardTitle>
        {aside ? <span className="text-xs text-ink-soft">{aside}</span> : null}
      </div>
      {children}
    </GlassCard>
  );
}

export default function ReportsPage() {
  const t = useSpelling();
  const quick = useMemo(presets, []);
  const initial = useRef(monthWindow(0)).current;
  const [from, setFrom] = useState(initial.from);
  const [to, setTo] = useState(initial.to);
  const [basis, setBasis] = useState<DateBasis>('check_date');
  const [realmId, setRealmId] = useState('');
  const [account, setAccount] = useState('');
  const [applied, setApplied] = useState({ from: initial.from, to: initial.to, basis: 'check_date' as DateBasis, realmId: '', account: '' });

  const [report, setReport] = useState<ReportSummary | null>(null);
  const [companies, setCompanies] = useState<{ realm_id: string; company_name: string | null }[]>([]);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<DataFailure | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [role, setRole] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);

  useEffect(() => {
    loadMyRole().then((r) => setRole(r));
  }, []);

  const fetchReport = useCallback(async () => {
    setLoading(true);
    const result = await loadReport({
      from: applied.from,
      to: applied.to,
      basis: applied.basis,
      realmId: applied.realmId || null,
      account: applied.account || null,
    });
    if (result.kind !== 'report') {
      setFailure(result);
      setReport(null);
      setLoading(false);
      return;
    }
    setFailure(null);
    setReport(result.report);
    if (!applied.realmId) {
      // Companies from the checks (every company the firm uploaded for) and
      // from batches, so the list does not shrink to the chosen one.
      const map = new Map<string, string | null>();
      for (const c of result.report.companies) map.set(c.realm_id, c.company_name);
      for (const b of result.report.checks?.byCompany || []) if (b.key !== 'none') map.set(b.key, b.label);
      setCompanies(Array.from(map, ([realm_id, company_name]) => ({ realm_id, company_name })));
    }
    setLoading(false);
  }, [applied]);

  useEffect(() => {
    fetchReport();
  }, [fetchReport]);

  const rangeInvalid = to < from;
  const apply = (over?: Partial<typeof applied>) => {
    const next = { from, to, basis, realmId, account: account.trim(), ...over };
    if (next.to < next.from) return;
    if (over?.from) setFrom(over.from);
    if (over?.to) setTo(over.to);
    setApplied(next);
  };
  const reset = () => {
    setFrom(initial.from);
    setTo(initial.to);
    setBasis('check_date');
    setRealmId('');
    setAccount('');
    setApplied({ from: initial.from, to: initial.to, basis: 'check_date', realmId: '', account: '' });
  };

  const exportCsv = async () => {
    setExporting(true);
    setExportError(null);
    const err = await downloadReportCsv({
      from: applied.from,
      to: applied.to,
      basis: applied.basis,
      realmId: applied.realmId || null,
      account: applied.account || null,
    });
    if (err) setExportError(err.message);
    setExporting(false);
  };

  const c: CheckReport | null = report?.checks ?? null;
  const tt = c?.totals;
  const companyLabel = applied.realmId
    ? companies.find((x) => x.realm_id === applied.realmId)?.company_name || applied.realmId
    : 'All companies';
  const monthMax = Math.max(0, ...(c?.byMonth.map((m) => m.count) || [0]));
  const companyMax = Math.max(0, ...(c?.byCompany.map((m) => m.count) || [0]));
  const ageMax = Math.max(0, ...(c?.ageing.map((a) => a.count) || [0]));
  const needsLook = (tt?.duplicates ?? 0) + (tt?.lowConfidence ?? 0) + (tt?.undated ?? 0) + (tt?.oddYear ?? 0);
  const rows = c ? (showAll ? c.rows : c.rows.slice(0, 25)) : [];

  return (
    <div className="mx-auto max-w-7xl space-y-6 p-4 sm:p-6" data-tone="calm">
      {/* ── Header ─────────────────────────────────────────────── */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <h1 className="font-heading text-2xl font-semibold text-ink-strong">Reports</h1>
            <Badge tone="outline" size="sm">
              <Lock size={11} aria-hidden /> Administrators
            </Badge>
          </div>
          <p className="max-w-2xl text-sm text-ink-soft">
            {t('Every cheque Kyriq has read for your firm: what is approved, what is still open, and what to do next.')}
          </p>
        </div>
        <Button
          size="sm"
          variant="secondary"
          icon={<Download size={14} />}
          loading={exporting}
          disabled={!report || !!failure}
          onClick={exportCsv}
        >
          Export CSV
        </Button>
      </div>

      {/* ── Filters ────────────────────────────────────────────── */}
      <GlassCard padding="sm">
        <div className="space-y-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-[1fr_1fr_1.1fr_1.2fr_1fr_auto] lg:items-end">
            <Field label="From" htmlFor="report-from">
              <Input id="report-from" type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} />
            </Field>
            <Field
              label="To"
              htmlFor="report-to"
              error={rangeInvalid ? 'The end date cannot precede the start date.' : undefined}
            >
              <Input id="report-to" type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} />
            </Field>
            <Field label="Count by" htmlFor="report-basis">
              <Select id="report-basis" value={basis} onChange={(e) => setBasis(e.target.value as DateBasis)}>
                <option value="check_date">{t('Date on the cheque')}</option>
                <option value="uploaded">Date uploaded</option>
              </Select>
            </Field>
            <Field label="Company" htmlFor="report-company">
              <Select id="report-company" value={realmId} onChange={(e) => setRealmId(e.target.value)}>
                <option value="">All companies</option>
                {companies.map((x) => (
                  <option key={x.realm_id} value={x.realm_id}>
                    {x.company_name || x.realm_id}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Bank or account" htmlFor="report-account">
              <Input
                id="report-account"
                value={account}
                placeholder="All"
                onChange={(e) => setAccount(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && apply()}
              />
            </Field>
            <Button size="sm" onClick={() => apply()} disabled={rangeInvalid || loading}>
              Apply
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-ink-soft">Quick range:</span>
            {quick.map((p) => {
              const on = applied.from === p.from && applied.to === p.to;
              return (
                <button
                  key={p.label}
                  type="button"
                  onClick={() => apply({ from: p.from, to: p.to })}
                  aria-pressed={on}
                  className={`min-h-7 rounded-full border px-3 text-xs font-medium transition-colors ${
                    on
                      ? 'border-brand bg-brand/10 text-brand-dark'
                      : 'border-glass-hairline bg-white/60 text-ink-body hover:border-brand/40'
                  }`}
                >
                  {p.label}
                </button>
              );
            })}
            <Button size="sm" variant="link" onClick={reset} disabled={loading}>
              Reset
            </Button>
          </div>
        </div>
      </GlassCard>

      {failure ? (
        <GlassCard padding="md">
          <div className="flex items-start gap-3">
            {failure.kind === 'forbidden' ? (
              <Lock size={18} className="mt-0.5 shrink-0 text-ink-faint" aria-hidden />
            ) : (
              <AlertTriangle size={18} className="mt-0.5 shrink-0 text-warning" aria-hidden />
            )}
            <div>
              <GlassCardTitle className="text-base">
                {failure.kind === 'forbidden'
                  ? 'Reports are for Administrators'
                  : failure.kind === 'migration_not_applied'
                    ? 'Reports are not available yet'
                    : 'The report could not be loaded'}
              </GlassCardTitle>
              <p role="alert" className="mt-1 text-sm text-ink-body">
                {failure.message}
              </p>
              {failure.kind === 'forbidden' ? (
                <p className="mt-2 text-xs text-ink-faint">
                  Your account{role ? ` (${role})` : ''} can run reconciliations and read History. Ask a
                  firm Administrator for reports and exports.
                </p>
              ) : null}
            </div>
          </div>
        </GlassCard>
      ) : null}

      {exportError ? (
        <p role="alert" className="rounded-card border border-error-border bg-error-bg px-4 py-3 text-sm text-error-text">
          {exportError}
        </p>
      ) : null}

      {!failure ? (
        <>
          <p className="nums text-sm text-ink-body">
            <span className="font-medium text-ink-strong">{fmtRange(applied.from, applied.to)}</span>
            {' · '}
            {applied.basis === 'uploaded' ? 'by upload date' : t('by the date on the cheque')}
            {' · '}
            {companyLabel}
            {applied.account ? ` · bank contains “${applied.account}”` : ''}
          </p>

          {/* ── Headline figures ─────────────────────────────── */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <KpiTile
              label={t('Cheques in range')}
              value={tt?.checks ?? 0}
              caption={tt ? `${money(tt.amount)} total` : undefined}
              loading={loading}
            />
            <KpiTile
              label="Approved"
              value={tt?.approved ?? 0}
              caption={tt ? `${money(tt.approvedAmount)} · ${tt.clearedRate}% of range` : undefined}
              tone="success"
              loading={loading}
            />
            <KpiTile
              label="Still open"
              value={tt?.open ?? 0}
              caption={tt ? `${money(tt.openAmount)} waiting` : undefined}
              tone={tt && tt.open > 0 ? 'warning' : 'neutral'}
              href="/qb-comparisons"
              loading={loading}
            />
            <KpiTile
              label="Needs a look"
              value={needsLook}
              caption={
                tt
                  ? `${tt.duplicates} possible duplicates · ${tt.lowConfidence} low confidence${tt.undated ? ` · ${tt.undated} undated` : ''}${tt.oddYear ? ` · ${tt.oddYear} odd year` : ''}`
                  : undefined
              }
              tone={needsLook > 0 ? 'error' : 'neutral'}
              loading={loading}
            />
          </div>

          {/* ── What to do next ──────────────────────────────── */}
          <Section title="What to do next" aside={c ? `${c.recommendations.length} from this range` : undefined}>
            {loading ? (
              <div className="space-y-2">
                <Skeleton shape="text" className="w-3/4" />
                <Skeleton shape="text" className="w-1/2" />
              </div>
            ) : !c ? (
              <p className="text-sm text-ink-body">
                {t('The cheque figures could not be read just now. Try Apply again in a moment.')}
              </p>
            ) : (
              <ul className="divide-y divide-glass-hairline">
                {c.recommendations.map((r) => {
                  const s = SEVERITY[r.severity];
                  return (
                    <li key={r.id} className="flex items-start gap-3 py-3 first:pt-0 last:pb-0">
                      <s.icon size={18} className={`mt-0.5 shrink-0 ${s.cls}`} aria-hidden />
                      <div className="min-w-0 flex-1 space-y-1">
                        <p className="text-sm font-semibold text-ink-strong">
                          <span className="sr-only">{s.label}: </span>
                          {r.title}
                        </p>
                        <p className="text-sm text-ink-body">{r.detail}</p>
                      </div>
                      {r.action ? (
                        <Link
                          href={r.action.href}
                          className="shrink-0 self-center whitespace-nowrap text-sm font-medium text-brand-dark hover:underline"
                        >
                          {r.action.label} →
                        </Link>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </Section>

          {c && c.totals.checks > 0 ? (
            <>
              {/* ── Breakdowns ───────────────────────────────── */}
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                <Section
                  title={applied.basis === 'uploaded' ? 'By month uploaded' : t('By cheque month')}
                  aside={
                    <span className="inline-flex items-center gap-3">
                      <span className="inline-flex items-center gap-1"><i className="h-2 w-2 rounded-full bg-success" />Approved</span>
                      <span className="inline-flex items-center gap-1"><i className="h-2 w-2 rounded-full bg-warning/70" />Open</span>
                    </span>
                  }
                >
                  <ul className="space-y-3">
                    {c.byMonth.map((m) => (
                      <li key={m.key} className="space-y-1">
                        <div className="nums flex items-baseline justify-between gap-2 text-sm">
                          <span className="font-medium text-ink-strong">{m.label}</span>
                          <span className="text-ink-body">
                            {m.count} · {money(m.amount)} · <span className="text-success-text">{m.approved} approved</span>
                          </span>
                        </div>
                        <SplitBar approved={m.approved} open={m.open} total={m.count} max={monthMax} />
                      </li>
                    ))}
                  </ul>
                </Section>

                <Section title="Open items by age" aside={t('Days since the date on the cheque')}>
                  <ul className="space-y-3">
                    {c.ageing.map((a, i) => (
                      <li key={a.label} className="space-y-1">
                        <div className="nums flex items-baseline justify-between gap-2 text-sm">
                          <span className="font-medium text-ink-strong">{a.label}</span>
                          <span className="text-ink-body">
                            {a.count} · {money(a.amount)}
                          </span>
                        </div>
                        <div className="h-2 w-full rounded-full bg-ink-strong/5" aria-hidden>
                          <div
                            className={`h-2 rounded-full ${i >= 2 && i < 4 ? 'bg-error/70' : i === 4 ? 'bg-ink-faint/50' : 'bg-warning/70'}`}
                            style={{ width: `${ageMax ? (a.count / ageMax) * 100 : 0}%` }}
                          />
                        </div>
                      </li>
                    ))}
                  </ul>
                </Section>

                <Section title="By company">
                  <ul className="space-y-3">
                    {c.byCompany.map((m) => (
                      <li key={m.key} className="space-y-1">
                        <div className="nums flex items-baseline justify-between gap-2 text-sm">
                          <span className="truncate font-medium text-ink-strong">{m.label}</span>
                          <span className="shrink-0 text-ink-body">
                            {m.count} · {pct(m.approved, m.count)}% approved
                          </span>
                        </div>
                        <SplitBar approved={m.approved} open={m.open} total={m.count} max={companyMax} />
                      </li>
                    ))}
                  </ul>
                </Section>

                <Section title="Largest payees" aside="By amount in range">
                  <ul className="divide-y divide-glass-hairline">
                    {c.topPayees.map((p) => (
                      <li key={p.payee} className="nums flex items-baseline justify-between gap-3 py-2 text-sm first:pt-0 last:pb-0">
                        <span className="truncate text-ink-strong">{p.payee}</span>
                        <span className="shrink-0 text-ink-body">
                          {p.count} {p.count === 1 ? 'check' : 'checks'} · <span className="font-medium text-ink-strong">{money(p.amount)}</span>
                        </span>
                      </li>
                    ))}
                  </ul>
                </Section>
              </div>

              {/* ── Largest open checks ──────────────────────── */}
              {c.openItems.length > 0 ? (
                <Section title={t('Largest open cheques')} aside="Clear these first: they move the balance most">
                  <CheckTable rows={c.openItems} compact />
                </Section>
              ) : null}

              {/* ── Every check ──────────────────────────────── */}
              <Section
                title={t('Every cheque in range')}
                aside={`${Math.min(rows.length, c.rows.length)} of ${c.totals.checks}${c.totals.checks > c.rowLimit ? ` (first ${c.rowLimit} listed; the CSV has them all)` : ''}`}
              >
                <CheckTable rows={rows} />
                {c.rows.length > 25 ? (
                  <div className="mt-3">
                    <Button size="sm" variant="link" onClick={() => setShowAll((v) => !v)}>
                      {showAll ? 'Show fewer' : `Show all ${c.rows.length}`}
                    </Button>
                  </div>
                ) : null}
              </Section>
            </>
          ) : null}

          {/* ── Reconciliations and exports (the batch figures) ─── */}
          <GlassCard padding="sm">
            <details>
              <summary className="cursor-pointer text-sm font-semibold text-ink-strong">
                Reconciliations and exports
                <span className="ml-2 font-normal text-ink-soft">
                  {report ? `${report.batches.total} reconciliations · ${report.exports.total} exports in range` : ''}
                </span>
              </summary>
              <div className="mt-3 space-y-3 text-sm text-ink-body">
                <p>
                  A reconciliation is a period you open on the Reconcile page. {report?.batches.complete ?? 0} completed,{' '}
                  {report?.batches.open ?? 0} open, {report?.batches.abandoned ?? 0} abandoned.{' '}
                  {t('Cheques approved in the extension count above whether or not they belong to one.')}
                </p>
                {report && report.rows.length > 0 ? (
                  <TableShell>
                    <TableScroll className="overflow-x-auto">
                      <Table className="min-w-[40rem]">
                        <Thead>
                          <Tr>
                            <Th>Company &amp; account</Th>
                            <Th>Period</Th>
                            <Th>Status</Th>
                            <Th numeric>{t('Cheques')}</Th>
                            <Th numeric>Needs attention</Th>
                          </Tr>
                        </Thead>
                        <Tbody>
                          {report.rows.map((r) => (
                            <Tr key={r.id}>
                              <Td>
                                <div className="font-medium text-ink-strong">{r.company_name || r.realm_id}</div>
                                <div className="text-xs text-ink-faint">{r.account_name || r.account_id || 'No account recorded'}</div>
                              </Td>
                              <Td>{r.period_label || `${r.period_start} – ${r.period_end}`}</Td>
                              <Td className="capitalize">{r.status}</Td>
                              <Td numeric>{r.counts?.checks_total ?? 0}</Td>
                              <Td numeric>{r.counts?.needs_attention ?? 0}</Td>
                            </Tr>
                          ))}
                        </Tbody>
                      </Table>
                    </TableScroll>
                  </TableShell>
                ) : null}
                {Object.keys(report?.exports.by_format || {}).length > 0 ? (
                  <div className="flex flex-wrap gap-2">
                    {Object.entries(report!.exports.by_format).map(([fmt, n]) => (
                      <Badge key={fmt} tone="outline" size="sm">
                        <span className="uppercase">{fmt}</span> <span className="nums">{n}</span>
                      </Badge>
                    ))}
                  </div>
                ) : null}
              </div>
            </details>
          </GlassCard>

          <GlassCard padding="sm">
            <details className="text-sm text-ink-body">
              <summary className="cursor-pointer font-semibold text-ink-strong">How these are counted</summary>
              <ul className="mt-2 list-disc space-y-1 pl-5">
                <li>{t('“Date on the cheque” uses the date Kyriq read from each cheque. Cheques with no readable date are counted under “undated”, not in any range.')}</li>
                <li>“Date uploaded” uses the day the file was uploaded to Kyriq.</li>
                <li>Approved includes approved, cleared and exported. Open is everything not yet approved or rejected.</li>
                <li>A possible duplicate has the same number and amount as another check of the same company filter.</li>
                <li>Low confidence means Kyriq&apos;s reading scored under 80%.</li>
                <li>The bank filter matches the bank name read from the check.</li>
              </ul>
            </details>
          </GlassCard>
        </>
      ) : null}
    </div>
  );
}

function CheckTable({ rows, compact }: { rows: CheckReport['rows']; compact?: boolean }) {
  return (
    <TableShell>
      <TableScroll className={`overflow-x-auto ${compact ? '' : 'max-h-[70vh]'}`}>
        <Table className="min-w-[48rem]">
          <Thead>
            <Tr>
              <Th>Date</Th>
              <Th>Number</Th>
              <Th>Payee</Th>
              <Th numeric>Amount</Th>
              <Th>Status</Th>
              <Th>Company</Th>
              <Th numeric>Age</Th>
            </Tr>
          </Thead>
          <Tbody>
            {rows.length === 0 ? (
              <TableEmpty colSpan={7} title="Nothing to list" description="No checks match these filters." />
            ) : (
              rows.map((r) => (
                <Tr key={r.id}>
                  <Td className="nums whitespace-nowrap">{r.checkDate ? fmtDate(r.checkDate) : <span className="text-ink-faint">No date</span>}</Td>
                  <Td className="nums">
                    {r.checkNumber || '–'}
                    {r.duplicate ? (
                      <Badge tone="error" size="sm" className="ml-2 gap-1">
                        <AlertTriangle size={11} aria-hidden /> Duplicate?
                      </Badge>
                    ) : null}
                  </Td>
                  <Td className="max-w-[16rem] truncate">{r.payee || <span className="text-ink-faint">Unknown</span>}</Td>
                  <Td numeric className="font-medium text-ink-strong">{money(r.amount)}</Td>
                  <Td>
                    <StatusBadge status={r.status} />
                    {r.confidence != null && r.confidence < 0.8 && statusGroup(r.status) === 'open' ? (
                      <span className="ml-2 text-xs text-warning-text">{Math.round(r.confidence * 100)}% read</span>
                    ) : null}
                  </Td>
                  <Td muted className="max-w-[12rem] truncate">{r.company}</Td>
                  <Td numeric muted>{r.ageDays == null ? '–' : `${r.ageDays}d`}</Td>
                </Tr>
              ))
            )}
          </Tbody>
        </Table>
      </TableScroll>
    </TableShell>
  );
}
