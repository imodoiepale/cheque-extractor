/**
 * Kyriq email copy and the one layout every message uses.
 *
 * CHECKLIST section 9. Twenty templates: six whose triggers already existed,
 * three QuickBooks ones unblocked by the connection-health column in migration
 * 034, ten trial/usage ones driven off public.tenant_usage_state(), and the
 * annual renewal reminder CHECKLIST section 7 asks for.
 *
 * Two rules are enforced here rather than left to reviewers:
 *
 *  1. A 'notification' template CANNOT be rendered without an unsubscribe URL.
 *     renderTemplate() throws. The published privacy policy promises an
 *     unsubscribe link, so shipping a usage digest without one is a compliance
 *     exposure, not a cosmetic miss.
 *
 *  2. The meter counts checks that were PROCESSED, never ones that were
 *     uploaded. The email specification says "uploads"; the website, the FAQ
 *     and STRIPE-BILLING-REQUIREMENTS.md all say processed and count only on
 *     success, and the Stripe document is the higher source of truth
 *     (CHECKLIST section 0). The word "upload" therefore does not appear in
 *     any sentence below that states a count — scripts/check-email.ts fails
 *     the build if it comes back. This DIVERGES FROM LOCKED COPY and needs
 *     Michael's sign-off; it is written the authoritative way rather than the
 *     locked way deliberately, because the locked way would contradict the
 *     invoice.
 */

import { spell, type Spelling } from '@/lib/spelling';
import { emailShell } from './layout';

export type EmailCategory = 'transactional' | 'notification';

export interface EmailCta {
  label: string;
  url: string;
}

export interface EmailBody {
  /** Plain sentences. Rendered as <p> and as the text/plain body. */
  paragraphs: string[];
  cta?: EmailCta;
  /** Small print under the CTA, e.g. a link expiry. */
  footnote?: string;
}

export interface EmailTemplate {
  category: EmailCategory;
  /** Which spec email this is, for the log and for tracing back to the docs. */
  spec: string;
  subject: (v: any) => string;
  body: (v: any) => EmailBody;
}

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
  category: EmailCategory;
}

export const SENDER = 'Kyriq <notifications@updates.kyriq.com>';
export const REPLY_TO = 'support@kyriq.com';

export function appUrl(path = ''): string {
  const base = (process.env.NEXT_PUBLIC_APP_URL || 'https://kyriq.com').replace(/\/+$/, '');
  return path ? `${base}${path.startsWith('/') ? path : `/${path}`}` : base;
}

/** The link that lands on pages/api/email/unsubscribe.ts. */
export function unsubscribeUrl(token: string): string {
  return appUrl(`/api/email/unsubscribe?token=${encodeURIComponent(token)}`);
}

/* ────────────────────────────── the templates ──────────────────────────── */

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);
const firmOf = (v: any) => v.firmName || 'your firm';

export const TEMPLATES = {
  /* ── 1-6: triggers that already existed (team + processing) ─────────── */

  team_invitation: {
    category: 'transactional',
    spec: 'operational-01 invitation sent',
    subject: (v) => `${v.inviterName || 'An administrator'} invited you to ${firmOf(v)} on Kyriq`,
    body: (v) => ({
      paragraphs: [
        `${v.inviterName || 'An administrator'} has invited you to join ${firmOf(v)} on Kyriq as ${v.roleLabel || 'a team member'}.`,
        'Kyriq extracts data from scanned cheques and reconciles it against QuickBooks Online.',
        'Open the link, set your password and two-step verification, and you go straight into the firm. No separate sign-up needed.',
      ],
      cta: { label: 'Join the firm', url: v.inviteUrl },
      footnote: v.expiresAt
        ? `This link works once and expires on ${formatDate(v.expiresAt)}.`
        : 'This link works once.',
    }),
  },

  team_invitation_accepted: {
    category: 'transactional',
    spec: 'operational-02 invitation accepted',
    subject: (v) => `${v.memberEmail} joined ${firmOf(v)}`,
    body: (v) => ({
      paragraphs: [
        `${v.memberEmail} accepted your invitation and is now ${v.roleLabel || 'a team member'} of ${firmOf(v)}.`,
      ],
      cta: { label: 'Open team settings', url: appUrl('/settings/team') },
    }),
  },

  team_invitation_expired: {
    category: 'transactional',
    spec: 'operational-03 invitation expired',
    subject: (v) => `Your invitation to ${firmOf(v)} has expired`,
    body: (v) => ({
      paragraphs: [
        `The invitation to join ${firmOf(v)} on Kyriq expired on ${formatDate(v.expiresAt)} and the link no longer works.`,
        'Ask an administrator at the firm to send a new invitation.',
      ],
    }),
  },

  team_member_removed: {
    category: 'transactional',
    spec: 'operational-09 member removed',
    subject: (v) => `Your access to ${firmOf(v)} on Kyriq has been removed`,
    body: (v) => ({
      paragraphs: [
        `An administrator has removed your access to ${firmOf(v)} on Kyriq. You can no longer sign in to that firm's account.`,
        'If you believe this is a mistake, contact an administrator at the firm.',
      ],
    }),
  },

  team_role_changed: {
    category: 'transactional',
    spec: 'operational-10 role changed',
    subject: (v) => `Your role in ${firmOf(v)} is now ${v.newRoleLabel}`,
    body: (v) => ({
      paragraphs: [
        `An administrator changed your role in ${firmOf(v)} from ${v.oldRoleLabel || 'your previous role'} to ${v.newRoleLabel}.`,
        v.newRoleLabel === 'Administrator'
          ? 'Administrators can manage the team, billing and QuickBooks connections.'
          : 'Your access to some settings may have changed.',
      ],
      cta: { label: 'Open Kyriq', url: appUrl('/dashboard') },
    }),
  },

  processing_failed: {
    category: 'transactional',
    spec: 'operational-14 processing failed',
    subject: (v) => `We could not process ${v.documentName || 'your document'}`,
    body: (v) => ({
      paragraphs: [
        `Processing failed for ${v.documentName || 'a document'} in ${firmOf(v)}.`,
        v.errorMessage
          ? `The reason recorded was: ${v.errorMessage}`
          : 'No specific reason was recorded.',
        'Nothing was counted against your allowance for this document. Try again, or reply to this email and we will look at it.',
      ],
      cta: { label: 'Open the document', url: appUrl(`/review/${v.jobId || ''}`) },
    }),
  },

  /* ── 7-9: QuickBooks, unblocked by qb_connections.status (034) ──────── */

  qb_connected: {
    category: 'transactional',
    spec: 'operational-11 QuickBooks connected',
    subject: (v) => `QuickBooks Online is connected to ${firmOf(v)}`,
    body: (v) => ({
      paragraphs: [
        `${v.companyName || 'A QuickBooks company'} is now connected to ${firmOf(v)} on Kyriq.`,
        'Kyriq can now pull cheque transactions from that company for reconciliation.',
      ],
      cta: { label: 'Open reconciliation', url: appUrl('/reconcile') },
    }),
  },

  qb_sync_failed: {
    category: 'transactional',
    spec: 'operational-12 QuickBooks sync failed',
    subject: (v) => `A QuickBooks sync did not complete for ${v.companyName || firmOf(v)}`,
    body: (v) => ({
      paragraphs: [
        `Kyriq could not finish pulling transactions from ${v.companyName || 'your QuickBooks company'}.`,
        v.errorMessage ? `The reason recorded was: ${v.errorMessage}` : 'No specific reason was recorded.',
        'Some transactions may be missing from reconciliation until the next successful sync. Matching figures against a partial sync will be wrong.',
      ],
      cta: { label: 'Check the connection', url: appUrl('/settings/integrations') },
    }),
  },

  qb_disconnected: {
    category: 'transactional',
    spec: 'operational-13 QuickBooks needs reconnecting',
    subject: (v) => `Reconnect QuickBooks for ${v.companyName || firmOf(v)}`,
    body: (v) => ({
      paragraphs: [
        `Kyriq has lost its authorisation for ${v.companyName || 'your QuickBooks company'} and can no longer read transactions from it.`,
        v.statusDetail ? `What QuickBooks reported: ${v.statusDetail}` : 'QuickBooks declined the stored authorisation.',
        'Reconnecting takes about a minute and only an administrator can do it. Reconciliation will show stale figures until it is done.',
      ],
      cta: { label: 'Reconnect QuickBooks', url: appUrl('/settings/integrations') },
    }),
  },

  /* ── 10-19: trial and usage, driven off tenant_usage_state() ─────────
   *
   * Every number in these comes from the same resolver the server-side
   * processing gate uses, so the email and the gate cannot disagree about
   * whether a firm is blocked. "Processed", never "uploaded" — see the header.
   */

  trial_started: {
    category: 'transactional',
    spec: 'billing-01 trial started',
    subject: () => 'Your Kyriq trial has started',
    body: (v) => ({
      paragraphs: [
        `${firmOf(v)} is on a Kyriq trial: ${v.trialDays || 14} days or ${v.trialCheckLimit || 250} processed checks, whichever comes first. No card is needed.`,
        'A check counts once it has been processed successfully. Pages we find no check on are not counted, and a document that fails to process is not counted.',
      ],
      cta: { label: 'Add your first document', url: appUrl('/upload') },
    }),
  },

  trial_halfway: {
    category: 'notification',
    spec: 'billing-02 trial halfway',
    subject: (v) => `You have processed ${v.checksUsed} of your ${v.checkLimit} trial checks`,
    body: (v) => ({
      paragraphs: [
        `${firmOf(v)} has processed ${v.checksUsed} ${plural(v.checksUsed, 'check', 'checks')} of the ${v.checkLimit} included in the trial, with ${v.daysRemaining} ${plural(v.daysRemaining, 'day', 'days')} left.`,
        'Nothing changes yet. This is a heads-up so the end of the trial is not a surprise.',
      ],
      cta: { label: 'See plans', url: appUrl('/billing') },
    }),
  },

  trial_checks_warning: {
    category: 'notification',
    spec: 'billing-03 trial allowance nearly used',
    subject: (v) => `${v.checksRemaining} trial checks left`,
    body: (v) => ({
      paragraphs: [
        `${firmOf(v)} has processed ${v.checksUsed} of ${v.checkLimit} trial checks. ${v.checksRemaining} ${plural(v.checksRemaining, 'remains', 'remain')}.`,
        'When the trial allowance is used, processing stops until a plan is chosen. Your existing data and history stay available either way.',
      ],
      cta: { label: 'Choose a plan', url: appUrl('/billing') },
    }),
  },

  trial_ending_soon: {
    category: 'notification',
    spec: 'billing-04 trial ending soon',
    subject: (v) => `Your Kyriq trial ends in ${v.daysRemaining} ${plural(v.daysRemaining, 'day', 'days')}`,
    body: (v) => ({
      paragraphs: [
        `The trial for ${firmOf(v)} ends on ${formatDate(v.trialEndsAt)}. You have processed ${v.checksUsed} of ${v.checkLimit} included checks.`,
        'Choosing a plan before then keeps processing uninterrupted. Your history stays available whether you do or not.',
      ],
      cta: { label: 'Choose a plan', url: appUrl('/billing') },
    }),
  },

  trial_checks_exhausted: {
    category: 'transactional',
    spec: 'billing-05 trial allowance used',
    subject: () => 'Your trial checks are used: choose a plan to continue',
    body: (v) => ({
      paragraphs: [
        `${firmOf(v)} has processed all ${v.checkLimit} checks included in the trial, so processing has stopped.`,
        'Everything already extracted stays available, and reconciliation and exports still work. Choosing a plan restarts processing immediately.',
      ],
      cta: { label: 'Choose a plan', url: appUrl('/billing') },
    }),
  },

  trial_expired: {
    category: 'transactional',
    spec: 'billing-06 trial ended',
    subject: () => 'Your Kyriq trial has ended',
    body: (v) => ({
      paragraphs: [
        `The trial for ${firmOf(v)} ended on ${formatDate(v.trialEndsAt)}, so processing has stopped. You processed ${v.checksUsed} ${plural(v.checksUsed, 'check', 'checks')}.`,
        'Your data, matches and history are untouched and still readable. Choosing a plan restarts processing immediately.',
      ],
      cta: { label: 'Choose a plan', url: appUrl('/billing') },
    }),
  },

  usage_half: {
    category: 'notification',
    spec: 'billing-08 half the monthly allowance used',
    subject: (v) => `${v.checksUsed} of ${v.allowance} checks processed this month`,
    body: (v) => ({
      paragraphs: [
        `${firmOf(v)} has processed ${v.checksUsed} of the ${v.allowance} checks included in the ${v.planLabel || 'current'} plan this billing period, which ends on ${formatDate(v.periodEnd)}.`,
        'Processing never stops on a paid plan. Checks beyond the included allowance are billed as overage.',
      ],
      cta: { label: 'See usage', url: appUrl('/billing') },
    }),
  },

  usage_warning: {
    category: 'notification',
    spec: 'billing-09 monthly allowance nearly used',
    subject: (v) => `${v.checksRemaining} included checks left this month`,
    body: (v) => ({
      paragraphs: [
        `${firmOf(v)} has processed ${v.checksUsed} of ${v.allowance} included checks this billing period, which ends on ${formatDate(v.periodEnd)}.`,
        'Processing will not stop. Each check processed beyond the allowance is billed as overage on your next invoice.',
      ],
      cta: { label: 'See usage', url: appUrl('/billing') },
    }),
  },

  usage_allowance_reached: {
    category: 'transactional',
    spec: 'billing-10 allowance reached, overage begins',
    subject: () => 'Your included checks are used and overage has started',
    body: (v) => ({
      paragraphs: [
        `${firmOf(v)} has processed all ${v.allowance} checks included in the ${v.planLabel || 'current'} plan for the period ending ${formatDate(v.periodEnd)}.`,
        'Processing continues uninterrupted. Every further check processed in this period is billed as overage on your next invoice.',
        'Moving to a larger plan is usually cheaper than sustained overage.',
      ],
      cta: { label: 'Review your plan', url: appUrl('/billing') },
    }),
  },

  overage_summary: {
    category: 'notification',
    spec: 'billing-11 overage accruing this period',
    subject: (v) => `${v.overageChecks} checks over your allowance so far`,
    body: (v) => ({
      paragraphs: [
        `${firmOf(v)} has processed ${v.checksUsed} checks this billing period, ${v.overageChecks} more than the ${v.allowance} included in the ${v.planLabel || 'current'} plan.`,
        `Those ${v.overageChecks} will appear as overage on the invoice for the period ending ${formatDate(v.periodEnd)}.`,
      ],
      cta: { label: 'See usage', url: appUrl('/billing') },
    }),
  },

  /* ── 20: the annual renewal reminder (CHECKLIST section 7) ───────────
   *
   * 'transactional', deliberately. This is the ~30-day notice before a card is
   * charged for another year; a customer who opted out of usage digests must
   * still be told before money moves. Sent at most once per renewal date via
   * sendOnce(), so the category choice cannot turn into repetition either.
   */
  annual_renewal_reminder: {
    category: 'transactional',
    spec: 'billing-07 annual renewal reminder',
    subject: (v) => `Your Kyriq annual plan renews on ${formatDate(v.renewalDate)}`,
    body: (v) => ({
      paragraphs: [
        `The annual ${v.planLabel || 'Kyriq'} plan for ${firmOf(v)} renews on ${formatDate(v.renewalDate)}, in about ${v.daysAhead || 30} ${plural(v.daysAhead || 30, 'day', 'days')}.`,
        v.amountUsd
          ? `Your card on file will be charged $${Number(v.amountUsd).toLocaleString('en-US')} for the next twelve months. Nothing is charged before that date.`
          : 'Your card on file will be charged for the next twelve months. Nothing is charged before that date.',
        'No action is needed if you are staying. If you want to change plans or stop the renewal, do it before that date. Cancelling afterwards does not refund the year.',
      ],
      cta: { label: 'Review your plan', url: appUrl('/billing') },
    }),
  },

  /* ── 21-28: onboarding, reconciliation, reporting, payments, security ── */

  welcome: {
    category: 'transactional',
    spec: 'onboarding-01 welcome',
    subject: () => 'Welcome to Kyriq: your first reconciliation in four steps',
    body: (v) => ({
      paragraphs: [
        `Welcome${v.name ? `, ${v.name}` : ''}. ${firmOf(v)} is set up on Kyriq.`,
        '1. Connect QuickBooks Online. 2. Add the bank statement you already download. 3. Review the matches Kyriq finds. 4. Approve, and approved checks are cleared in QuickBooks.',
        'Your trial covers 14 days or 250 processed checks, whichever comes first, with unlimited companies and users.',
      ],
      cta: { label: 'Start your first reconciliation', url: appUrl('/upload') },
    }),
  },

  extraction_complete: {
    category: 'transactional',
    spec: 'reconciliation-01 extraction finished',
    subject: (v) => `${v.checkCount ?? 0} checks ready to review in ${v.documentName || 'your statement'}`,
    body: (v) => ({
      paragraphs: [
        `Kyriq finished reading ${v.documentName || 'your statement'} for ${firmOf(v)} and compared every check with QuickBooks.`,
        `${v.exactMatches ?? 0} exact ${plural(v.exactMatches ?? 0, 'match is', 'matches are')} ready to approve together. ${v.needsAttention ?? 0} ${plural(v.needsAttention ?? 0, 'check needs', 'checks need')} a closer look (lower confidence, possible duplicates or discrepancies).`,
        'Nothing is cleared until someone on your team approves it.',
      ],
      cta: { label: 'Review the batch', url: appUrl(`/review/${v.jobId || ''}`) },
    }),
  },

  reconciliation_cleared: {
    category: 'transactional',
    spec: 'reconciliation-02 approved and cleared',
    subject: (v) => `${v.clearedCount ?? 0} checks cleared in QuickBooks for ${v.companyName || firmOf(v)}`,
    body: (v) => ({
      paragraphs: [
        `${v.approvedBy || 'A team member'} approved ${v.clearedCount ?? 0} ${plural(v.clearedCount ?? 0, 'check', 'checks')} totalling $${Number(v.clearedTotal ?? 0).toLocaleString('en-US', { minimumFractionDigits: 2 })}, and Kyriq cleared them in the ${v.companyName || 'QuickBooks'} reconciliation.`,
        v.remaining
          ? `${v.remaining} ${plural(v.remaining, 'check is', 'checks are')} still open in this batch.`
          : 'Every check in this batch is resolved.',
        'The full record of who approved what is in the audit trail.',
      ],
      cta: { label: 'Open the reconciliation', url: appUrl(`/review/${v.jobId || ''}`) },
    }),
  },

  weekly_report: {
    category: 'notification',
    spec: 'reporting-01 weekly reconciliation report',
    subject: (v) => `Your Kyriq week: ${v.checksProcessed ?? 0} checks processed, ${v.openItems ?? 0} still open`,
    body: (v) => ({
      paragraphs: [
        `Here is ${firmOf(v)}'s reconciliation week, ${formatDate(v.weekStart)} to ${formatDate(v.weekEnd)}.`,
        `Processed: ${v.checksProcessed ?? 0} checks across ${v.companies ?? 0} ${plural(v.companies ?? 0, 'company', 'companies')}. Matched exactly: ${v.exactMatches ?? 0}. Approved and cleared: ${v.cleared ?? 0}.`,
        `Still open: ${v.openItems ?? 0} (${v.discrepancies ?? 0} ${plural(v.discrepancies ?? 0, 'discrepancy', 'discrepancies')}, ${v.duplicates ?? 0} possible ${plural(v.duplicates ?? 0, 'duplicate', 'duplicates')}).`,
        `Plan usage: ${v.usageUsed ?? 0} of ${v.usageAllowance ?? 0} checks this billing month.`,
      ],
      cta: { label: 'See open items', url: appUrl('/qb-comparisons') },
    }),
  },

  monthly_report: {
    category: 'notification',
    spec: 'reporting-02 monthly reconciliation report',
    subject: (v) => `${v.monthLabel || 'Monthly'} reconciliation report for ${firmOf(v)}`,
    body: (v) => ({
      paragraphs: [
        `${v.monthLabel || 'Last month'} at ${firmOf(v)}: ${v.checksProcessed ?? 0} checks processed, and ${v.cleared ?? 0} approved, totalling $${Number(v.clearedTotal ?? 0).toLocaleString('en-US', { minimumFractionDigits: 2 })}.`,
        ...(v.firstCheckDate
          ? [`The approved checks are dated ${v.firstCheckDate}${v.lastCheckDate && v.lastCheckDate !== v.firstCheckDate ? ` to ${v.lastCheckDate}` : ''}. This report counts the work done in ${v.monthLabel || 'the month'}; Reports can also count by the date on the check.`]
          : []),
        `${v.openItems ?? 0} ${plural(v.openItems ?? 0, 'check is', 'checks are')} still open and ${plural(v.openItems ?? 0, 'carries', 'carry')} into next month.`,
        'Reports shows every check, what is still open, and what to do next. Export it as CSV for the client file.',
      ],
      cta: { label: 'Open the report', url: appUrl('/reports') },
    }),
  },

  payment_receipt: {
    category: 'transactional',
    spec: 'billing-08 payment receipt',
    subject: (v) => `Receipt: $${Number(v.amountUsd ?? 0).toLocaleString('en-US', { minimumFractionDigits: 2 })} paid to Kyriq`,
    body: (v) => ({
      paragraphs: [
        `Thank you. We received $${Number(v.amountUsd ?? 0).toLocaleString('en-US', { minimumFractionDigits: 2 })} for ${firmOf(v)}${v.invoiceNumber ? ` (invoice ${v.invoiceNumber})` : ''}.`,
        `${v.planLabel || 'Your plan'} covers ${v.periodLabel || 'the current billing period'}.`,
      ],
      cta: v.invoiceUrl ? { label: 'View the invoice', url: v.invoiceUrl } : { label: 'Billing', url: appUrl('/billing') },
    }),
  },

  payment_failed: {
    category: 'transactional',
    spec: 'billing-09 payment failed',
    subject: () => 'Action needed: your Kyriq payment did not go through',
    body: (v) => ({
      paragraphs: [
        `We could not charge the card on file for ${firmOf(v)}${v.amountUsd ? ` ($${Number(v.amountUsd).toLocaleString('en-US', { minimumFractionDigits: 2 })})` : ''}.`,
        `Stripe will retry${v.nextAttempt ? ` on ${formatDate(v.nextAttempt)}` : ' automatically'}. Update the card before then to keep reconciling without interruption.`,
      ],
      cta: { label: 'Update payment method', url: appUrl('/billing') },
    }),
  },

  security_new_signin: {
    category: 'transactional',
    spec: 'security-01 new sign-in',
    subject: () => 'New sign-in to your Kyriq account',
    body: (v) => ({
      paragraphs: [
        `Your Kyriq account was signed in to on ${formatDate(v.at)}${v.device ? ` from ${v.device}` : ''}${v.location ? ` near ${v.location}` : ''}.`,
        'If this was you, there is nothing to do. If not, reset your password now and turn on two-factor authentication.',
      ],
      cta: { label: 'Secure your account', url: appUrl('/settings') },
    }),
  },

  /**
   * Sent the moment someone joins the Kyriq IQ waitlist from the landing page.
   *
   * 'marketing' would be wrong: this is the receipt for an action the person
   * just took, it is the only confirmation they get that the form worked, and
   * suppressing it because of an unrelated unsubscribe would leave them staring
   * at a form with no idea whether it submitted.
   */
  waitlist_confirmation: {
    category: 'transactional',
    spec: 'growth-01 waitlist signup confirmed',
    subject: () => "You're on the Kyriq IQ waitlist",
    body: (v) => ({
      paragraphs: [
        `${v.name ? `${v.name}, you` : 'You'}'re on the list. We'll email this address the moment Kyriq IQ opens up.`,
        'Kyriq IQ brings conversational intelligence to reconciliation: ask what happened, review what it found, and act with your approval. Starting with checks. Full-book reconciliation is next.',
        'Nothing else to do for now. If you have a question in the meantime, just reply to this email.',
      ],
      cta: { label: 'See what Kyriq does today', url: appUrl('/') },
      footnote: 'You are receiving this because you asked to be told when Kyriq IQ is ready.',
    }),
  },
} satisfies Record<string, EmailTemplate>;

export type TemplateKey = keyof typeof TEMPLATES;

export const TEMPLATE_KEYS = Object.keys(TEMPLATES) as TemplateKey[];

export function categoryOf(key: TemplateKey): EmailCategory {
  return TEMPLATES[key].category;
}

export function isTransactional(key: TemplateKey): boolean {
  return TEMPLATES[key].category === 'transactional';
}

/* ──────────────────────────────── layout ───────────────────────────────── */

function formatDate(value: unknown): string {
  if (!value) return 'an unrecorded date';
  const d = new Date(String(value));
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
}

const escapeHtml = (s: string) =>
  String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

export class EmailRenderError extends Error {}

/**
 * Render one template.
 *
 * Throws EmailRenderError when a 'notification' template is rendered without
 * an unsubscribe URL. That is the enforcement point for the privacy policy's
 * promise, and it is a throw rather than a warning because a warning in a cron
 * job is a thing nobody reads.
 */
export function renderTemplate(
  key: TemplateKey,
  vars: Record<string, any>,
  opts: { unsubscribeUrl?: string | null; spelling?: Spelling } = {}
): RenderedEmail {
  const template: EmailTemplate = TEMPLATES[key];
  if (!template) throw new EmailRenderError(`Unknown email template: ${key}`);

  const unsub = opts.unsubscribeUrl || null;
  if (template.category === 'notification' && !unsub) {
    throw new EmailRenderError(
      `Template "${key}" is non-transactional and cannot be sent without an unsubscribe link. ` +
        'The published privacy policy promises one.'
    );
  }

  // check/cheque by the firm's QuickBooks country (lib/spelling.ts). URLs are never respelled.
  const sp = (t: string) => spell(t, opts.spelling ?? 'check');
  const subject = sp(template.subject(vars));
  const raw = template.body(vars);
  const body = {
    ...raw,
    footnote: raw.footnote && sp(raw.footnote),
    cta: raw.cta && { ...raw.cta, label: sp(raw.cta.label) },
  };
  const paragraphs = raw.paragraphs.filter(Boolean).map(sp);

  // A missing variable must never reach a customer as the word "undefined".
  // The render error is logged as a failed send by sendEmail(), not mailed.
  const everything = [subject, ...paragraphs, body.cta?.label, body.cta?.url, body.footnote].filter(Boolean).join(' ');
  const leak = everything.match(/\b(undefined|NaN|null|\[object Object\])\b/);
  if (leak) {
    throw new EmailRenderError(`Template "${key}" would print "${leak[0]}": a variable it needs was not supplied.`);
  }

  const textParts = [...paragraphs];
  if (body.cta) textParts.push(`${body.cta.label}: ${body.cta.url}`);
  if (body.footnote) textParts.push(body.footnote);
  textParts.push(`Questions? Reply to this email or write to ${REPLY_TO}.`);
  if (unsub) textParts.push(`Stop receiving these updates: ${unsub}`);

  const html = emailShell({
    heading: subject,
    preheader: paragraphs[0],
    eyebrow: template.category === 'transactional' ? 'Your account' : 'Update',
    paragraphs,
    cta: body.cta,
    footnote: body.footnote,
    unsubscribeUrl: unsub,
  });

  return { subject, html, text: textParts.join('\n\n'), category: template.category };
}
