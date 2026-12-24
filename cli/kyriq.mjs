#!/usr/bin/env node
/**
 * kyriq: the whole Kyriq workflow from a terminal, over the same API the web
 * app and the extension use. Node 18+, no dependencies.
 *
 *   node cli/kyriq.mjs help
 *
 * Session lives in ~/.kyriq/session.json (access + refresh token, never the
 * password). Every call sends `Authorization: Bearer <token>`; the tenant comes
 * from the signed-in user and the QuickBooks company from the active connection,
 * exactly as in the app.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SESSION_FILE = path.join(os.homedir(), '.kyriq', 'session.json');

// Public Supabase URL + anon key: the same values the extension ships with.
function bootstrap() {
  const sw = path.join(HERE, '..', 'chrome-extension', 'background', 'service-worker.js');
  const src = fs.existsSync(sw) ? fs.readFileSync(sw, 'utf8') : '';
  const pick = (k) => process.env[`KYRIQ_${k.toUpperCase()}`] || src.match(new RegExp(`${k}:\\s*'([^']+)'`))?.[1];
  return {
    supabaseUrl: pick('supabaseUrl'),
    anonKey: process.env.KYRIQ_ANON_KEY || pick('supabaseAnonKey'),
    app: (process.env.KYRIQ_APP_URL || 'https://kyriq.com').replace(/\/$/, ''),
  };
}
const CFG = bootstrap();

// ── output ────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const flags = {};
const pos = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith('--')) {
    const [k, v] = a.slice(2).split('=');
    flags[k] = v ?? (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true);
  } else pos.push(a);
}
const JSON_OUT = !!flags.json;
const out = (data, table) => {
  if (JSON_OUT || !table) return console.log(JSON.stringify(data, null, 2));
  table(data);
};
const die = (msg, code = 1) => { console.error(`kyriq: ${msg}`); process.exit(code); };
const money = (n) => (n == null || n === '' ? '-' : `$${Number(n).toFixed(2)}`);
const pad = (s, n) => String(s ?? '').slice(0, n).padEnd(n);

// ── session ───────────────────────────────────────────────────
const readSession = () => { try { return JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8')); } catch { return null; } };
const writeSession = (s) => {
  fs.mkdirSync(path.dirname(SESSION_FILE), { recursive: true });
  fs.writeFileSync(SESSION_FILE, JSON.stringify(s), { mode: 0o600 });
};

async function supabaseToken(grant, body) {
  const res = await fetch(`${CFG.supabaseUrl}/auth/v1/token?grant_type=${grant}`, {
    method: 'POST',
    headers: { apikey: CFG.anonKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) die(data.error_description || data.msg || `sign-in failed (${res.status})`);
  return { access_token: data.access_token, refresh_token: data.refresh_token, expires_at: data.expires_at, email: data.user?.email };
}

async function token() {
  if (process.env.KYRIQ_TOKEN) return process.env.KYRIQ_TOKEN;
  let s = readSession();
  if (!s) die('not signed in. Run: kyriq login');
  if (s.expires_at && s.expires_at * 1000 - Date.now() < 5 * 60_000) {
    s = { ...s, ...(await supabaseToken('refresh_token', { refresh_token: s.refresh_token })) };
    writeSession(s);
  }
  return s.access_token;
}

function ask(q, hidden = false) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  if (hidden) rl._writeToOutput = (str) => { if (str.includes(q)) process.stdout.write(str); };
  return new Promise((r) => rl.question(q, (a) => { rl.close(); if (hidden) process.stdout.write('\n'); r(a.trim()); }));
}

// ── http ──────────────────────────────────────────────────────
async function api(method, p, body, { raw = false, ok = [] } = {}) {
  const headers = { Authorization: `Bearer ${await token()}` };
  let payload;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(`${CFG.app}${p}`, { method, headers, body: payload });
  if (raw) return res;
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 500) }; }
  if (!res.ok && !ok.includes(res.status)) {
    die(`${method} ${p} -> ${res.status}: ${data.error || data.detail || data.message || data.raw || ''}`);
  }
  return Object.assign(data ?? {}, { _status: res.status });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── commands ──────────────────────────────────────────────────
const C = {};

C.login = async () => {
  const email = flags.email || (await ask('Email: '));
  const password = process.env.KYRIQ_PASSWORD || (await ask('Password: ', true));
  const s = await supabaseToken('password', { email, password });
  writeSession(s);
  console.log(`Signed in as ${s.email}`);
};
C.logout = async () => { fs.rmSync(SESSION_FILE, { force: true }); console.log('Signed out'); };
C.whoami = async () => {
  const s = readSession();
  const conn = await api('GET', '/api/qb/connections');
  out({ email: s?.email, activeCompany: conn.activeConnection?.companyName ?? null }, (d) =>
    console.log(`${d.email}\nQuickBooks company: ${d.activeCompany ?? 'none connected'}`));
};

C.companies = async () => {
  const d = await api('GET', '/api/qb/connections');
  out(d.connections, (rows) => rows.forEach((c) =>
    console.log(`${c.isActive ? '*' : ' '} ${pad(c.realmId, 20)} ${pad(c.companyName, 40)} ${c.status ?? ''}`)));
};
C.switch = async () => {
  const want = pos[1] || die('usage: kyriq switch <realmId|company name>');
  const { connections } = await api('GET', '/api/qb/connections');
  const hit = connections.find((c) => c.realmId === want || c.companyName?.toLowerCase().includes(want.toLowerCase()));
  if (!hit) die(`no connected company matches "${want}"`);
  const d = await api('POST', '/api/qb/switch', { realmId: hit.realmId });
  console.log(`Active company: ${d.activeConnection?.companyName}`);
};
C.accounts = async () => {
  const d = await api(flags.refresh ? 'POST' : 'GET', '/api/qbo/accounts');
  if (d.connection) die(`QuickBooks ${d.connection}: ${d.detail ?? ''}`);
  out(d.accounts, (rows) => rows.forEach((a) =>
    console.log(`${pad(a.id ?? a.Id, 8)} ${pad(a.name ?? a.Name, 44)} ${money(a.balance ?? a.CurrentBalance)}`)));
};

// Pull QuickBooks transactions into Kyriq, then run the matcher.
C.sync = async () => {
  const pull = await api('POST', '/api/qbo/pull-checks', { store: true, ...(flags.from && { startDate: flags.from }), ...(flags.to && { endDate: flags.to }), ...(flags.account && { account: flags.account }) });
  const match = await api('POST', '/api/matches/sync-qb');
  out({ pulled: pull.count, synced: match.txnsSynced, ...match }, (d) =>
    console.log(`Pulled ${d.pulled ?? 0} QuickBooks entries, synced ${d.synced ?? 0}, matched ${d.matched ?? d.matchesCreated ?? '?'}`));
};

async function waitJob(jobId, { quiet = false } = {}) {
  const done = new Set(['complete', 'completed', 'error', 'failed']);
  for (let i = 0; ; i++) {
    const j = await api('GET', `/api/jobs/${jobId}?source=auto`);
    if (!quiet) process.stderr.write(`\r${jobId} ${pad(j.status, 12)} ${(j.checks || []).filter((c) => c.extraction).length}/${j.total_checks ?? '?'} `);
    if (done.has(j.status) || (flags['no-extract'] && j.status === 'analyzed')) { if (!quiet) process.stderr.write('\n'); return j; }
    await sleep(Math.min(2000 + i * 250, 5000));
  }
}

async function upload(file) {
  if (!fs.existsSync(file)) die(`no such file: ${file}`);
  const form = new FormData();
  form.append('file', new Blob([fs.readFileSync(file)], { type: 'application/pdf' }), path.basename(file));
  const qs = new URLSearchParams({ ...(flags.force && { confirm_reupload: 'true' }), ...(flags.batch && { batch_id: flags.batch }) });
  let d = await api('POST', `/api/upload-analyze?${qs}`, form, { ok: [409] });
  if (d._status === 409) {
    if (!flags.force) die(`${path.basename(file)} was uploaded before (job ${d.previous_job_id}); add --force to upload again`);
  }
  return d;
}

C.upload = async () => {
  const files = pos.slice(1);
  if (!files.length) die('usage: kyriq upload <file.pdf>... [--extract] [--force]');
  const results = [];
  for (const f of files) {
    const d = await upload(f);
    let job = d;
    if (flags.extract) {
      await api('POST', '/api/start-extraction', { job_id: d.job_id, methods: ['gemini'] });
      job = await waitJob(d.job_id);
    }
    results.push({ file: path.basename(f), job_id: d.job_id, pages: d.total_pages, cheques: d.total_checks, doc_kind: d.doc_kind, status: job.status });
  }
  out(results, (rows) => rows.forEach((r) =>
    console.log(`${pad(r.job_id, 10)} ${pad(r.file, 40)} pages=${r.pages} cheques=${r.cheques} ${r.doc_kind ?? ''} ${r.status ?? ''}`)));
};
C.extract = async () => {
  const id = pos[1] || die('usage: kyriq extract <jobId>');
  await api('POST', '/api/start-extraction', { job_id: id, methods: ['gemini'], ...(flags.force && { force: true }) });
  const j = await waitJob(id);
  console.log(`${id}: ${j.status}`);
};
C.retry = async () => {
  const id = pos[1] || die('usage: kyriq retry <jobId>');
  await api('POST', `/api/jobs/${id}/retry-failed`);
  console.log(`${id}: ${(await waitJob(id)).status}`);
};
C.jobs = async () => {
  const d = await api('GET', `/api/jobs?source=db&limit=${flags.limit || 50}`);
  out(d.jobs, (rows) => rows.forEach((j) =>
    console.log(`${pad(j.job_id, 10)} ${pad(j.status, 10)} ${pad(j.total_checks, 4)} ${pad(j.pdf_name, 48)} ${j.created_at?.slice(0, 16) ?? ''}`)));
};
C.job = async () => {
  const id = pos[1] || die('usage: kyriq job <jobId>');
  const j = await api('GET', `/api/jobs/${id}?source=auto`);
  out(j, (d) => {
    console.log(`${d.job_id} ${d.status} ${d.pdf_name} (${d.total_checks} cheques, ${d.total_pages} pages)`);
    for (const c of d.checks || []) {
      const e = c.extraction || {};
      const f = (k) => e[k]?.value ?? e[k] ?? '';
      console.log(`  ${pad(c.check_id, 12)} ${pad(c.status ?? '', 10)} #${pad(f('check_number'), 9)} ${pad(f('date') || f('check_date'), 11)} ${pad(money(f('amount')), 12)} ${f('payee')}`);
    }
  });
};
C.delete = async () => {
  const id = pos[1] || die('usage: kyriq delete <jobId>');
  if (!flags.yes) die('deleting a job removes its cheques and matches; add --yes');
  await api('DELETE', `/api/jobs/${id}`);
  console.log(`Deleted ${id}`);
};
C.statement = async () => {
  const id = pos[1] || die('usage: kyriq statement <jobId>');
  out(await api('GET', `/api/jobs/${id}/statement-rows`), (d) => {
    console.log(JSON.stringify(d.summary));
    for (const r of d.rows || []) console.log(`  p${r.page} #${pad(r.check_number, 9)} ${pad(r.date, 11)} ${pad(money(r.amount), 12)} ${r.matched_check_id ?? 'unmatched'}`);
  });
};

C.matches = async () => {
  const qs = new URLSearchParams({ limit: flags.limit || '200', ...(flags.status && { status: flags.status }), ...(flags.search && { search: flags.search }) });
  const d = await api('GET', `/api/matches?${qs}`);
  out(d, (m) => {
    console.log(`total ${m.total} ${JSON.stringify(m.statusCounts ?? {})}`);
    for (const x of m.matches || []) {
      console.log(`${pad(x.id, 36)} ${pad(x.status, 10)} ${pad(x.confidence_score, 4)} #${pad(x.check?.check_number, 9)} ${pad(money(x.check?.amount), 12)} -> #${pad(x.qb_txn?.doc_number ?? x.qb_txn?.check_number, 9)} ${pad(money(x.qb_txn?.amount), 12)} ${x.check?.payee ?? ''}`);
    }
  });
};
C.approve = async () => {
  if (flags.all) {
    const min = Number(flags.min || 95);
    const preview = await api('GET', `/api/matches?status=pending,matched,auto_matched&limit=2000`);
    const pick = (preview.matches || []).filter((m) => Number(m.confidence_score) >= min);
    if (!flags.yes) {
      pick.forEach((m) => console.log(`  #${m.check?.check_number} ${money(m.check?.amount)} ${m.check?.payee ?? ''}`));
      die(`${pick.length} matches at >= ${min}% would be approved; add --yes to approve them`);
    }
    const d = await api('POST', '/api/matches/bulk-approve', { matchIds: pick.map((m) => m.id), minConfidence: min });
    return out(d, () => console.log(`Approved ${d.approved ?? d.count ?? pick.length}`));
  }
  const id = pos[1] || die('usage: kyriq approve <matchId> | --all [--min 95] --yes');
  out(await api('POST', `/api/matches/${id}/approve`, { notes: flags.note }), () => console.log(`Approved ${id}`));
};
C.undo = async () => { const id = pos[1] || die('usage: kyriq undo <matchId>'); await api('POST', `/api/matches/${id}/undo-approval`); console.log(`Undid ${id}`); };
C.flag = async () => { const id = pos[1] || die('usage: kyriq flag <matchId> --reason "..."'); await api('POST', `/api/matches/${id}/flag`, { reason: flags.reason || 'flagged from CLI' }); console.log(`Flagged ${id}`); };

// Cheque-level actions (the QB Comparisons page and the extension use these).
C.status = async () => {
  const [, jobId, checkId, status] = pos;
  if (!jobId || !checkId || !status) die('usage: kyriq status <jobId> <checkId> approved|rejected|pending [--qb-entry <id>]');
  const d = await api('PATCH', `/api/jobs/${jobId}/checks/${checkId}/status`, { status, ...(flags['qb-entry'] && { qbEntryId: flags['qb-entry'] }) });
  out(d, () => console.log(`${checkId}: ${d.status}${d.qbSync ? ` (QuickBooks: ${d.qbSync.status})` : ''}`));
};
C.edit = async () => {
  const [, jobId, checkId] = pos;
  if (!jobId || !checkId) die('usage: kyriq edit <jobId> <checkId> [--amount] [--payee] [--date] [--number] [--memo]');
  const body = Object.fromEntries(Object.entries({ amount: flags.amount && Number(flags.amount), payee: flags.payee, check_date: flags.date, check_number: flags.number, memo: flags.memo }).filter(([, v]) => v != null));
  if (!Object.keys(body).length) die('nothing to change');
  out(await api('PATCH', `/api/jobs/${jobId}/checks/${checkId}/fields`, body), () => console.log(`Updated ${checkId}`));
};
C.fix = async () => {
  const id = pos[1] || die('usage: kyriq fix <qbEntryId> [--amount] [--date] [--number] [--memo]');
  const fields = Object.fromEntries(Object.entries({ amount: flags.amount && Number(flags.amount), txnDate: flags.date, docNumber: flags.number, memo: flags.memo }).filter(([, v]) => v != null));
  if (!Object.keys(fields).length) die('nothing to change');
  out(await api('PATCH', '/api/qbo/update-transaction', { qbEntryId: id, fields }), (d) => console.log(`QuickBooks updated: ${JSON.stringify(d.fields ?? fields)}`));
};
C['add-to-qb'] = async () => {
  const need = ['number', 'amount', 'date', 'payee'];
  for (const k of need) if (!flags[k]) die(`usage: kyriq add-to-qb --number --amount --date YYYY-MM-DD --payee "..." [--type Purchase|Deposit] [--memo] --yes`);
  if (!flags.yes) die('this creates a transaction in QuickBooks; add --yes');
  const d = await api('POST', '/api/qbo/create-check', { txnType: flags.type || 'Purchase', checkNumber: flags.number, amount: Number(flags.amount), date: flags.date, payee: flags.payee, memo: flags.memo });
  out(d, () => console.log(`Created ${d.txnType} ${d.qbId} #${d.docNumber} ${money(d.totalAmt)}`));
};
C.clear = async () => {
  const id = pos[1] || die('usage: kyriq clear <qbEntryId>');
  const d = await api('POST', '/api/qbo/clear-transaction', { qbEntryId: id });
  out(d, () => console.log(`${d.status}${d.status === 'queued_for_reconcile' ? ': open QB Reconcile with the Kyriq extension to tick the C' : ''}`));
};
C.entries = async () => {
  const d = await api('GET', '/api/quickbooks/entries');
  out(d.entries, (rows) => rows.forEach((e) =>
    console.log(`${pad(e.id, 36)} #${pad(e.check_number, 9)} ${pad(e.date, 11)} ${pad(money(e.amount), 12)} ${pad(e.qb_type, 12)} ${pad(e.account, 24)} ${e.payee ?? ''}`)));
};

C.export = async () => {
  const id = pos[1] || die('usage: kyriq export <jobId> [--format csv|iif|qbo|xero|zoho|sage] [--out file]');
  const format = flags.format || 'csv';
  const res = await api('GET', `/api/jobs/${id}/export?format=${format}`, undefined, { raw: true });
  if (!res.ok) die(`export failed (${res.status})`);
  const file = flags.out || res.headers.get('content-disposition')?.match(/filename="?([^";]+)/)?.[1] || `${id}.${format}`;
  fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  console.log(`Wrote ${file}`);
};
C.usage = async () => out(await api('GET', '/api/usage/trial-status'));

// Upload every PDF of a test pack, extract it, and score the result against the
// pack's Expected_Results.json (file + page + slot -> check_number/date/payee/amount).
C['test-pack'] = async () => {
  const dir = pos[1] || die('usage: kyriq test-pack <packDir> [--only 01_Baseline] [--no-extract] [--force]');
  const expected = JSON.parse(fs.readFileSync(path.join(dir, 'Expected_Results.json'), 'utf8'));
  const byFile = {};
  for (const e of expected) if (e.file) (byFile[e.file] ||= []).push(e);
  const files = Object.keys(byFile).filter((f) => !flags.only || f.includes(flags.only)).sort();
  const norm = {
    check_number: (v) => String(v ?? '').replace(/\D/g, '').replace(/^0+/, ''),
    amount: (v) => (v == null || v === '' ? '' : Math.abs(Number(String(v).replace(/[^0-9.-]/g, ''))).toFixed(2)),
    date: (v) => { const d = new Date(v); return isNaN(d) ? String(v ?? '') : d.toISOString().slice(0, 10); },
    payee: (v) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]/g, ''),
  };
  const report = [];
  for (const f of files) {
    const want = byFile[f];
    const up = await upload(path.join(dir, f));
    let job = up;
    if (!flags['no-extract']) {
      await api('POST', '/api/start-extraction', { job_id: up.job_id, methods: ['gemini'] });
      job = await waitJob(up.job_id);
    }
    const got = (job.checks || []).map((c) => {
      const e = c.extraction || {};
      const v = (k) => e[k]?.value ?? e[k];
      return { check_number: v('check_number'), amount: v('amount'), date: v('date') ?? v('check_date'), payee: v('payee') };
    });
    const fieldHits = { check_number: 0, amount: 0, date: 0, payee: 0 };
    const misses = [];
    for (const w of want) {
      const g = got.find((x) => norm.check_number(x.check_number) === norm.check_number(w.check_number)) ?? null;
      if (!g) { misses.push(`${w.case_id} #${w.check_number}: not extracted`); continue; }
      for (const k of Object.keys(fieldHits)) {
        if (norm[k](g[k]) === norm[k](w[k])) fieldHits[k]++;
        else misses.push(`${w.case_id} #${w.check_number} ${k}: got "${g[k] ?? ''}" want "${w[k]}"`);
      }
    }
    const row = { file: f, job_id: up.job_id, expected: want.length, detected: up.total_checks, ...fieldHits, misses };
    report.push(row);
    if (!JSON_OUT) {
      console.log(`${pad(f, 52)} detected ${up.total_checks}/${want.length}  #:${fieldHits.check_number} $:${fieldHits.amount} date:${fieldHits.date} payee:${fieldHits.payee}`);
      misses.slice(0, Number(flags.show || 5)).forEach((m) => console.log(`    ${m}`));
    }
  }
  if (flags.report) fs.writeFileSync(flags.report, JSON.stringify(report, null, 2));
  if (JSON_OUT) out(report);
};

C.help = async () => console.log(`kyriq: Kyriq from the command line (${CFG.app})

  login [--email you@firm.com]        sign in (password prompted, or KYRIQ_PASSWORD)
  logout | whoami | usage

QuickBooks
  companies                           connected companies (* = active)
  switch <realmId|name>               make a company active
  accounts [--refresh]                bank accounts in the active company
  sync [--from YYYY-MM-DD] [--to]     pull QuickBooks transactions and run matching
  entries                             QuickBooks transactions Kyriq holds

Documents
  upload <pdf>... [--extract] [--force]
  extract <jobId> [--force] | retry <jobId>
  jobs [--limit 50] | job <jobId> | statement <jobId>
  delete <jobId> --yes
  export <jobId> [--format csv|iif|qbo|xero|zoho|sage] [--out file]

Review
  matches [--status pending,approved] [--search text]
  approve <matchId> | approve --all [--min 95] --yes
  undo <matchId> | flag <matchId> --reason "..."
  status <jobId> <checkId> approved|rejected|pending [--qb-entry <id>]
  edit <jobId> <checkId> [--amount] [--payee] [--date] [--number] [--memo]
  fix <qbEntryId> [--amount] [--date] [--number] [--memo]     write to QuickBooks
  add-to-qb --number --amount --date --payee [--type Purchase|Deposit] --yes
  clear <qbEntryId>

Testing
  test-pack <dir> [--only 01_Baseline] [--report out.json]   score against Expected_Results.json

  --json on any command prints raw JSON.`);

const cmd = pos[0] || 'help';
if (!C[cmd]) die(`unknown command "${cmd}". Run: kyriq help`);
if (!CFG.supabaseUrl || !CFG.anonKey) die('missing Supabase config (KYRIQ_SUPABASEURL / KYRIQ_ANON_KEY)');
C[cmd]().catch((e) => die(e.message));
