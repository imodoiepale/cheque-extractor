/**
 * The check-level report: what Reports shows from the checks themselves.
 *
 * Reports used to count only reconciliation batches and the usage ledger, so a
 * firm that worked in the extension (checks approved one by one, no batch) saw
 * zeros for every range (Michael, 1 Dec: July and August showed 0 while 25 of
 * his 29 checks dated in those months were approved). This counts the checks
 * table directly, by check date or by upload date.
 *
 * Pure: the API reads the rows, this turns them into figures and
 * recommendations. Checked by scripts/check-check-report.ts.
 */

export type DateBasis = 'check_date' | 'uploaded';

export interface CheckRow {
  id: string;
  job_id: string | null;
  realm_id: string | null;
  check_number: string | null;
  payee: string | null;
  amount: number | string | null;
  check_date: string | null;
  bank_name: string | null;
  status: string | null;
  confidence_summary: number | string | null;
  created_at: string;
  updated_at: string | null;
  approved_at: string | null;
}

export interface ReportOptions {
  from: string; // YYYY-MM-DD, inclusive
  to: string; // YYYY-MM-DD, inclusive
  basis: DateBasis;
  realmId?: string | null;
  account?: string | null;
  /** job_id -> realm_id, for checks that do not carry their own realm. */
  jobRealm?: Record<string, string | null>;
  companyNames?: Record<string, string | null>;
  today?: string; // YYYY-MM-DD, for ageing; defaults to now
  rowLimit?: number;
}

export interface Bucket {
  key: string;
  label: string;
  count: number;
  amount: number;
  approved: number;
  open: number;
}

export interface Recommendation {
  id: string;
  severity: 'high' | 'medium' | 'low' | 'good';
  title: string;
  detail: string;
  action?: { label: string; href: string };
}

export interface CheckReport {
  basis: DateBasis;
  totals: {
    checks: number;
    amount: number;
    approved: number;
    approvedAmount: number;
    open: number;
    openAmount: number;
    rejected: number;
    rejectedAmount: number;
    lowConfidence: number;
    duplicates: number;
    /** Dated over a year before upload: usually a misread year. */
    oddYear: number;
    /** Checks with no readable date. Outside every check-date range, so listed apart. */
    undated: number;
    clearedRate: number; // 0-100, approved / (checks - rejected)
  };
  byMonth: Bucket[];
  byCompany: Bucket[];
  byStatus: { status: string; count: number; amount: number }[];
  topPayees: { payee: string; count: number; amount: number }[];
  ageing: { label: string; count: number; amount: number }[];
  openItems: ReportCheck[];
  rows: ReportCheck[];
  rowLimit: number;
  /** When the filter found nothing, where this firm's checks actually are. */
  dataSpan: { firstCheckDate: string | null; lastCheckDate: string | null; firstUpload: string | null; lastUpload: string | null; total: number };
  recommendations: Recommendation[];
}

export interface ReportCheck {
  id: string;
  checkNumber: string | null;
  payee: string | null;
  amount: number;
  checkDate: string | null;
  uploadedAt: string;
  status: string;
  company: string | null;
  bank: string | null;
  confidence: number | null;
  ageDays: number | null;
  duplicate: boolean;
}

const APPROVED = new Set(['approved', 'cleared', 'exported']);
const REJECTED = new Set(['rejected', 'void', 'voided', 'deleted']);
const LOW_CONFIDENCE = 0.8;

const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const day = (iso: string | null | undefined) => (iso ? String(iso).slice(0, 10) : null);
const daysBetween = (a: string, b: string) =>
  Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
const money = (n: number) =>
  `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const monthLabel = (ym: string) =>
  new Date(`${ym}-01T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });

export function statusGroup(status: string | null): 'approved' | 'rejected' | 'open' {
  const s = (status || 'pending').toLowerCase();
  if (APPROVED.has(s)) return 'approved';
  if (REJECTED.has(s)) return 'rejected';
  return 'open';
}

export function buildCheckReport(all: CheckRow[], o: ReportOptions): CheckReport {
  const today = o.today || new Date().toISOString().slice(0, 10);
  const rowLimit = o.rowLimit ?? 200;
  const realmOf = (c: CheckRow) => c.realm_id || (c.job_id ? o.jobRealm?.[c.job_id] ?? null : null);
  const nameOf = (realm: string | null) =>
    realm
      ? o.companyNames?.[realm] || `QuickBooks company …${realm.slice(-4)} (not connected now)`
      : 'No company recorded';

  // Where this firm's checks are at all, before any filter: the empty state
  // points here instead of saying "nothing".
  const checkDates = all.map((c) => day(c.check_date)).filter(Boolean).sort() as string[];
  const uploads = all.map((c) => day(c.created_at)).filter(Boolean).sort() as string[];
  const dataSpan = {
    firstCheckDate: checkDates[0] ?? null,
    lastCheckDate: checkDates[checkDates.length - 1] ?? null,
    firstUpload: uploads[0] ?? null,
    lastUpload: uploads[uploads.length - 1] ?? null,
    total: all.length,
  };

  const account = o.account?.trim().toLowerCase() || null;
  const scoped = all.filter((c) => {
    if (o.realmId && realmOf(c) !== o.realmId) return false;
    if (account && !(c.bank_name || '').toLowerCase().includes(account)) return false;
    return true;
  });

  // Undated checks cannot fall in a check-date range; they are counted apart.
  const undated = o.basis === 'check_date' ? scoped.filter((c) => !day(c.check_date)).length : 0;
  const inRange = scoped.filter((c) => {
    const d = o.basis === 'check_date' ? day(c.check_date) : day(c.created_at);
    return !!d && d >= o.from && d <= o.to;
  });

  // Same number and amount twice is almost always one check uploaded twice.
  const dupKey = (c: CheckRow) =>
    c.check_number ? `${String(c.check_number).replace(/^0+/, '')}|${num(c.amount).toFixed(2)}` : null;
  const seen = new Map<string, number>();
  for (const c of scoped) {
    const k = dupKey(c);
    if (k && statusGroup(c.status) !== 'rejected') seen.set(k, (seen.get(k) || 0) + 1);
  }
  const isDup = (c: CheckRow) => {
    const k = dupKey(c);
    return !!k && (seen.get(k) || 0) > 1;
  };

  const toRow = (c: CheckRow): ReportCheck => {
    const d = day(c.check_date);
    return {
      id: c.id,
      checkNumber: c.check_number,
      payee: c.payee,
      amount: num(c.amount),
      checkDate: d,
      uploadedAt: c.created_at,
      status: (c.status || 'pending').toLowerCase(),
      company: nameOf(realmOf(c)),
      bank: c.bank_name,
      confidence: c.confidence_summary == null ? null : num(c.confidence_summary),
      ageDays: d ? daysBetween(d, today) : null,
      duplicate: isDup(c),
    };
  };

  const totals = {
    checks: inRange.length,
    amount: 0,
    approved: 0,
    approvedAmount: 0,
    open: 0,
    openAmount: 0,
    rejected: 0,
    rejectedAmount: 0,
    lowConfidence: 0,
    duplicates: 0,
    oddYear: 0,
    undated,
    clearedRate: 0,
  };
  const months = new Map<string, Bucket>();
  const companies = new Map<string, Bucket>();
  const statuses = new Map<string, { status: string; count: number; amount: number }>();
  const payees = new Map<string, { payee: string; count: number; amount: number }>();
  const ageing = [
    { label: 'Under 30 days', min: -Infinity, max: 29, count: 0, amount: 0 },
    { label: '30–59 days', min: 30, max: 59, count: 0, amount: 0 },
    { label: '60–89 days', min: 60, max: 89, count: 0, amount: 0 },
    { label: '90 days or more', min: 90, max: Infinity, count: 0, amount: 0 },
    { label: 'No check date', min: NaN, max: NaN, count: 0, amount: 0 },
  ];

  const bump = (map: Map<string, Bucket>, key: string, label: string, c: CheckRow) => {
    const b = map.get(key) || { key, label, count: 0, amount: 0, approved: 0, open: 0 };
    b.count++;
    b.amount += num(c.amount);
    const g = statusGroup(c.status);
    if (g === 'approved') b.approved++;
    if (g === 'open') b.open++;
    map.set(key, b);
  };

  for (const c of inRange) {
    const amt = num(c.amount);
    const g = statusGroup(c.status);
    totals.amount += amt;
    if (g === 'approved') { totals.approved++; totals.approvedAmount += amt; }
    if (g === 'rejected') { totals.rejected++; totals.rejectedAmount += amt; }
    if (g === 'open') {
      totals.open++;
      totals.openAmount += amt;
      const d = day(c.check_date);
      const age = d ? daysBetween(d, today) : NaN;
      const bucket = Number.isNaN(age) ? ageing[4] : ageing.find((a) => age >= a.min && age <= a.max)!;
      bucket.count++;
      bucket.amount += amt;
    }
    if (c.confidence_summary != null && num(c.confidence_summary) < LOW_CONFIDENCE && g === 'open') totals.lowConfidence++;
    if (isDup(c)) totals.duplicates++;
    const cd = day(c.check_date);
    const up = day(c.created_at);
    if (cd && up && g === 'open' && daysBetween(cd, up) > 365) totals.oddYear++;

    const d = o.basis === 'check_date' ? day(c.check_date) : day(c.created_at);
    if (d) bump(months, d.slice(0, 7), monthLabel(d.slice(0, 7)), c);
    const realm = realmOf(c);
    bump(companies, realm || 'none', nameOf(realm), c);

    const s = (c.status || 'pending').toLowerCase();
    const st = statuses.get(s) || { status: s, count: 0, amount: 0 };
    st.count++;
    st.amount += amt;
    statuses.set(s, st);

    const p = (c.payee || '').trim() || 'Unknown payee';
    const pe = payees.get(p.toLowerCase()) || { payee: p, count: 0, amount: 0 };
    pe.count++;
    pe.amount += amt;
    payees.set(p.toLowerCase(), pe);
  }
  const decided = totals.checks - totals.rejected;
  totals.clearedRate = decided > 0 ? Math.round((totals.approved / decided) * 100) : 0;

  const rows = inRange
    .map(toRow)
    .sort((a, b) => (b.checkDate || '').localeCompare(a.checkDate || '') || b.amount - a.amount);
  const openItems = rows
    .filter((r) => statusGroup(r.status) === 'open')
    .sort((a, b) => b.amount - a.amount)
    .slice(0, 10);

  const report: CheckReport = {
    basis: o.basis,
    totals,
    byMonth: Array.from(months.values()).sort((a, b) => a.key.localeCompare(b.key)),
    byCompany: Array.from(companies.values()).sort((a, b) => b.amount - a.amount),
    byStatus: Array.from(statuses.values()).sort((a, b) => b.count - a.count),
    topPayees: Array.from(payees.values()).sort((a, b) => b.amount - a.amount).slice(0, 8),
    ageing: ageing.map(({ label, count, amount }) => ({ label, count, amount })),
    openItems,
    rows: rows.slice(0, rowLimit),
    rowLimit,
    dataSpan,
    recommendations: [],
  };
  report.recommendations = recommend(report, o);
  return report;
}

function recommend(r: CheckReport, o: ReportOptions): Recommendation[] {
  const t = r.totals;
  const out: Recommendation[] = [];
  const review = { label: 'Review open checks', href: '/qb-comparisons' };

  if (t.checks === 0) {
    const span = r.dataSpan;
    if (span.total === 0) {
      out.push({
        id: 'no-data', severity: 'low', title: 'No checks uploaded yet',
        detail: 'Upload a statement or a batch of check images. Kyriq reads each check and matches it to QuickBooks.',
        action: { label: 'Upload checks', href: '/upload' },
      });
    } else if (o.basis === 'check_date' && span.firstCheckDate) {
      out.push({
        id: 'range-empty', severity: 'medium', title: 'No checks are dated in this range',
        detail: `This firm's checks are dated ${span.firstCheckDate} to ${span.lastCheckDate}. Widen the range, or switch "Count by" to upload date to see what was uploaded in this period.`,
      });
    } else {
      out.push({
        id: 'range-empty', severity: 'medium', title: 'Nothing was uploaded in this range',
        detail: `Uploads run from ${span.firstUpload} to ${span.lastUpload}. Switch "Count by" to check date to see checks by the date written on them.`,
      });
    }
    return out;
  }

  const old = r.ageing.filter((a) => a.label === '60–89 days' || a.label === '90 days or more');
  const oldCount = old.reduce((s, a) => s + a.count, 0);
  const oldAmount = old.reduce((s, a) => s + a.amount, 0);
  if (oldCount > 0) {
    out.push({
      id: 'stale', severity: 'high',
      title: `${oldCount} open ${oldCount === 1 ? 'check is' : 'checks are'} 60+ days old (${money(oldAmount)})`,
      detail: 'Checks this old that have not cleared are often lost, voided or never cashed. Confirm them with the payee, then approve, void or mark them as outstanding in QuickBooks so the bank balance stays true.',
      action: review,
    });
  }
  if (t.duplicates > 0) {
    out.push({
      id: 'duplicates', severity: 'high',
      title: `${t.duplicates} checks share a number and amount with another check`,
      detail: 'Usually the same check uploaded twice. Approve one and reject the copy, or the payment is counted twice.',
      action: review,
    });
  }
  if (t.oddYear > 0) {
    out.push({
      id: 'odd-year', severity: 'medium',
      title: `${t.oddYear} open ${t.oddYear === 1 ? 'check is' : 'checks are'} dated over a year before upload`,
      detail: 'Usually the year was misread (a 2026 check read as 2020). Correct the date in Review so the check lands in the right month and matches in QuickBooks.',
      action: { label: 'Review open checks', href: '/qb-comparisons' },
    });
  }
  if (t.lowConfidence > 0) {
    out.push({
      id: 'low-confidence', severity: 'medium',
      title: `${t.lowConfidence} open ${t.lowConfidence === 1 ? 'check was' : 'checks were'} read with low confidence`,
      detail: 'Check the number, date and amount against the image before approving. A clearer scan (300 dpi, flat, no shadow) reads better next time.',
      action: review,
    });
  }
  if (t.undated > 0) {
    out.push({
      id: 'undated', severity: 'medium',
      title: `${t.undated} ${t.undated === 1 ? 'check has' : 'checks have'} no readable date`,
      detail: 'They cannot appear in a check-date range. Add the date in Review, or switch "Count by" to upload date to include them.',
      action: review,
    });
  }
  if (t.open > 0 && t.clearedRate < 80) {
    out.push({
      id: 'clear-rate', severity: t.clearedRate < 50 ? 'high' : 'medium',
      title: `${t.clearedRate}% of checks in range are approved; ${t.open} still open (${money(t.openAmount)})`,
      detail: 'Run Sync in the extension, then use "Approve all matched" for exact matches and review the rest. Open checks carry into next month\'s reconciliation.',
      action: review,
    });
  }
  const top = r.byCompany[0];
  if (r.byCompany.length > 1 && top && top.open > 0) {
    out.push({
      id: 'company-focus', severity: 'low',
      title: `Most open work is in ${top.label}`,
      detail: `${top.open} of its ${top.count} checks are still open. Start there to move the most money.`,
    });
  }
  if (out.length === 0) {
    out.push({
      id: 'all-clear', severity: 'good',
      title: `All ${t.checks} checks in range are decided`,
      detail: 'Nothing is waiting. Export this report for the client file, then reconcile the bank account in QuickBooks.',
    });
  }
  const rank = { high: 0, medium: 1, low: 2, good: 3 } as const;
  return out.sort((a, b) => rank[a.severity] - rank[b.severity]);
}

/** CSV of the check rows, quoted throughout. */
export function checkReportCsv(r: CheckReport, header: string[][]): string {
  const cell = (v: unknown) => `"${(v == null ? '' : String(v)).replace(/"/g, '""')}"`;
  const lines = header.map((row) => row.map(cell).join(','));
  lines.push('');
  lines.push(['Check date', 'Check #', 'Payee', 'Amount', 'Status', 'Company', 'Bank', 'Confidence', 'Possible duplicate', 'Uploaded'].map(cell).join(','));
  for (const c of r.rows) {
    lines.push([
      c.checkDate || '', c.checkNumber || '', c.payee || '', c.amount.toFixed(2), c.status, c.company || '',
      c.bank || '', c.confidence == null ? '' : Math.round(c.confidence * 100) + '%', c.duplicate ? 'yes' : '', c.uploadedAt.slice(0, 10),
    ].map(cell).join(','));
  }
  return lines.join('\r\n');
}
