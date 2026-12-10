// Stand-in for the Chrome extension API so the REAL side panel
// (sidepanel.html/.css/.js) renders with fictional demo data for the store
// screenshots. Loaded before sidepanel.js by harness.html. Not shipped.
(function () {
  const scene = (location.hash || '#match').slice(1);
  const PAYEES = [
    'Greenfield Supply Co', 'Harbor Fuel & Oil', 'Mesa Equipment Rental', 'Blue Ridge Seed',
    'Summit Insurance Group', 'Valley Electric', 'Pioneer Feed & Grain', 'Clearwater Utilities',
    'Redwood Tire Service', 'Cascade Office Supply', 'Northstar Logistics', 'Prairie Hardware',
    'Silverline Plumbing', 'Oakmont Property Mgmt', 'Riverbend Auto Parts', 'Lakeside Printing',
    'Granite Tool Works', 'Bayview Waste Services', 'Highland Fencing', 'Copper Creek Nursery',
    'Westgate Irrigation', 'Maple Leaf Catering',
  ];
  const AMTS = [1842.5, 612.18, 2375, 948.6, 1210, 433.25, 3120.4, 287.9, 1564, 96.45, 2240.75,
    518.3, 760, 4185.2, 129.99, 845, 1990.1, 372.4, 1128.6, 655.55, 2890, 214.7];
  const checks = PAYEES.map((payee, i) => ({
    id: `demo-${i}`, job_id: 'demo-job', check_id: `check_${String(i + 1).padStart(4, '0')}`,
    check_number: String(10480 + i), payee, amount: AMTS[i],
    check_date: `2026-11-${String(3 + i).padStart(2, '0')}`, bank_name: 'First Demo Bank',
    status: i < 3 ? 'approved' : 'pending', confidence_summary: 0.96, memo: null,
  }));
  const qbTxns = checks.map((c, i) => ({
    id: `qb-${i}`, txn_id: `qb-${i}`, intuit_id: String(5000 + i), txn_type: i % 3 ? 'Purchase' : 'BillPayment',
    qb_source: i % 3 ? 'cheque_written' : 'bill_paid_by_cheque', txn_date: c.check_date, payee: c.payee,
    amount: i === 7 ? 278.9 : c.amount, memo: '', doc_number: c.check_number, account: 'Operating Checking',
  }));
  const matches = checks.map((check, i) => {
    if (i === 20) return { check, qbTxn: null, score: 0, reasons: {}, flags: [], status: 'unmatched', amtDiff: 0 };
    const disc = i === 7;
    return {
      check, qbTxn: qbTxns[i], score: disc ? 62 : 100, reasons: {},
      flags: disc ? ['amount'] : [], status: i < 3 ? 'approved' : disc ? 'discrepancy' : 'matched',
      amtDiff: disc ? 9 : 0,
    };
  });
  const docs = [{
    job_id: 'demo-job', id: 'demo-job', file_name: 'November-2026-statement.pdf', status: 'complete',
    total_checks: 22, processed_checks: 22, created_at: '2026-12-01T15:02:00Z', document_kind: 'statement',
  }];
  const session = scene === 'signin' ? null : {
    access_token: 'demo', user: { id: 'demo-user', email: 'alex@northwind-demo.com', user_metadata: { full_name: 'Alex Morgan' } },
  };
  const connections = [{ id: 'c1', realm_id: '9000000000000001', company_name: 'Northwind Landscaping LLC', is_active: true, connected_at: '2026-11-01T00:00:00Z', country: 'US' }];

  const reply = (msg) => {
    switch (msg?.type) {
      case 'GET_SESSION': return { session };
      case 'GET_CONNECTIONS': return { connections };
      case 'GET_CHECKS': return { checks };
      case 'RUN_MATCHING': return { success: true, matches };
      case 'PULL_QB_TXNS': return { success: true, count: qbTxns.length, status: 'ok' };
      case 'GET_QB_TXNS': return { status: 'ok', txns: msg.offset ? [] : qbTxns, transactions: msg.offset ? [] : qbTxns, done: true };
      case 'GET_DOCUMENTS': return { documents: docs, jobs: docs };
      case 'GET_USAGE': return { used: 22, limit: 250, checks_used_this_period: 22, plan_check_allowance: 250, trial_checks_used: 22, trial_check_limit: 250 };
      case 'GET_HISTORY': return { history: [] };
      case 'GET_QB_ACCOUNTS': return { accounts: [{ id: '35', name: 'Operating Checking' }] };
      case 'UNTAGGED_UPLOADS': return { count: 0, qbRows: 0 };
      default: return {};
    }
  };

  const store = {};
  const area = {
    get: (k, cb) => { const out = {}; (Array.isArray(k) ? k : k == null ? Object.keys(store) : typeof k === 'string' ? [k] : Object.keys(k)).forEach(x => { if (x in store) out[x] = store[x]; else if (k && typeof k === 'object' && !Array.isArray(k)) out[x] = k[x]; }); cb && cb(out); return Promise.resolve(out); },
    set: (o, cb) => { Object.assign(store, o); cb && cb(); return Promise.resolve(); },
    remove: (k, cb) => { [].concat(k).forEach(x => delete store[x]); cb && cb(); return Promise.resolve(); },
  };
  const port = { onDisconnect: { addListener() {} }, onMessage: { addListener() {} }, postMessage() {}, disconnect() {} };
  window.chrome = {
    runtime: {
      lastError: null,
      sendMessage(msg, cb) { const r = reply(msg); setTimeout(() => cb && cb(r), 20); return Promise.resolve(r); },
      onMessage: { addListener() {} },
      connect: () => port,
      openOptionsPage() {},
      getURL: (p) => p,
      getManifest: () => ({ version: '1.2.32' }),
    },
    storage: { local: area, sync: area, onChanged: { addListener() {} } },
    tabs: { create() {}, query: () => Promise.resolve([]) },
  };
  window.__KYRIQ_SCENE__ = scene;
})();
