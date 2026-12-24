/**
 * Kyriq — Background Service Worker
 * Handles: Supabase auth, QB API calls, token refresh, matching, clearing transactions
 */

const CONFIG_CACHE_TTL = 3600000; // 1 hour in ms

// In-memory checks cache — avoids round-tripping 1000+ check objects through sendMessage
let _swChecksCache = null;
// When GET_CHECKS last hit /api/jobs (~3MB). Within 30s the cache is served;
// realtime changes and explicit refreshes (msg.force) reset it.
let _swChecksAt = 0;
const CHECKS_TTL = 30000;
// check_id restarts at check_0001 in every job, so match on the job too when we know it.
function findCachedCheck(checkId, jobId) {
  return (_swChecksCache || []).find(c => (c.id === checkId || c.check_id === checkId) && (!jobId || c.job_id === jobId));
}
// Writes to the kyriqApproved map, one at a time (see storeKyriqApproved).
let _kyriqApprovedWrites = Promise.resolve();
chrome.storage.local.get('kyriqChecksCache')
  .then(({ kyriqChecksCache }) => { if (kyriqChecksCache) _swChecksCache = kyriqChecksCache; })
  .catch(() => {});

let _tenantIdCache = null; // { userId, tenantId, cachedAt }

/**
 * Safely extract a string from an OCR extraction field.
 * Fields can be a plain string, a number, or an object like { value: "...", confidence: 0.9 }.
 * Falls back to null — never returns [object Object].
 */
// Our APIs and FastAPI return errors in several shapes, and `detail` may be an
// object or a list. Always hand the panel a sentence, never [object Object].
function apiErrorText(body, fallback) {
  const d = body?.detail;
  if (typeof d === 'string') return d;
  return d?.message || body?.message || (typeof body?.error === 'string' && body.error) || fallback;
}

// Each upload belongs to the QuickBooks company that was active when it was
// made (check_jobs.realm_id). Matching and the lists only use the active
// company's checks.
// (Michael, 19 Nov: the Kyriq demo checks showed up as Vazquez duplicates.)
async function scopeChecksToActiveRealm(checks) {
  if (!checks?.length) return checks || [];
  let realm = null;
  // Fail closed: an unknown company must not expose every company's checks.
  try { realm = (await getActiveConnection()).realm_id; } catch (_) { return []; }
  if (!realm) return [];
  const jobIds = [...new Set(checks.map(c => c.job_id).filter(Boolean))];
  let rows;
  try {
    rows = await supabaseRequest(`check_jobs?job_id=in.(${jobIds.join(',')})&select=job_id,realm_id`);
  } catch (e) {
    // Only a missing column (migration 057 not applied) falls back; any other
    // error surfaces instead of quietly showing every company's checks.
    if (/realm_id/.test(e?.message || '')) return checks;
    throw e;
  }
  const jobRealm = Object.fromEntries(rows.map(r => [r.job_id, r.realm_id]));
  // Untagged uploads (from before 1.2.27, or a failed tag at upload) are held
  // back until assigned: showing them under every company made cross-company
  // matches. The side panel offers "Assign to this company" (ASSIGN_UNTAGGED_UPLOADS).
  return checks.filter(c => jobRealm[c.job_id] === realm);
}

// Only the active company's rows. No company known -> a filter that matches
// nothing: fail closed instead of returning every company's rows.
async function activeRealmFilter(tenantId) {
  const conns = await supabaseRequest(`qb_connections?tenant_id=eq.${tenantId}&is_active=eq.true&select=realm_id&limit=1`).catch(() => []);
  const realm = conns?.[0]?.realm_id;
  return realm ? `&realm_id=eq.${encodeURIComponent(realm)}` : '&realm_id=eq.__no_active_company__';
}

// Every row for one PostgREST query (qb_entries, checks…), 1,000 per request (the server caps a
// response there). Throws on failure: a failed read must never look like
// "no QB rows", which matching reports as "Missing in QB".
async function fetchAllQbEntries(query, onPage) {
  const rows = [];
  for (let offset = 0; ; offset += 1000) {
    const page = await supabaseRequest(`${query}&limit=1000&offset=${offset}`) || [];
    rows.push(...page);
    onPage?.(rows.length, page.length < 1000);
    if (page.length < 1000) return rows;
  }
}

function safeStr(f) {
  if (f == null) return null;
  if (typeof f === 'string') return f.trim() || null;
  if (typeof f === 'number') return String(f);
  if (typeof f === 'object') {
    const v = f.value;
    return (v != null && String(v).trim()) ? String(v).trim() : null;
  }
  return null;
}

// ── Structured logging ───────────────────────────────────────
function log(msg, data) {
  const ts = new Date().toISOString().slice(11, 23);
  if (data !== undefined) {
    console.log(`[Kyriq SW ${ts}] ${msg}`, data);
  } else {
    console.log(`[Kyriq SW ${ts}] ${msg}`);
  }
}
function logErr(msg, err) {
  const ts = new Date().toISOString().slice(11, 23);
  console.error(`[Kyriq SW ${ts}] ❌ ${msg}`, err?.message || err);
}


// ── Hardcoded Bootstrap Config (Update these for your deployment) ─
const BOOTSTRAP_CONFIG = {
  supabaseUrl: 'https://yqbmzerdagqevjdwhlwh.supabase.co',
  supabaseAnonKey: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InlxYm16ZXJkYWdxZXZqZHdobHdoIiwicm9sZSI6ImFub24iLCJpYXQiOjE3Njk2MjA2NjEsImV4cCI6MjA4NTE5NjY2MX0.0m_AeHUTQX1s-h5wbZfcdmS-uePpgd-9cI1m3CIeXi4',
  backendUrl: 'https://check-extractor-production-2026.up.railway.app/',
  frontendUrl: 'https://kyriq.com',
};

/**
 * Optional local-development override, read once from chrome.storage.local.
 *
 * BOOTSTRAP_CONFIG points at production. Testing the panel against a local
 * frontend used to mean editing the constant above and remembering to put it
 * back — which is how a localhost URL ends up committed. Set it from the
 * service-worker console instead:
 *
 *   chrome.storage.local.set({ kyriqDevConfig: { frontendUrl: 'http://localhost:3080' } })
 *
 * and clear it with:
 *
 *   chrome.storage.local.remove('kyriqDevConfig')
 *
 * Only the three URLs may be overridden — never the Supabase anon key, so a
 * stray override cannot silently point the panel at someone else's project.
 * localhost:3080 is already in host_permissions.
 */
const DEV_OVERRIDABLE = ['frontendUrl', 'backendUrl', 'supabaseUrl'];

async function applyDevConfigOverride() {
  try {
    const { kyriqDevConfig } = await chrome.storage.local.get('kyriqDevConfig');
    if (!kyriqDevConfig || typeof kyriqDevConfig !== 'object') return;
    const applied = {};
    for (const key of DEV_OVERRIDABLE) {
      const value = kyriqDevConfig[key];
      if (typeof value === 'string' && value.trim()) {
        BOOTSTRAP_CONFIG[key] = value.trim().replace(/\/$/, '');
        applied[key] = BOOTSTRAP_CONFIG[key];
      }
    }
    if (Object.keys(applied).length) log('DEV CONFIG OVERRIDE ACTIVE', applied);
  } catch (e) {
    logErr('dev config override failed, using production config', e);
  }
}

function getBootstrapConfig() {
  log('getBootstrapConfig', { url: BOOTSTRAP_CONFIG.supabaseUrl, hasKey: !!BOOTSTRAP_CONFIG.supabaseAnonKey, hasBackend: !!BOOTSTRAP_CONFIG.backendUrl, hasFrontend: !!BOOTSTRAP_CONFIG.frontendUrl });
  return BOOTSTRAP_CONFIG;
}

// ── App config (fetched from backend post-login, cached 1 hr) ─
// Contains: qbClientId (and mirrors supabase creds)
// NOTE: /api/extension/* routes live in Next.js (frontendUrl), NOT in the Python backend.
async function getConfig() {
  await applyDevConfigOverride();
  const bootstrap = getBootstrapConfig();

  const { configCache } = await chrome.storage.local.get('configCache');
  if (configCache && Date.now() < configCache.expiresAt) {
    return { ...configCache.data, ...bootstrap };
  }

  // Use frontendUrl (kyriq.com) — that's where Next.js API routes live
  const apiHost = (bootstrap.frontendUrl || bootstrap.backendUrl || '').replace(/\/$/, '');
  if (!apiHost) {
    return { ...bootstrap, qbClientId: '' };
  }

  const session = await getSession();
  const headers = { 'Content-Type': 'application/json' };
  if (session?.access_token) {
    headers['Authorization'] = `Bearer ${session.access_token}`;
  }

  try {
    log(`Fetching app config from ${apiHost}/api/extension/config`);
    const res = await fetch(`${apiHost}/api/extension/config`, { headers });
    if (!res.ok) throw new Error(`Config fetch failed: ${res.status}`);
    const remote = await res.json();
    const merged = { ...remote, ...bootstrap };
    await chrome.storage.local.set({
      configCache: { data: remote, expiresAt: Date.now() + CONFIG_CACHE_TTL },
    });
    log('App config fetched and cached', { hasQbClientId: !!remote.qbClientId });
    return merged;
  } catch (e) {
    logErr('Config fetch failed, using fallback', e);
    if (configCache?.data) return { ...configCache.data, ...bootstrap };
    return { ...bootstrap, qbClientId: '' };
  }
}

// Single-flight lock for token refreshes — 31 concurrent callers share one POST.
let _refreshInFlight = null;

function isTerminalAuthError(e) {
  if (e?.status === 400 || e?.status === 401) return true;
  const msg = String(e?.message || '').toLowerCase();
  return msg.includes('invalid refresh token')
      || msg.includes('refresh token not found')
      || msg.includes('refresh_token_not_found');
}

async function getSession() {
  const { session } = await chrome.storage.local.get('session');
  if (!session) return null;

  const expiresAt = session.expires_at ? session.expires_at * 1000 : 0;
  const expiringSoon = expiresAt && Date.now() > expiresAt - 5 * 60 * 1000;
  if (!expiringSoon || !session.refresh_token) return session;

  // Coalesce concurrent refresh attempts — one POST regardless of how many callers.
  if (!_refreshInFlight) {
    _refreshInFlight = (async () => {
      try {
        log('getSession: access_token expiring, refreshing…');
        const refreshed = await supabaseAuth('token?grant_type=refresh_token', {
          refresh_token: session.refresh_token,
        });
        await saveSession(refreshed);
        log('getSession: token refreshed OK');
        return refreshed;
      } catch (e) {
        logErr('getSession: token refresh failed', e);
        if (isTerminalAuthError(e)) {
          // Supabase has no record of this refresh token (revoked / rotated).
          // Clear the dead session so subsequent getSession() calls return null
          // immediately instead of hammering the auth endpoint, and broadcast
          // SESSION_CHANGED so the sidepanel returns to its login screen.
          await clearSessionAndNotify();
          return null;
        }
        // Transient error (network outage, 5xx) — keep stale session; caller handles it.
        return session;
      } finally {
        _refreshInFlight = null;
      }
    })();
  }
  return _refreshInFlight;
}

// Track the last broadcast signed-in state so token-refresh writes don't
// re-broadcast SESSION_CHANGED (which previously caused the sidepanel to
// re-run loaders on every silent refresh — double-load bug root cause #2).
let _lastBroadcastSignedIn = null;

// ═════════════════════════════════════════════════════════════
//  Overlay visibility — sidepanel-open liveness signal
//
//  The sidepanel opens a long-lived port 'kyriq-sidepanel' on load. While
//  that port is connected, we treat Kyriq as "open" and broadcast
//  KYRIQ_UI_STATE to every Intuit tab so the content script can decide
//  whether to render the footer bar + floating buttons.
//
//  Visibility modes (persisted in chrome.storage.local.kyriqOverlayMode):
//    - 'whenOpen' (default): show overlay only when the sidepanel is open
//    - 'always':             always show, regardless of sidepanel state
//    - 'never':              never show
// ═════════════════════════════════════════════════════════════
let _sidepanelOpen = false;
const _sidepanelPorts = new Set();

function getOverlayModeSync() {
  return _cachedOverlayMode || 'whenOpen';
}
let _cachedOverlayMode = 'whenOpen';
chrome.storage.local.get('kyriqOverlayMode').then(({ kyriqOverlayMode }) => {
  if (kyriqOverlayMode) _cachedOverlayMode = kyriqOverlayMode;
}).catch(() => {});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.kyriqOverlayMode) {
    _cachedOverlayMode = changes.kyriqOverlayMode.newValue || 'whenOpen';
    broadcastOverlayState();
  }
});

async function broadcastOverlayState() {
  const payload = {
    type: 'KYRIQ_UI_STATE',
    sidepanelOpen: _sidepanelOpen,
    overlayMode: getOverlayModeSync(),
  };
  try {
    const tabs = await chrome.tabs.query({ url: 'https://*.intuit.com/*' });
    for (const tab of tabs) {
      if (tab.id != null) chrome.tabs.sendMessage(tab.id, payload).catch(() => {});
    }
  } catch (e) {
    // No tabs-permission in some contexts — silent.
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'kyriq-sidepanel') return;
  _sidepanelPorts.add(port);
  _sidepanelOpen = true;
  broadcastOverlayState();
  startRealtime();
  port.onDisconnect.addListener(() => {
    _sidepanelPorts.delete(port);
    _sidepanelOpen = _sidepanelPorts.size > 0;
    broadcastOverlayState();
    if (!_sidepanelOpen) stopRealtime();
  });
});

async function saveSession(session) {
  const prevSignedIn = _lastBroadcastSignedIn;
  const signedIn = !!session;
  await chrome.storage.local.set({ session });
  if (session?.access_token) { realtimeSetToken(session.access_token); startRealtime(); }
  if (prevSignedIn !== signedIn) {
    _lastBroadcastSignedIn = signedIn;
    chrome.runtime.sendMessage({ type: 'SESSION_CHANGED', signedIn }).catch(() => {});
  }
}

// Everything cached per account. Cleared on every sign-in, sign-up and
// sign-out so the next account never starts with the previous one's cheques
// or approvals (tenant data in local storage outlives the session).
async function resetAccountCaches() {
  _swChecksCache = null;
  _swChecksAt = 0;
  _tenantIdCache = null;
  stopRealtime();
  const all = await chrome.storage.local.get(null).catch(() => ({}));
  const matchCaches = Object.keys(all).filter(k => k.startsWith('kyriqMatchCache:'));
  await chrome.storage.local.remove(['kyriqChecksCache', 'kyriqApproved', 'configCache', ...matchCaches]).catch(() => {});
}

async function clearSessionAndNotify() {
  const prevSignedIn = _lastBroadcastSignedIn;
  await chrome.storage.local.remove('session');
  if (prevSignedIn !== false) {
    _lastBroadcastSignedIn = false;
    chrome.runtime.sendMessage({ type: 'SESSION_CHANGED', signedIn: false }).catch(() => {});
  }
}

// ── Supabase helpers ─────────────────────────────────────────
async function supabaseRequest(path, options = {}) {
  const cfg = getBootstrapConfig();
  const session = await getSession();

  const headers = {
    'Content-Type': 'application/json',
    apikey: cfg.supabaseAnonKey,
    ...(session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {}),
    ...options.headers,
  };

  const res = await fetch(`${cfg.supabaseUrl}/rest/v1/${path}`, {
    ...options,
    headers,
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.message || `Supabase error ${res.status}`);
  }
  // 204 No Content (upsert merge) returns empty body — .json() throws on empty string
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

async function fetchWithRetry(url, opts, { maxRetries = 3, retryOn = [408, 429, 500, 502, 503, 504] } = {}) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let res;
    try {
      res = await fetch(url, opts);
    } catch (netErr) {
      if (attempt < maxRetries) {
        await new Promise(r => setTimeout(r, 1000 * (2 ** attempt) + Math.random() * 200));
        continue;
      }
      throw netErr;
    }
    if (retryOn.includes(res.status) && attempt < maxRetries) {
      const wait = res.status === 429
        ? (parseInt(res.headers.get('Retry-After') || '5', 10) * 1000)
        : (1000 * (2 ** attempt) + Math.random() * 200);
      log(`fetchWithRetry: attempt ${attempt + 1}/${maxRetries} got ${res.status}, retrying in ${Math.round(wait)}ms`);
      await new Promise(r => setTimeout(r, wait));
      continue;
    }
    return res;
  }
}

async function supabaseAuth(endpoint, body) {
  const cfg = getBootstrapConfig();
  log(`supabaseAuth → ${endpoint}`);
  const res = await fetch(`${cfg.supabaseUrl}/auth/v1/${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: cfg.supabaseAnonKey },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) {
    logErr(`supabaseAuth failed (${endpoint})`, data.error_description || data.msg);
    const err = new Error(data.error_description || data.msg || 'Auth failed');
    err.status = res.status;
    err.code   = data.error_code || data.code || null;
    throw err;
  }
  log(`supabaseAuth success (${endpoint})`);
  return data;
}

// ── Tenant lookup (handles both 'user_profiles' and 'profiles' table names) ──
async function getTenantId(userId) {
  // Return cached value if fresh (5 min) and same user
  if (_tenantIdCache?.userId === userId && Date.now() - _tenantIdCache.cachedAt < 300_000) {
    return _tenantIdCache.tenantId;
  }
  // DB is authoritative — JWT claims are sometimes stale or wrong, so check DB first.
  let rows = await supabaseRequest(`user_profiles?id=eq.${userId}&select=tenant_id`).catch(() => []);
  if (!rows?.length) {
    log('getTenantId: user_profiles empty, trying profiles table');
    rows = await supabaseRequest(`profiles?id=eq.${userId}&select=tenant_id`).catch(() => []);
  }
  if (rows?.length) {
    const tenantId = rows[0].tenant_id;
    _tenantIdCache = { userId, tenantId, cachedAt: Date.now() };
    return tenantId;
  }
  // Last resort: JWT claims, only if BOTH DB tables came back empty (RLS / missing row).
  const session = await getSession().catch(() => null);
  const claimsTid = session?.user?.app_metadata?.tenant_id
                 || session?.user?.user_metadata?.tenant_id;
  if (claimsTid) {
    log('getTenantId: DB empty, using tenant_id from JWT claims');
    _tenantIdCache = { userId, tenantId: claimsTid, cachedAt: Date.now() };
    return claimsTid;
  }
  throw new Error('No user profile found — ensure user_profiles or profiles table exists');
}

// ── QB API helpers ───────────────────────────────────────────
async function getActiveConnection() {
  const session = await getSession();
  if (!session) throw new Error('Not logged in');

  const tenantId = await getTenantId(session.user.id);

  const conns = await supabaseRequest(
    `qb_connections?tenant_id=eq.${tenantId}&is_active=eq.true&select=*`,
    { method: 'GET' }
  );
  if (!conns?.length) throw new Error('No active QB connection');

  return { ...conns[0], tenantId };
}

async function getValidQBToken() {
  const conn = await getActiveConnection();
  const expiresAt = new Date(conn.token_expires_at);
  const fiveMinFromNow = new Date(Date.now() + 5 * 60 * 1000);

  if (expiresAt > fiveMinFromNow) {
    return { token: conn.access_token, realmId: conn.realm_id, tenantId: conn.tenantId, connId: conn.id };
  }

  // Proxy token refresh through Next.js (frontendUrl) — QB client secret stays server-side.
  // /api/extension/qb/refresh-token is a Next.js route, not the Python backend.
  const bootstrap = getBootstrapConfig();
  const apiHost = (bootstrap.frontendUrl || bootstrap.backendUrl || '').replace(/\/$/, '');
  if (!apiHost) throw new Error('Frontend URL not configured — check extension settings');
  const session = await getSession();
  const res = await fetch(`${apiHost}/api/extension/qb/refresh-token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${session.access_token}`,
    },
    body: JSON.stringify({ connectionId: conn.id, refreshToken: conn.refresh_token }),
  });

  if (!res.ok) {
    let errDetail = '';
    try { const errBody = await res.json(); errDetail = errBody?.error || errBody?.detail || ''; } catch (_) {}
    // 400/401 from Intuit = refresh token expired (invalid_grant) → must re-authorize.
    // Older deployments of the route answered a dead token with 502 "…reconnect
    // QuickBooks"; treat that the same so the panel shows its Reconnect prompt.
    if (res.status === 400 || res.status === 401 || /reconnect/i.test(errDetail)) throw new Error('QB_RECONNECT_NEEDED');
    // 404 = the /api/extension/qb/refresh-token route is not deployed on the frontend yet.
    // Always fall back to existing token — let Intuit decide if it's still valid.
    // If Intuit rejects it (401), that error surfaces as QB_RECONNECT_NEEDED via qbApiRequest.
    if (res.status === 404) {
      log('⚠️ refresh-token endpoint returned 404 (not deployed) — using existing token as fallback', { expiresAt: expiresAt.toISOString() });
      return { token: conn.access_token, realmId: conn.realm_id, tenantId: conn.tenantId, connId: conn.id };
    }
    throw new Error(`Token refresh failed (${res.status})${errDetail ? ': ' + errDetail : ''}`);
  }
  const newTokens = await res.json();

  // Save refreshed tokens — non-fatal if Supabase is momentarily down
  try {
    await supabaseRequest(
      `qb_connections?id=eq.${conn.id}`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          access_token: newTokens.accessToken,
          refresh_token: newTokens.refreshToken,
          token_expires_at: new Date(Date.now() + newTokens.expiresIn * 1000).toISOString(),
        }),
      }
    );
  } catch (saveErr) {
    log('⚠️ Token save failed — continuing with refreshed token (will retry on next call)', saveErr?.message);
  }

  return { token: newTokens.accessToken, realmId: conn.realm_id, tenantId: conn.tenantId, connId: conn.id };
}

// QuickBooks refs need real Ids, and not every company has "Checking" or
// "Uncategorized Expense". Same rules as frontend/lib/qb-refs.ts pickAccounts.
async function resolveQbAccountRefs(bankName) {
  const q = 'SELECT Id, Name, AccountType, AccountSubType FROM Account WHERE Active = true MAXRESULTS 1000';
  const data = await qbApiRequest(`query?query=${encodeURIComponent(q)}&minorversion=73`);
  const accounts = data?.QueryResponse?.Account || [];
  const of = (t) => accounts.filter(a => a.AccountType === t);
  const named = (list, re) => list.find(a => re.test(a.Name)) || list[0];
  const ref = (a) => (a ? { value: String(a.Id), name: a.Name } : null);
  const banks = of('Bank');
  return {
    bank: ref((bankName && banks.find(a => a.Name === bankName)) || named(banks, /^checking$/i)),
    expense: ref(named(of('Expense'), /uncategori[sz]ed expense/i)),
  };
}

async function qbApiRequest(endpoint, method = 'GET', body = null, _attempt = 0) {
  const MAX_RETRIES = 2;
  const { token, realmId } = await getValidQBToken();
  const url = `https://quickbooks.api.intuit.com/v3/company/${realmId}/${endpoint}`;
  const opts = {
    method,
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  };
  if (body) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }

  let res;
  try {
    res = await fetch(url, opts);
  } catch (netErr) {
    // Network-level failure (no response). Retry GETs only — POSTs/PATCHes may have reached QB.
    if (_attempt < MAX_RETRIES && method === 'GET') {
      await new Promise(r => setTimeout(r, 1000 * (2 ** _attempt)));
      return qbApiRequest(endpoint, method, body, _attempt + 1);
    }
    throw netErr;
  }

  // 429 Rate-limited — honour Retry-After, then retry regardless of method.
  if (res.status === 429 && _attempt < MAX_RETRIES) {
    const wait = parseInt(res.headers.get('Retry-After') || '5', 10) * 1000;
    await new Promise(r => setTimeout(r, wait));
    return qbApiRequest(endpoint, method, body, _attempt + 1);
  }
  // 5xx server error — retry GETs only.
  if (res.status >= 500 && _attempt < MAX_RETRIES && method === 'GET') {
    await new Promise(r => setTimeout(r, 2000 * (2 ** _attempt)));
    return qbApiRequest(endpoint, method, body, _attempt + 1);
  }

  if (!res.ok) {
    const rawBody = await res.text().catch(() => '');
    let parsed = {};
    try { parsed = JSON.parse(rawBody); } catch {}
    const detail  = parsed?.Fault?.Error?.[0]?.Detail  || '';
    const message = parsed?.Fault?.Error?.[0]?.Message || `QB API error ${res.status}`;
    const e = new Error(detail || message);
    e.qbFault  = parsed;
    e.qbStatus = res.status;
    e.qbRaw    = rawBody;
    throw e;
  }
  return res.json();
}

/**
 * Paginated QB IDS query helper. Walks STARTPOSITION in 1000-row pages.
 * Returns { ok, status, detail, txns } — the shape pullQBTransactions expects.
 */
// mapPage slims each page as it arrives: a big company's year of full QB
// objects (BillPayment with every line) crashed the extension (Michael, 19 Nov).
// From 15 Dec 2026 Intuit ends any Accounting API request after 45 s with a
// 503/504. A page that times out is fetched again at half the size (down to
// 125 rows), so one slow page of a large company does not fail the whole sync.
const QB_PAGE_MAX = 1000;
const QB_PAGE_MIN = 125;
async function qboQueryAll(baseQuery, entityKey, mapPage = rows => rows) {
  const all = [];
  let startPosition = 1;
  let size = QB_PAGE_MAX;
  try {
    while (true) {
      const paged = `${baseQuery} STARTPOSITION ${startPosition} MAXRESULTS ${size}`;
      let data;
      try {
        data = await qbApiRequest(`query?query=${encodeURIComponent(paged)}&minorversion=73`);
      } catch (e) {
        if ((e?.qbStatus === 503 || e?.qbStatus === 504) && size > QB_PAGE_MIN) {
          size = Math.max(QB_PAGE_MIN, size / 2);
          log('qboQueryAll: page timed out, retrying smaller', { entityKey, startPosition, size });
          continue;
        }
        throw e;
      }
      const rows = data?.QueryResponse?.[entityKey] || [];
      for (const row of mapPage(rows)) all.push(row);
      if (rows.length < size) break;
      startPosition += size;
    }
    return { ok: true, status: 200, detail: null, txns: all };
  } catch (e) {
    const status = e?.qbStatus || 500;
    const detail = e?.qbFault?.Fault?.Error?.[0]?.Detail || e?.message || 'unknown';
    return { ok: false, status, detail, txns: [] };
  }
}

// QB Online page path by transaction type (used to build "View in QB" links)
const QB_TXN_PATH = {
  Purchase:    'expense',
  BillPayment: 'billpayment',
  Check:       'check',
  Payment:     'payment',
  Deposit:     'deposit',
};

function qbTxnUrl(realmId, txnType, intuitId) {
  const path = QB_TXN_PATH[txnType] || 'transaction';
  return `https://app.qbo.intuit.com/app/${path}?txnId=${intuitId}&company=${encodeURIComponent(realmId)}`;
}

/**
 * Build the PrivateNote memo stamped on QB transactions when Kyriq approves them.
 * Structured as labelled field: value lines so it's readable inside QB.
 * Any pre-existing PrivateNote is preserved above a --- divider.
 * A previous Kyriq block is replaced rather than appended.
 *
 * @param {object} entity   - The QB entity as returned by the read call
 * @param {object} checkData - Extracted check fields from Kyriq (may be null)
 * @param {object} qbTxn    - The qb_entries row from Supabase (may be null)
 */
function buildKyriqNote(entity, checkData, qbTxn) {
  const today = new Date().toISOString().split('T')[0];

  // Resolve each field — prefer live QB entity, fall back to qb_entries cache, then OCR extraction.
  // Use safeStr for checkData fields since they may be { value, confidence } objects.
  const fields = [];

  const checkNum = entity.DocNumber || qbTxn?.doc_number || safeStr(checkData?.check_number);
  if (checkNum) fields.push(['Check #',  String(checkNum)]);

  const txnDate  = entity.TxnDate    || qbTxn?.txn_date   || safeStr(checkData?.check_date);
  if (txnDate)  fields.push(['Date',     txnDate]);

  const payee    = entity.EntityRef?.name || qbTxn?.payee || safeStr(checkData?.payee);
  if (payee)    fields.push(['Payee',    payee]);

  const rawAmt   = entity.TotalAmt    ?? qbTxn?.amount     ?? checkData?.amount;
  if (rawAmt != null) fields.push(['Amount',  `$${parseFloat(rawAmt).toFixed(2)}`]);

  const account  = entity.AccountRef?.name || qbTxn?.account;
  if (account)  fields.push(['Account',  account]);

  const bankName = safeStr(checkData?.bank_name);
  const routing  = safeStr(checkData?.routing_number);
  const acctRaw  = safeStr(checkData?.account_number);
  const memo     = safeStr(checkData?.memo) || safeStr(entity.PrivateMemo);

  if (bankName)  fields.push(['Bank',    bankName]);
  if (routing)   fields.push(['Routing', routing]);
  if (acctRaw)   fields.push(['Acct #',  acctRaw.length > 4 ? `****${acctRaw.slice(-4)}` : acctRaw]);
  if (memo)      fields.push(['Memo',    memo]);

  const kyriqBlock = [
    `[Kyriq] Verified & Cleared: ${today}`,
    ...fields.map(([k, v]) => `${k}: ${v}`),
  ].join('\n');

  // Strip any prior [Kyriq] block (idempotent re-approve), preserve the rest
  const existing = (entity.PrivateNote || '')
    .replace(/\n?---\n\[Kyriq\][\s\S]*$/, '')
    .replace(/\[Kyriq\][\s\S]*$/, '')
    .trim();

  return existing ? `${existing}\n---\n${kyriqBlock}` : kyriqBlock;
}

// ── QB Clear Transaction (stamp PrivateNote + classify for Reconcile overlay) ──
//
// The QBO IDS API's ClearedStatus / TxnStatus / ClearStatus fields are READ-ONLY
// (Intuit docs + Satva Solutions research). No sparse update with any of those
// names will set the cleared flag — every entity returns Fault 2010.
//
// The actual "C" tick happens via the content script qbo-overlay.js on the
// /app/reconcile page. This function stamps a Kyriq PrivateNote as the audit
// trail, reads ClearedStatus for classification, and returns a status the UI
// can use to guide the user to QB Reconcile.
const QB_CLEAR_READ_FIELDS = ['ClearedStatus', 'TxnStatus', 'ClearStatus'];

function readClearedStatus(entity) {
  for (const f of QB_CLEAR_READ_FIELDS) {
    const v = entity?.[f];
    if (typeof v === 'string' && v) return v;
  }
  const cp = entity?.CheckPayment;
  if (cp) {
    for (const f of QB_CLEAR_READ_FIELDS) {
      const v = cp[f];
      if (typeof v === 'string' && v) return v;
    }
  }
  return null;
}

function qbAlreadyCleared(entity) {
  const v = readClearedStatus(entity);
  return v === 'Cleared' || v === 'Reconciled' ? v : null;
}

function qbRequiredExtras(txnType, entity) {
  const extra = {};
  if (txnType === 'Purchase')    extra.PaymentType         = entity.PaymentType || 'Check';
  if (txnType === 'Payment')     extra.CustomerRef         = entity.CustomerRef;
  if (txnType === 'Deposit')     extra.DepositToAccountRef = entity.DepositToAccountRef;
  if (txnType === 'BillPayment') {
    if (entity.VendorRef) extra.VendorRef = entity.VendorRef;
    if (entity.PayType)   extra.PayType   = entity.PayType;
  }
  return extra;
}

/**
 * Stamp Kyriq PrivateNote on a QB transaction and classify for the overlay.
 * Returns:
 *   { status: 'already_cleared' | 'queued_for_reconcile' | 'manual_required',
 *     readOnlyClearedStatus, confirmedNote, noteStamped, result }
 *
 * Throws only for hard errors (network/auth/sync-token/invalid ID).
 */
async function clearQBTransaction(txnType, txnId, checkData = null, qbTxn = null) {
  let readOnlyClearedStatus = null;
  try {
    // 1. GET current entity — can itself fail with 610 if the txn was deleted/inactive.
    const readData = await qbApiRequest(`${txnType.toLowerCase()}/${txnId}?minorversion=73`);
    const entity = readData[txnType] || readData[Object.keys(readData)[0]];
    if (!entity) throw new Error('Transaction not found in QB');
    readOnlyClearedStatus = readClearedStatus(entity);

    // 2. Build payload + POST sparse update — can fail with 610 if a referenced entity is inactive.
    const privateNote = buildKyriqNote(entity, checkData, qbTxn);
    const payload = {
      Id: entity.Id,
      SyncToken: entity.SyncToken,
      sparse: true,
      PrivateNote: privateNote,
      ...qbRequiredExtras(txnType, entity),
    };
    const result = await qbApiRequest(`${txnType.toLowerCase()}?minorversion=73`, 'POST', payload);

    // QB occasionally returns HTTP 200 with a Fault body — route it through the same catch below.
    if (result?.Fault) {
      throw Object.assign(
        new Error(result.Fault?.Error?.[0]?.Detail || result.Fault?.Error?.[0]?.Message || 'QB fault'),
        { qbFault: result, qbRaw: JSON.stringify(result) }
      );
    }

    const updated = result[txnType] || result[Object.keys(result)[0]] || {};
    const confirmedNote = updated.PrivateNote || null;
    const noteStamped = (confirmedNote || '').includes('[Kyriq]');
    const already = qbAlreadyCleared(entity);
    if (already)                   return { status: 'already_cleared',      readOnlyClearedStatus, result, confirmedNote, noteStamped };
    if (txnType === 'BillPayment') return { status: 'manual_required',      readOnlyClearedStatus, result, confirmedNote, noteStamped };
    return                                { status: 'queued_for_reconcile', readOnlyClearedStatus, result, confirmedNote, noteStamped };

  } catch (e) {
    // 610 can come from EITHER the GET (txn deleted) or the POST (linked entity inactive).
    const faultCode = e?.qbFault?.Fault?.Error?.[0]?.code;
    const msgHint   = e?.message && (e.message.includes('made inactive') || e.message.includes('Object Not Found'));
    if (faultCode === '610' || msgHint) {
      log('clearQBTransaction: 610 inactive entity — returning inactive_entity', { txnType, txnId });
      return {
        status: 'inactive_entity',
        warning: 'A vendor, account, or other entity linked to this QB transaction has been made inactive in QuickBooks. Reactivate it and re-approve. (QB error 610)',
        readOnlyClearedStatus,
        confirmedNote: null,
        noteStamped: false,
      };
    }
    throw e;
  }
}

// ── Matching Algorithm ───────────────────────────────────────
function levenshtein(a, b) {
  const m = a.length, n = b.length;
  const dp = Array.from({ length: m + 1 }, (_, i) =>
    Array.from({ length: n + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0))
  );
  for (let i = 1; i <= m; i++)
    for (let j = 1; j <= n; j++)
      dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
  return dp[m][n];
}

function stringSimilarity(a, b) {
  if (!a || !b) return 0;
  const s1 = a.toLowerCase().trim(), s2 = b.toLowerCase().trim();
  if (s1 === s2) return 100;
  const maxLen = Math.max(s1.length, s2.length);
  return maxLen === 0 ? 100 : Math.round((1 - levenshtein(s1, s2) / maxLen) * 100);
}

function scoreMatch(check, qbTxn) {
  const reasons = { amount: 0, checkNumber: 0, date: 0, payee: 0 };
  const flags = [];

  // Amount (40pts)
  const cAmt = parseFloat(check.amount) || 0;
  const qAmt = parseFloat(qbTxn.amount) || 0;
  const diff = Math.abs(cAmt - qAmt);
  if (diff === 0) reasons.amount = 40;
  else if (diff <= 0.01) reasons.amount = 38;
  else if (diff <= 1) reasons.amount = 25;
  else if (diff <= 10) reasons.amount = 15;
  else if (diff <= 50) reasons.amount = 5;
  if (diff > 0.01) flags.push({ type: 'amount', diff, message: `Amount differs by $${diff.toFixed(2)}` });

  // Check number (30pts)
  const cn1 = String(check.check_number || '').replace(/\D/g, '').replace(/^0+/, '');
  const cn2 = String(qbTxn.doc_number || '').replace(/\D/g, '').replace(/^0+/, '');
  if (cn1 && cn2 && cn1 === cn2) reasons.checkNumber = 30;
  else if (cn1 && cn2 && (cn1.endsWith(cn2) || cn2.endsWith(cn1))) reasons.checkNumber = 10;
  // Both carry a number and they differ (974913 on the bank vs 974213 in QB):
  // amount, date and payee can still score 70, but it is not the same cheque.
  if (cn1 && cn2 && cn1 !== cn2) flags.push({ type: 'checknum', message: `Cheque number differs: #${cn1} vs #${cn2} in QuickBooks` });

  // Date (15pts) — parse all common formats to UTC ms without timezone risk
  if (check.check_date && qbTxn.txn_date) {
    const MO = {jan:0,feb:1,mar:2,apr:3,may:4,jun:5,jul:6,aug:7,sep:8,oct:9,nov:10,dec:11};
    const parseUTCDay = (s) => {
      const t = String(s).trim();
      // YYYY-MM-DD or YYYY-M-D (ISO, with optional time)
      const ymd = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
      if (ymd) return Date.UTC(+ymd[1], +ymd[2] - 1, +ymd[3]);
      // MM/DD/YYYY or M/D/YYYY — swap if first part >12
      const mdy = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
      if (mdy) {
        const a = +mdy[1], b = +mdy[2], y = +mdy[3];
        return a > 12 ? Date.UTC(y, b - 1, a) : Date.UTC(y, a - 1, b);
      }
      // MMM D, YYYY or MMM DD YYYY (e.g. "Mar 23, 2026")
      const mmmdy = t.match(/^([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})$/);
      if (mmmdy) {
        const mo = MO[mmmdy[1].toLowerCase().slice(0,3)];
        if (mo !== undefined) return Date.UTC(+mmmdy[3], mo, +mmmdy[2]);
      }
      // D MMM YYYY or DD MMM YYYY (e.g. "23 Mar 2026")
      const dmmy = t.match(/^(\d{1,2})\s+([A-Za-z]{3,9}),?\s+(\d{4})$/);
      if (dmmy) {
        const mo = MO[dmmy[2].toLowerCase().slice(0,3)];
        if (mo !== undefined) return Date.UTC(+dmmy[3], mo, +dmmy[1]);
      }
      // DD-MMM-YYYY (e.g. "23-Mar-2026")
      const ddmmy = t.match(/^(\d{1,2})-([A-Za-z]{3,9})-(\d{4})$/);
      if (ddmmy) {
        const mo = MO[ddmmy[2].toLowerCase().slice(0,3)];
        if (mo !== undefined) return Date.UTC(+ddmmy[3], mo, +ddmmy[1]);
      }
      // Fallback — locale strings parse as local midnight; use local getters
      const d = new Date(t);
      if (isNaN(d.getTime())) return null;
      return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
    };
    const t1 = parseUTCDay(check.check_date);
    const t2 = parseUTCDay(qbTxn.txn_date);
    if (t1 !== null && t2 !== null) {
      const days = Math.abs(t1 - t2) / 86400000;
      if (days === 0) reasons.date = 15;
      else if (days <= 1) reasons.date = 12;
      else if (days <= 3) reasons.date = 8;
      else if (days <= 7) reasons.date = 4;
      else if (days <= 14) reasons.date = 1;
    }
  }

  // Payee (15pts)
  const sim = stringSimilarity(check.payee, qbTxn.payee);
  if (sim === 100) reasons.payee = 15;
  else if (sim >= 85) reasons.payee = 12;
  else if (sim >= 70) reasons.payee = 8;
  else if (sim >= 50) reasons.payee = 4;
  // Same number and amount but a different name (Red Oak Technology vs Red Oak
  // Supplies) is a discrepancy to review, not a clean match. A received cheque is
  // made out to the firm itself while QB names the customer, so it is not compared.
  const received = qbTxn.qb_source === 'cheque_received' || ['Payment', 'Deposit'].includes(qbTxn.txn_type);
  if (!received && !payeesAgree(check.payee, qbTxn.payee)) {
    flags.push({ type: 'payee', message: `Payee differs: "${check.payee}" vs "${qbTxn.payee}"` });
  }

  // A bank-feed cheque often reaches QB with only a date, number and amount. With no
  // name on one side there is nothing to compare, so score the other 85 points out of 100.
  const raw = reasons.amount + reasons.checkNumber + reasons.date + reasons.payee;
  const score = Math.min(payeeKey(check.payee) && payeeKey(qbTxn.payee) ? raw : Math.round(raw * 100 / 85), 100);
  return { score, reasons, flags, amtDiff: diff };
}

// ponytail: OCR noise in a handwritten payee can dip below this and send a true
// match to review ("Approve anyway" still works). Raise it only with real scans.
const PAYEE_MATCH_MIN = 60;

// "The Home Depot Inc." and "Home Depot" name one party; "Red Oak Technology" and
// "Red Oak Supplies" do not. Same rule as payeesAgree in the web app's
// qb-comparisons/utils/comparisonUtils.ts. A missing name is not a disagreement.
function payeeKey(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\b(the|inc|incorporated|llc|ltd|limited|co|corp|corporation|company|plc)\b/g, ' ')
    .replace(/\s+/g, ' ').trim();
}
function payeesAgree(a, b) {
  const x = payeeKey(a), y = payeeKey(b);
  if (!x || !y) return true;
  if (x.includes(y) || y.includes(x)) return true;
  return stringSimilarity(x, y) >= PAYEE_MATCH_MIN;
}

function statusFromScore(score, flags) {
  const hasAmtMismatch = flags.some(f => f.type === 'amount' && f.diff > 0.01);
  const hasPayeeMismatch = flags.some(f => f.type === 'payee' || f.type === 'checknum');
  if (score === 0) return 'unmatched';
  if ((hasAmtMismatch || hasPayeeMismatch) && score >= 60) return 'discrepancy';
  if (score >= 95) return 'matched';
  return 'pending';
}

// ── Pull QB transactions ─────────────────────────────────────
async function pullQBTransactions() {
  const { token, realmId, tenantId } = await getValidQBToken();
  // Wider window so older cheques still match (30d was too small for typical reconciliation).
  const pullLookbackDays = 365;
  const windowStart = new Date(Date.now() - pullLookbackDays * 86400000).toISOString().split('T')[0];

  const queries = [
    { q: `SELECT * FROM Purchase WHERE PaymentType = 'Check' AND TxnDate >= '${windowStart}'`, key: 'Purchase', type: 'Purchase', source: 'cheque_written' },
    { q: `SELECT * FROM BillPayment WHERE TxnDate >= '${windowStart}'`, key: 'BillPayment', type: 'BillPayment', source: 'bill_paid_by_cheque' },
  ];

  // Fetch all transaction types in parallel for faster sync
  const allTxns = [];
  const partialErrors = [];
  const fetchPromises = queries.map(async ({ q, key, type, source }) => {
    try {
      // BillPayment: QB IDS does not support PayType in WHERE clause — filter client-side
      const slim = rows => (type === 'BillPayment' ? rows.filter(t => (t.PayType || '').toLowerCase() === 'check') : rows).map(t => {
        // Type-specific payee + bank account extraction.
        // BillPayment: vendor is VendorRef; bank account is nested under CheckPayment.BankAccountRef
        // (not BankAccountRef directly — that field belongs to Check/Purchase only).
        let payee, account;
        if (type === 'BillPayment') {
          payee   = t.VendorRef?.name || null;
          account = t.CheckPayment?.BankAccountRef?.name || t.APAccountRef?.name || null;
        } else if (type === 'Purchase') {
          payee   = t.EntityRef?.name || null;
          account = t.AccountRef?.name || null;
        } else { // Check (payroll / direct disbursement)
          payee   = t.PayeeRef?.name || t.EntityRef?.name || null;
          account = t.BankAccountRef?.name || t.AccountRef?.name || null;
        }
        // Re-tag Purchase rows whose payee is an Employee as payroll cheques so they
        // appear under the Payroll filter in matches.
        let resolvedSource = source;
        if (type === 'Purchase' && (t.EntityRef?.type === 'Employee' || /^employee/i.test(t.EntityRef?.type || ''))) {
          resolvedSource = 'payroll_check';
        }
        return {
          tenant_id: tenantId,
          realm_id: realmId,
          txn_id: `${type.toLowerCase()}-${t.Id}`,
          txn_type: type,
          qb_source: resolvedSource,
          txn_date: t.TxnDate,
          payee,
          amount: t.TotalAmt,
          memo: t.PrivateNote || null,
          doc_number: t.DocNumber || null,
          account,
          ...(type === 'BankTransaction' ? { account_ref_id: t.AccountRef?.value, is_pending: true } : {}),
        };
      });
      const result = await qboQueryAll(q, key, slim);
      if (!result.ok) {
        logErr(`QB Intuit API ${result.status} for ${type} — sync will be incomplete: ${result.detail}`);
        partialErrors.push({ type, status: result.status, detail: result.detail });
        if (result.status === 401) throw new Error('QB_RECONNECT_NEEDED');
        return [];
      }
      return result.txns;
    } catch (e) {
      if (e.message === 'QB_RECONNECT_NEEDED') throw e; // bubble up — PULL_QB_TXNS handler shows reconnect banner
      console.warn(`QB query failed for ${type}:`, e.message);
      return [];
    }
  });

  const results = await Promise.all(fetchPromises);
  results.forEach(txns => allTxns.push(...txns));


  // Upsert to Supabase — qb_entries FIRST (canonical table for matching), qb_transactions SECOND (non-fatal).
  // IMPORTANT: the web app pull-checks.ts uses the same pattern. The old order (qb_transactions first
  // with `throw e`) meant any qb_transactions failure silently blocked qb_entries from ever being written.
  if (allTxns.length > 0) {
    const session = await getSession();
    allTxns.forEach(t => { t.user_id = session.user.id; });

    // ── 1. qb_entries (primary — matching reads from here) ────────────────────
    const allQBEntries = allTxns.map(t => ({
      // Same id as /api/qbo/pull-checks: Intuit ids repeat across companies.
      id:           `${t.txn_id}:${t.realm_id}:${t.tenant_id}`,
      realm_id:     t.realm_id,
      intuit_id:    t.txn_id.split('-').slice(1).join('-'),
      tenant_id:    t.tenant_id,
      qb_type:      t.txn_type,
      qb_source:    t.qb_source,
      check_number: t.doc_number || '',
      date:         t.txn_date  || '',
      amount:       t.amount != null ? String(t.amount) : '0',
      payee:        t.payee   || '',
      account:      t.account || '',
      memo:         t.memo    || '',
      synced_at:    new Date().toISOString(),
    }));
    // In batches: one body of thousands of rows is the other half of the crash.
    const chunks = (rows, n = 500) => Array.from({ length: Math.ceil(rows.length / n) }, (_, i) => rows.slice(i * n, i * n + n));
    try {
      for (const part of chunks(allQBEntries)) {
        await supabaseRequest('qb_entries?on_conflict=id', {
          method: 'POST',
          headers: { Prefer: 'resolution=merge-duplicates' },
          body: JSON.stringify(part),
        });
      }
      log(`pullQBTransactions: qb_entries upserted ${allQBEntries.length} rows`);
    } catch (entryErr) {
      logErr('pullQBTransactions: qb_entries upsert failed', entryErr);
      throw entryErr; // qb_entries is the critical table — surface the error
    }

    // ── 2. qb_transactions (secondary — non-fatal; missing constraint OK) ─────
    try {
      for (const part of chunks(allTxns)) {
        await supabaseRequest('qb_transactions?on_conflict=tenant_id,realm_id,txn_id', {
          method: 'POST',
          headers: { Prefer: 'resolution=merge-duplicates' },
          body: JSON.stringify(part),
        });
      }
    } catch (txnErr) {
      logErr('pullQBTransactions: qb_transactions upsert failed (non-fatal)', txnErr);
      // Do NOT throw — qb_entries was already written successfully above
    }
  }

  return { txns: allTxns, partialErrors };
}

// ── Run full matching ────────────────────────────────────────
// Auto-approve rules, set by the user in the side panel (Match tab → Auto-approve
// rules). Defaults reproduce the built-in rule: cheque # or date must agree.
const AUTO_APPROVE_DEFAULTS = {
  enabled: true,
  fields: { checkNumber: true, date: true, payee: false },
  match: 'any',          // 'any' | 'all' of the ticked fields
  exactAmount: false,    // also require amount within $0.01
  minScore: 40,
};
async function getAutoApproveRules() {
  const { kyriqAutoApprove } = await chrome.storage.sync.get('kyriqAutoApprove').catch(() => ({}));
  const r = { ...AUTO_APPROVE_DEFAULTS, ...(kyriqAutoApprove || {}) };
  r.fields = { ...AUTO_APPROVE_DEFAULTS.fields, ...(kyriqAutoApprove?.fields || {}) };
  return r;
}
// Does this best match satisfy the user's rules for auto-approving an already-cleared QB txn?
function passesAutoApprove(rules, score, result) {
  if (!rules.enabled || score < rules.minScore) return false;
  if (rules.exactAmount && !(result.amtDiff <= 0.01)) return false;
  const ticked = Object.keys(rules.fields).filter(k => rules.fields[k]);
  if (!ticked.length) return true;
  const agrees = k => (result.reasons?.[k] || 0) > 0;
  return rules.match === 'all' ? ticked.every(agrees) : ticked.some(agrees);
}

// The same cheque number and amount twice in the uploads: one image repeated, or
// the bank paying the cheque twice. Both copies best-match the same QuickBooks
// cheque at 100%, so left alone they were both approvable and Approve all would
// clear one QB cheque for two bank items. Every copy goes to review instead.
// Same key as attentionFlags() in the side panel, so the chip and the status agree.
// A copy a person already approved, rejected or exported keeps its status.
function markDuplicates(results) {
  const groups = new Map();
  for (const r of results) {
    const c = r.check || {};
    if (!c.check_number || !parseFloat(c.amount)) continue;
    const key = `${String(c.check_number).trim().toLowerCase()}|${parseFloat(c.amount)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  for (const group of groups.values()) {
    // A copy someone rejected is resolved; once only one copy is left it is a
    // normal cheque again and can be approved.
    if (group.filter(r => r.check?.status !== 'rejected').length < 2) continue;
    for (const r of group) {
      if (['approved', 'rejected', 'exported'].includes(r.check?.status)) continue;
      r.status = 'duplicate';
      r.needsAutoApprove = false;
      r.qbAlreadyCleared = false;
      r.flags = [...(r.flags || []), { type: 'duplicate', message: `Duplicate cheque #${r.check.check_number}: ${group.length} copies in your uploads. Review before approving.` }];
    }
  }
  return results;
}

async function runFullMatch(extractedChecks) {
  const { tenantId, realm_id: realmId } = await getActiveConnection();
  const session = await getSession();
  const autoRules = await getAutoApproveRules();

  // qb_entries is the canonical source (561+ records). qb_transactions is empty (extension-only legacy store).
  const entries = await fetchAllQbEntries(
    `qb_entries?tenant_id=eq.${tenantId}&realm_id=eq.${encodeURIComponent(realmId)}&select=id,intuit_id,check_number,date,amount,payee,account,memo,qb_source,qb_type&order=date.desc,id.asc`
  );

  // Normalise to the shape scoreMatch expects — same mapping as GET_QB_TXNS
  const qbTxns = (entries || []).map(e => ({
    id: e.id,
    txn_id: e.id,
    intuit_id: e.intuit_id || String(e.id).split('-').slice(1).join('-') || null,
    txn_type: e.qb_type || e.qb_source || 'Entry',
    qb_source: e.qb_source || null,
    txn_date: e.date,
    payee: e.payee,
    amount: e.amount,
    memo: e.memo,
    doc_number: e.check_number,
    account: e.account,
  }));


  // Build a set of intuit_ids already cleared/stamped, drawn from two sources:
  // 1. chrome.storage.local.kyriqApproved — approvals from this/prior sessions on this browser.
  // 2. audit_logs.metadata.intuit_id — cross-device record of every APPROVE_AND_CLEAR call.
  const [localApproved, auditRows] = await Promise.all([
    chrome.storage.local.get('kyriqApproved')
      .then(s => (s?.kyriqApproved && typeof s.kyriqApproved === 'object') ? s.kyriqApproved : {})
      .catch(() => ({})),
    supabaseRequest(
      `audit_logs?tenant_id=eq.${tenantId}` +
      `&action=in.(qb_already_cleared,qb_queued_for_reconcile,qb_manual_required)` +
      `&select=metadata&limit=10000`,
      { method: 'GET' }
    ).catch(() => []),
  ]);
  const clearedIntuitIds = new Set(Object.keys(localApproved));
  for (const r of (auditRows || [])) {
    const id = r?.metadata?.intuit_id;
    if (id) clearedIntuitIds.add(String(id));
  }
  // Subtract any intuit_ids explicitly undone by the user so they don't get re-auto-approved.
  const undoneRows = await supabaseRequest(
    `audit_logs?tenant_id=eq.${tenantId}&action=eq.qb_undone&select=metadata&limit=10000`,
    { method: 'GET' }
  ).catch(() => []);
  for (const r of (undoneRows || [])) {
    const id = r?.metadata?.intuit_id;
    if (id) clearedIntuitIds.delete(String(id));
  }

  // Build fast-lookup indices to avoid O(n²) brute-force over 1000+ entries
  const byCheckNum = new Map();   // normalised check# → array of qbTxns indices
  const byAmtBucket = new Map();  // Math.floor(cents/1000) i.e. $10 bucket → array of indices
  qbTxns.forEach((txn, idx) => {
    const cn = String(txn.doc_number || '').replace(/\D/g, '').replace(/^0+/, '');
    if (cn) {
      if (!byCheckNum.has(cn)) byCheckNum.set(cn, []);
      byCheckNum.get(cn).push(idx);
    }
    const bucket = Math.floor(Math.round(parseFloat(txn.amount || 0) * 100) / 1000);
    if (!byAmtBucket.has(bucket)) byAmtBucket.set(bucket, []);
    byAmtBucket.get(bucket).push(idx);
  });

  const results = [];
  for (const check of extractedChecks) {
    const cn = String(check.check_number || '').replace(/\D/g, '').replace(/^0+/, '');
    const bucket = Math.floor(Math.round(parseFloat(check.amount || 0) * 100) / 1000);

    // Gather candidates: check-number matches + amount within ±$20 (adjacent $10 buckets)
    const candidateSet = new Set();
    if (cn && byCheckNum.has(cn)) {
      for (const i of byCheckNum.get(cn)) candidateSet.add(i);
    }
    for (let b = bucket - 1; b <= bucket + 1; b++) {
      if (byAmtBucket.has(b)) {
        for (const i of byAmtBucket.get(b)) candidateSet.add(i);
      }
    }

    // Terminal statuses from the DB always win over score-derived ones
    const TERMINAL = ['approved', 'rejected', 'exported'];
    const persistedStatus = TERMINAL.includes(check.status) ? check.status : null;

    if (candidateSet.size === 0) {
      results.push({ check, qbTxn: null, score: 0, reasons: {}, flags: [], status: persistedStatus || 'unmatched', amtDiff: 0 });
      continue;
    }

    let bestMatch = null, bestScore = 0, bestResult = null;
    for (const idx of candidateSet) {
      const result = scoreMatch(check, qbTxns[idx]);
      if (result.score > bestScore) {
        bestScore = result.score;
        bestMatch = qbTxns[idx];
        bestResult = result;
      }
    }

    if (bestScore >= 40 && bestMatch && bestResult) {
      const matchedIntuitId = bestMatch.intuit_id ? String(bestMatch.intuit_id) : null;
      // No score gate — if a QB txn has already been cleared and a Kyriq cheque
      // best-matches it (any score >=40), treat it as cleared. The user does
      // not want these surfacing in pending/matched/discrepancy tabs.
      // An exact amount alone scores 40, and many cheques share an amount: the
      // user's rules decide what must back the match up (default: cheque # or date).
      const alreadyCleared = !!matchedIntuitId && clearedIntuitIds.has(matchedIntuitId)
        && passesAutoApprove(autoRules, bestScore, bestResult);

      // Pre-flip status to 'approved' for any cleared row so it lands in the
      // Done tab on the first render — no flicker through pending/matched/disc.
      let finalStatus = persistedStatus || statusFromScore(bestScore, bestResult.flags);
      if (alreadyCleared && !TERMINAL.includes(finalStatus)) finalStatus = 'approved';

      results.push({
        check,
        qbTxn: bestMatch,
        score: bestScore,
        reasons: bestResult.reasons,
        flags: bestResult.flags,
        status: finalStatus,
        amtDiff: bestResult.amtDiff,
        qbAlreadyCleared: alreadyCleared,
        needsAutoApprove: alreadyCleared && !persistedStatus,
      });
    } else {
      results.push({ check, qbTxn: null, score: 0, reasons: {}, flags: [], status: persistedStatus || 'unmatched', amtDiff: 0 });
    }
  }

  markDuplicates(results);

  // Dedup APPROVE_AND_CLEAR firings: when several Kyriq cheques bucket-collide
  // on the same already-cleared QB intuit_id, only the highest-scoring one
  // actually fires the APPROVE_AND_CLEAR (that's all the QB tab needs — one
  // tick per row). The losers stay tagged + status='approved' for display, so
  // the user still sees them in Done, we just don't waste API calls re-firing.
  const bestIdxByIntuitId = new Map();
  results.forEach((r, idx) => {
    if (!r.needsAutoApprove) return;
    const id = r.qbTxn?.intuit_id ? String(r.qbTxn.intuit_id) : '';
    if (!id) return;
    if (!bestIdxByIntuitId.has(id) || results[bestIdxByIntuitId.get(id)].score < r.score) {
      bestIdxByIntuitId.set(id, idx);
    }
  });
  const winners = new Set(bestIdxByIntuitId.values());
  results.forEach((r, idx) => {
    if (r.needsAutoApprove && !winners.has(idx)) r.needsAutoApprove = false;
  });

  return results;
}

// The Intuit sign-in link for connecting a company. { url } or { error }.
let _qbAuthRetryAt = 0;
async function fetchQbAuthUrl(s) {
  const bootstrap = getBootstrapConfig();
  // Use frontendUrl (kyriq.com) first — it has the correct registered redirect_uri.
  // Fall back to backendUrl if frontendUrl is not set.
  const qbAuthHost = (bootstrap.frontendUrl || bootstrap.backendUrl || '').replace(/\/$/, '');
  if (!qbAuthHost) return { error: 'No frontend or backend URL configured' };
  try {
    const get = (token) => fetch(`${qbAuthHost}/api/qbo/auth?source=extension`, {
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' }
    });
    let apiRes = await get(s.access_token);
    if (apiRes.status === 401 && s.refresh_token) {
      // Stale access token: refresh once and retry.
      const refreshed = await supabaseAuth('token?grant_type=refresh_token', { refresh_token: s.refresh_token }).catch(() => null);
      if (refreshed?.access_token) { await saveSession(refreshed); apiRes = await get(refreshed.access_token); }
    }
    const data = await apiRes.json().catch(() => ({}));
    if (!apiRes.ok || !data.authUrl) {
      const why = apiErrorText(data, `Server returned ${apiRes.status}`);
      logErr('fetchQbAuthUrl: error from ' + qbAuthHost, why);
      return { error: why };
    }
    return { url: data.authUrl };
  } catch (e) {
    logErr('fetchQbAuthUrl failed', e);
    return { error: `Network error: ${e.message}` };
  }
}

// ── Message handler ──────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const handler = async () => {
    try {
      switch (msg.type) {
        case 'SIGNUP': {
          log('SIGNUP', { email: msg.email, company: msg.companyName });
          const data = await supabaseAuth('signup', {
            email: msg.email,
            password: msg.password,
            data: { company_name: msg.companyName || '' },
          });
          if (data.user) {
            log('SIGNUP success, auto-logging in');
            await resetAccountCaches();
            const loginData = await supabaseAuth('token?grant_type=password', {
              email: msg.email, password: msg.password,
            });
            await saveSession(loginData);
            await chrome.storage.local.remove('configCache');
            return { success: true, user: loginData.user, session: loginData };
          }
          return { success: true, needsConfirmation: true };
        }
        case 'LOGIN': {
          log('LOGIN', { email: msg.email });
          const data = await supabaseAuth('token?grant_type=password', {
            email: msg.email, password: msg.password,
          });
          await resetAccountCaches();
          await saveSession(data);
          await chrome.storage.local.remove('configCache');
          log('LOGIN success', { userId: data.user?.id });
          return { success: true, user: data.user, session: data };
        }
        case 'LOGOUT': {
          log('LOGOUT');
          await resetAccountCaches();
          await clearSessionAndNotify();
          // Tell open QB tabs to drop any Kyriq highlights/badges now, not on refresh.
          chrome.tabs.query({ url: 'https://*.intuit.com/*' }).then(tabs => {
            for (const tab of tabs) if (tab.id != null) chrome.tabs.sendMessage(tab.id, { type: 'KYRIQ_LOGGED_OUT' }).catch(() => {});
          }).catch(() => {});
          return { success: true };
        }
        case 'GET_SESSION': {
          const s = await getSession();
          log('GET_SESSION', { hasSession: !!s, userId: s?.user?.id });
          return { session: s };
        }
        case 'GET_CONFIG': {
          return await getConfig();
        }
        case 'REFRESH_CONFIG': {
          await chrome.storage.local.remove('configCache');
          const cfg = await getConfig();
          return { success: true, config: cfg };
        }
        case 'GET_QB_AUTH_URL': {
          const bootstrap = getBootstrapConfig();
          // /api/qbo/auth is a Next.js route — must use frontendUrl, not the Python backendUrl
          const qbAuthHost = (bootstrap.frontendUrl || bootstrap.backendUrl || '').replace(/\/$/, '');
          if (!qbAuthHost) return { error: 'Frontend URL not set' };
          const url = `${qbAuthHost}/api/qbo/auth?source=extension`;
          log('GET_QB_AUTH_URL', url);
          return { url };
        }
        case 'SIGN_OUT_INTUIT': {
          // Only after the person confirmed the notice in the side panel.
          try {
            const cookies = await chrome.cookies.getAll({ domain: 'intuit.com' });
            let removed = 0;
            for (const c of cookies) {
              const host = c.domain.replace(/^\./, '');
              const ok = await chrome.cookies.remove({ url: `https://${host}${c.path}`, name: c.name, storeId: c.storeId }).catch(() => null);
              if (ok) removed++;
            }
            log('SIGN_OUT_INTUIT', { removed, of: cookies.length });
            return { success: true, removed };
          } catch (e) {
            logErr('SIGN_OUT_INTUIT failed', e);
            return { error: e?.message || String(e) };
          }
        }
        case 'OPEN_QB_AUTH': {
          const s = await getSession();
          if (!s?.access_token) return { error: 'Not logged in. Please sign in first.' };
          const link = await fetchQbAuthUrl(s);
          if (link.error) return link;
          log('OPEN_QB_AUTH: opening Intuit OAuth page', link.url);
          await chrome.tabs.create({ url: link.url });
          return { success: true, url: link.url };
        }
        case 'QB_CONNECT_PAGE_ERROR': {
          // Intuit's own page: "Uh oh, there's a connection problem. Sorry, but
          // Kyriq didn't connect. Please try again later" (Michael, 30 Nov). It
          // never reaches Kyriq, so try once more with a fresh link in the same
          // tab; if that fails too, say so in the panel.
          const tabId = sender?.tab?.id;
          const s = await getSession();
          if (tabId && s?.access_token && Date.now() - _qbAuthRetryAt > 120000) {
            _qbAuthRetryAt = Date.now();
            const link = await fetchQbAuthUrl(s);
            if (link.url) {
              log('QB_CONNECT_PAGE_ERROR: retrying once with a fresh link');
              await chrome.tabs.update(tabId, { url: link.url });
              return { retried: true };
            }
          }
          logErr('QB_CONNECT_PAGE_ERROR: Intuit refused the connection');
          chrome.runtime.sendMessage({ type: 'QB_CONNECT_FAILED' }).catch(() => {});
          return { retried: false };
        }
        case 'GET_CONNECTIONS': {
          log('GET_CONNECTIONS');
          const s = await getSession();
          if (!s) return { connections: [] };
          let tenantId = null;
          try {
            tenantId = await getTenantId(s.user.id);
          } catch (profileErr) {
            logErr('GET_CONNECTIONS: getTenantId failed', profileErr);
            return { connections: [], error: 'Profile not found — ensure user_profiles row exists for this user' };
          }
          if (!tenantId) { log('GET_CONNECTIONS: no profile found'); return { connections: [] }; }
          try {
            const conns = await supabaseRequest(
              `qb_connections?tenant_id=eq.${tenantId}&select=id,realm_id,company_name,is_active,connected_at&order=connected_at.asc`
            );
            log('GET_CONNECTIONS result', { count: conns?.length || 0, tenantId });
            // country (migration 051) drives check/cheque; fetched apart so a
            // database without the column still lists connections.
            const countries = await supabaseRequest(
              `qb_connections?tenant_id=eq.${tenantId}&select=realm_id,country`
            ).catch(() => []);
            const byRealm = Object.fromEntries((countries || []).map(c => [c.realm_id, c.country]));
            return { connections: (conns || []).map(c => ({ ...c, country: byRealm[c.realm_id] || null })) };
          } catch (connErr) {
            logErr('GET_CONNECTIONS: Supabase qb_connections query failed', connErr);
            return { connections: [], error: connErr.message };
          }
        }
        // ── Usage meter (header) ────────────────────────────────────────
        // Reads the SAME endpoint the app's trial meter reads, so the number
        // in the panel and the number the processing gate enforces cannot
        // drift apart. Reports only; never gates anything here.
        case 'GET_USAGE': {
          const s = await getSession();
          if (!s?.access_token) return { error: 'Not logged in' };
          const bootstrap = getBootstrapConfig();
          const host = (bootstrap.frontendUrl || bootstrap.backendUrl || '').replace(/\/$/, '');
          if (!host) return { error: 'No frontend host configured' };
          try {
            const res = await fetch(`${host}/api/usage/trial-status`, {
              headers: { Authorization: `Bearer ${s.access_token}` },
            });
            if (!res.ok) return { error: `Usage fetch failed (${res.status})` };
            const usage = await res.json();
            log('GET_USAGE', { plan: usage?.plan, used: usage?.checksUsedThisPeriod });
            return { usage };
          } catch (e) {
            logErr('GET_USAGE failed', e);
            return { error: e.message };
          }
        }

        // ── Open QuickBooks on the company the user is working on ───────
        // Client list item 7: the user watches Kyriq clear each approved item,
        // so QB has to be open on the RIGHT company.
        //
        // The realm comes from getValidQBToken(), which reads
        // qb_connections.is_active server-side. Deliberately not from local
        // storage: a locally-held "active company" lets the panel and the
        // backend disagree about which books are being cleared.
        case 'OPEN_QB_COMPANY': {
          let realmId = null;
          try { ({ realmId } = await getValidQBToken()); } catch (e) {
            logErr('OPEN_QB_COMPANY: no valid QB token', e);
            return { success: false, error: 'No active QuickBooks connection' };
          }
          if (!realmId) return { success: false, error: 'No active QuickBooks connection' };

          const company = `company=${encodeURIComponent(realmId)}`;
          // qbo.intuit.com is canonical; app.qbo.intuit.com 301s to it, so
          // chrome.tabs.update lands on a stable URL.
          // /app/...?company= spins forever for an accountant login with many
          // companies (Michael, 19 Nov). Intuit's login deep link switches
          // company first, then opens the page.
          const page = msg.accountId ? `register?accountId=${encodeURIComponent(msg.accountId)}` : 'homepage';
          const targetUrl = `https://qbo.intuit.com/login?deeplinkcompanyid=${encodeURIComponent(realmId)}&pagereq=${encodeURIComponent(page)}`;
          try {
            // Reuse an Intuit tab rather than stacking up new ones, but only
            // if it is already on this realm — retargeting a tab that is open
            // on another company is exactly the confusion this case prevents.
            const tabs = await chrome.tabs.query({ url: ['https://qbo.intuit.com/*', 'https://app.qbo.intuit.com/*'] });
            const sameRealm = (tabs || []).find(t => t.url?.includes(`company=${realmId}`));
            if (sameRealm) {
              await chrome.tabs.update(sameRealm.id, { active: true, url: targetUrl });
              if (sameRealm.windowId) await chrome.windows.update(sameRealm.windowId, { focused: true });
              return { success: true, realmId, focused: true, tabId: sameRealm.id };
            }
            const tab = await chrome.tabs.create({ url: targetUrl });
            return { success: true, realmId, focused: false, tabId: tab.id };
          } catch (e) {
            logErr('OPEN_QB_COMPANY failed', e);
            return { success: false, error: e?.message || String(e) };
          }
        }

        case 'SWITCH_COMPANY': {
          const s = await getSession();
          if (!s) return { error: 'Not logged in' };
          if (!msg.realmId) return { error: 'realmId is required' };
          const tid = await getTenantId(s.user.id);
          log('SWITCH_COMPANY', { realmId: msg.realmId, tenantId: tid });
          try {
            // idx_qb_connections_one_active allows one active row per tenant, so
            // the others go off first (turning the target on first broke every
            // switch). If turning the target on then fails, put the old one back.
            const prev = await supabaseRequest(`qb_connections?tenant_id=eq.${tid}&is_active=eq.true&select=realm_id`).catch(() => []);
            await supabaseRequest(`qb_connections?tenant_id=eq.${tid}&realm_id=neq.${msg.realmId}`, {
              method: 'PATCH', body: JSON.stringify({ is_active: false }),
            });
            try {
              await supabaseRequest(`qb_connections?tenant_id=eq.${tid}&realm_id=eq.${msg.realmId}`, {
                method: 'PATCH', body: JSON.stringify({ is_active: true }),
              });
            } catch (e) {
              const back = prev?.[0]?.realm_id;
              if (back) await supabaseRequest(`qb_connections?tenant_id=eq.${tid}&realm_id=eq.${back}`, {
                method: 'PATCH', body: JSON.stringify({ is_active: true }),
              }).catch(() => {});
              throw e;
            }
            // Read back the active connection to confirm and return details
            const activeConns = await supabaseRequest(
              `qb_connections?tenant_id=eq.${tid}&realm_id=eq.${msg.realmId}&select=id,realm_id,company_name,is_active`
            ).catch(() => []);
            const activeConnection = activeConns?.[0] || null;
            log(`SWITCH_COMPANY: switched to realm ${msg.realmId}`, { confirmed: !!activeConnection });
            return { success: true, activeConnection };
          } catch (e) {
            logErr('SWITCH_COMPANY failed', e);
            return { error: e.message };
          }
        }
        case 'DISCONNECT_QB': {
          log('DISCONNECT_QB');
          const s = await getSession();
          if (!s) return { error: 'Not logged in' };
          try {
            // The app route revokes the grant and keeps qb_connections and the
            // legacy integrations row in step; a local is_active flip did neither,
            // so the next login showed QuickBooks connected again.
            const apiHost = (getBootstrapConfig().frontendUrl || '').replace(/\/$/, '');
            const post = (token) => fetch(`${apiHost}/api/qbo/disconnect`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
              body: JSON.stringify(msg.realmId ? { realmId: msg.realmId } : {}),
            });
            let res = await post(s.access_token);
            if (res.status === 401 && s.refresh_token) {
              // Stale access token: refresh once and retry.
              const refreshed = await supabaseAuth('token?grant_type=refresh_token', { refresh_token: s.refresh_token }).catch(() => null);
              if (refreshed?.access_token) { await saveSession(refreshed); res = await post(refreshed.access_token); }
            }
            const body = await res.json().catch(() => ({}));
            if (!res.ok) return { error: apiErrorText(body, `Disconnect failed (${res.status})`) };
            log('DISCONNECT_QB: disconnected', { realmId: msg.realmId || 'all' });
            return { success: true };
          } catch (e) {
            logErr('DISCONNECT_QB failed', e);
            return { error: e.message };
          }
        }
        case 'GET_DOCUMENTS': {
          log('GET_DOCUMENTS');
          const s = await getSession();
          if (!s?.access_token) return { documents: [] };
          const bootstrap = getBootstrapConfig();
          const backendUrl = bootstrap.backendUrl?.replace(/\/$/, '') || '';
          if (!backendUrl) return { documents: [] };
          try {
            const ctrl = new AbortController();
            const timeoutId = setTimeout(() => ctrl.abort(), 60000);
            let data;
            try {
              const res = await fetch(`${backendUrl}/api/jobs?limit=200&source=auto`, {
                headers: { Authorization: `Bearer ${s.access_token}` },
                signal: ctrl.signal,
              });
              if (!res.ok) throw new Error(`Backend /api/jobs returned ${res.status}`);
              data = await res.json();
            } finally {
              clearTimeout(timeoutId);
            }
            const docs = (data.jobs || []).map(j => ({
              id: j.id,
              job_id: j.job_id,
              pdf_name: j.pdf_name || 'Untitled',
              status: j.status,
              total_checks: j.total_checks || 0,
              total_pages: j.total_pages || 0,
              created_at: j.created_at,
            }));
            log('GET_DOCUMENTS result', { count: docs.length });
            return { documents: docs };
          } catch (e) {
            logErr('GET_DOCUMENTS failed', e);
            return { documents: [], error: e.message };
          }
        }
        case 'GET_CHECKS': {
          log('GET_CHECKS');
          const s = await getSession();
          if (!s?.access_token) return { checks: [] };
          const bootstrap = getBootstrapConfig();
          const backendUrl = bootstrap.backendUrl?.replace(/\/$/, '') || '';
          if (!backendUrl) return { checks: [] };
          // ponytail: still the full /api/jobs payload; a lighter summary route
          // would cut the 3MB, until then the 30s cache absorbs repeat calls.
          if (!msg.force && _swChecksCache && Date.now() - _swChecksAt < CHECKS_TTL) {
            log('GET_CHECKS: served from cache');
            return { checks: await scopeChecksToActiveRealm(_swChecksCache), cached: true };
          }
          try {
            // /api/jobs can take 5-30s on Railway cold starts and returns ~3MB.
            // Use an explicit 60s AbortController so the SW gets a real timeout
            // error rather than being killed mid-fetch with a generic "Failed to fetch".
            const ctrl = new AbortController();
            const timeoutId = setTimeout(() => ctrl.abort(), 60000);
            let data;
            try {
              const res = await fetch(`${backendUrl}/api/jobs?limit=200&source=auto`, {
                headers: { Authorization: `Bearer ${s.access_token}` },
                signal: ctrl.signal,
              });
              if (!res.ok) throw new Error(`Backend /api/jobs returned ${res.status}`);
              data = await res.json();
            } finally {
              clearTimeout(timeoutId);
            }
            const checks = [];
            for (const job of (data.jobs || [])) {
              // Backend returns 'checks' (parsed array), not 'checks_data' (raw JSON string)
              const checksData = Array.isArray(job.checks)
                ? job.checks
                : (typeof job.checks_data === 'string'
                  ? JSON.parse(job.checks_data || '[]')
                  : (job.checks_data || []));
              for (const c of checksData) {
                const ext = c.extraction || {};
                const rawAmt = safeStr(ext.amount) || '0';
                checks.push({
                  id: c.check_id,
                  job_id: job.job_id,
                  check_number: safeStr(ext.checkNumber),
                  amount: parseFloat(rawAmt.replace(/[^0-9.]/g, '')) || null,
                  payee: safeStr(ext.payee),
                  check_date: safeStr(ext.checkDate),
                  bank_name: safeStr(ext.bankName),
                  memo: safeStr(ext.memo),
                  account_number: safeStr(ext.accountNumber),
                  routing_number: safeStr(ext.routingNumber),
                  image_url: c.image_url || null,
                  status: c.status || 'pending_review',
                  source_file: job.pdf_name,
                  page_number: c.page_number || null,
                });
              }
            }
            // Cross-reference the `checks` table to pick up terminal statuses set by
            // the web app (approve/reject) that aren't reflected in check_jobs.checks_data yet.
            // This makes extension matches respect web-app approvals without a full re-sync.
            if (checks.length) {
              try {
                const checkIdList = checks.map(c => c.id).filter(Boolean).join(',');
                const terminalRows = await supabaseRequest(
                  `checks?select=job_id,check_id,status&check_id=in.(${checkIdList})&status=in.(approved,rejected,exported)`
                );
                if (terminalRows?.length) {
                  // check_id restarts at check_0001 in every job: key on job + cheque.
                  const overrideMap = {};
                  for (const row of terminalRows) {
                    if (row.check_id && row.status) overrideMap[`${row.job_id}|${row.check_id}`] = row.status;
                  }
                  for (const c of checks) {
                    const s = overrideMap[`${c.job_id}|${c.id}`];
                    if (s) c.status = s;
                  }
                }
              } catch (_) {
                // Non-critical — checks_data status is still a reasonable fallback
              }
            }

            log('GET_CHECKS result', { count: checks.length });
            _swChecksCache = checks;
            _swChecksAt = Date.now();
            chrome.storage.local.set({ kyriqChecksCache: checks }).catch(() => {});
            return { checks: await scopeChecksToActiveRealm(checks) };
          } catch (e) {
            logErr('GET_CHECKS failed', e);
            return { checks: [], error: e.message };
          }
        }
        case 'GET_HISTORY': {
          log('GET_HISTORY');
          const s = await getSession();
          if (!s) return { history: [] };
          const tenantId = await getTenantId(s.user.id).catch(() => null);
          if (!tenantId) return { history: [] };
          // Only select columns that exist in the live checks schema
          // job_id and source_file are NOT in the live checks table
          const hist = await supabaseRequest(
            `checks?tenant_id=eq.${tenantId}&status=eq.approved&select=id,check_number,amount,payee,check_date,status,realm_id&order=updated_at.desc&limit=50`
          ).catch(() => []);
          log('GET_HISTORY result', { count: hist?.length || 0 });
          return { history: hist || [] };
        }
        case 'GET_QB_ACCOUNTS': {
          log('GET_QB_ACCOUNTS');
          const s = await getSession();
          if (!s) return { accounts: [] };
          const bootstrap = getBootstrapConfig();
          const accounts = []; // [{id, name}]
          const seenIds = new Set();
          const seenNames = new Set();
          // Try QB API first (live accounts list — gives us {Id, Name})
          try {
            const { token, realmId } = await getValidQBToken();
            const qbRes = await fetch(
              `https://quickbooks.api.intuit.com/v3/company/${realmId}/query?query=${encodeURIComponent("SELECT * FROM Account WHERE AccountType IN ('Bank', 'Credit Card') MAXRESULTS 1000")}&minorversion=73`,
              { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } }
            );
            if (qbRes.ok) {
              const qbData = await qbRes.json();
              (qbData?.QueryResponse?.Account || []).forEach(a => {
                if (!a?.Name) return;
                const id = a.Id ? String(a.Id) : null;
                if (id && seenIds.has(id)) return;
                if (id) seenIds.add(id);
                seenNames.add(a.Name);
                accounts.push({ id, name: a.Name });
              });
              log('GET_QB_ACCOUNTS: QB API ok', { count: accounts.length });
            }
          } catch (qbErr) {
            log('GET_QB_ACCOUNTS: QB API unavailable, using transaction data fallback', qbErr.message);
          }
          // Fallback: derive from already-synced qb_entries (id unknown — name only)
          if (accounts.length === 0) {
            try {
              const tenantId = await getTenantId(s.user.id).catch(() => null);
              const filter = tenantId ? `tenant_id=eq.${tenantId}&` : '';
              const entries = await supabaseRequest(
                `qb_entries?${filter}select=account&order=date.desc&limit=500`
              ).catch(() => []);
              (entries || []).forEach(e => {
                if (e.account && !seenNames.has(e.account)) {
                  seenNames.add(e.account);
                  accounts.push({ id: null, name: e.account });
                }
              });
              log('GET_QB_ACCOUNTS: fallback from qb_entries', { count: accounts.length, tenantId });
            } catch (_) {}
          }
          accounts.sort((a, b) => a.name.localeCompare(b.name));
          return { accounts };
        }
        case 'DELETE_DOCUMENT': {
          log('DELETE_DOCUMENT', { jobId: msg.jobId });
          const s = await getSession();
          if (!s?.access_token) return { error: 'Not logged in' };
          const bootstrap = getBootstrapConfig();
          const frontendUrl = (bootstrap.frontendUrl || bootstrap.backendUrl || '').replace(/\/$/, '');
          if (!frontendUrl || !msg.jobId) return { error: 'Missing frontendUrl or jobId' };
          try {
            const res = await fetch(`${frontendUrl}/api/jobs/${msg.jobId}`, {
              method: 'DELETE',
              headers: { Authorization: `Bearer ${s.access_token}` },
            });
            if (!res.ok) {
              const errData = await res.json().catch(() => ({}));
              return { error: errData.error || `Delete failed (${res.status})` };
            }
            // The cached cheque list still holds the deleted document's cheques.
            _swChecksCache = null;
            _swChecksAt = 0;
            await chrome.storage.local.remove('kyriqChecksCache').catch(() => {});
            // Release QB cheques this document's cheques held, so a surviving
            // copy elsewhere can be approved (see the APPROVE_AND_CLEAR guard).
            try {
              const { kyriqApproved } = await chrome.storage.local.get('kyriqApproved');
              let changed = false;
              for (const e of Object.values(kyriqApproved || {})) {
                if (String(e?.check_id || '').startsWith(`${msg.jobId}:`)) { e.check_id = null; changed = true; }
              }
              if (changed) await chrome.storage.local.set({ kyriqApproved });
            } catch (e) { logErr('DELETE_DOCUMENT: approval holder cleanup failed', e); }
            log('DELETE_DOCUMENT success', { jobId: msg.jobId });
            return { success: true };
          } catch (e) {
            logErr('DELETE_DOCUMENT failed', e);
            return { error: e.message };
          }
        }
        case 'GET_QB_TXNS': {
          log('GET_QB_TXNS');
          const s = await getSession();
          // Return richer status so the sidepanel can distinguish:
          //   not_authed       → "Sign in to Kyriq to load QB data"
          //   no_tenant        → "Profile has no tenant — contact admin"
          //   fetch_failed     → "Could not reach Supabase — try Refresh"
          //   empty            → "No QB transactions yet — click Sync"
          //   ok               → render the list
          if (!s) return { txns: [], status: 'not_authed' };
          const tenantIdQb = await getTenantId(s.user.id).catch(() => null);
          if (!tenantIdQb) {
            log('GET_QB_TXNS: no tenant_id for user');
            return { txns: [], status: 'no_tenant' };
          }
          // One 1,000-row page per message: the side panel asks for the next
          // offset until done, so no single message carries a whole company
          // and there is no row ceiling (the old loop stopped at 20,000).
          const offset = Math.max(0, Number(msg.offset) || 0);
          let entries = [];
          try {
            entries = await supabaseRequest(`qb_entries?tenant_id=eq.${tenantIdQb}${await activeRealmFilter(tenantIdQb)}&select=id,intuit_id,check_number,date,amount,payee,account,memo,qb_source,qb_type&order=date.desc,id.asc&limit=1000&offset=${offset}`) || [];
          } catch (fetchErr) {
            logErr('GET_QB_TXNS: supabase fetch failed', fetchErr);
            return { txns: [], status: 'fetch_failed', error: fetchErr?.message || 'fetch failed' };
          }
          const txns = (entries || []).map(e => ({
            id: e.id,
            txn_id: e.id,
            intuit_id: e.intuit_id || String(e.id).split('-').slice(1).join('-') || null,
            txn_type: e.qb_type || e.qb_source || 'Entry',
            qb_source: e.qb_source || null,
            txn_date: e.date,
            payee: e.payee,
            amount: e.amount,
            memo: e.memo,
            doc_number: e.check_number,
            account: e.account,
          }));
          log('GET_QB_TXNS page', { offset, count: txns.length, tenantId: tenantIdQb });
          return { txns, done: txns.length < 1000, status: (txns.length || offset) ? 'ok' : 'empty', tenantId: tenantIdQb };
        }
        case 'SAVE_QB_TXN': {
          log('SAVE_QB_TXN', { txnId: msg.txnId, txnType: msg.txnType, fields: msg.fields });
          const s = await getSession();
          if (!s?.access_token) return { error: 'Not logged in' };
          try {
            const tenantId = await getTenantId(s.user.id).catch(() => null);
            if (!tenantId) return { error: 'No tenant_id' };

            const cacheId = msg.txnId || msg.qbTxn?.id;
            const txnType = msg.txnType || msg.qbTxn?.txn_type;
            // intuit_id from the full qbTxn object; txn_id is "{type}-{intuitId}" as a last resort.
            let qbIntuitId = msg.qbTxn?.intuit_id || msg.qbIntuitId || null;
            const txnIdStr = msg.qbTxn?.txn_id ? String(msg.qbTxn.txn_id) : '';
            if (!qbIntuitId && txnIdStr.includes('-')) qbIntuitId = txnIdStr.split('-').slice(1).join('-') || null;
            if (!txnType || !qbIntuitId) {
              return { error: 'This match has no QuickBooks transaction id. Run Sync, then edit again.' };
            }

            // 1. QuickBooks first. Nothing is saved in Kyriq unless QuickBooks accepts the change.
            try {
              const readData = await qbApiRequest(`${txnType.toLowerCase()}/${qbIntuitId}?minorversion=73`);
              const entity = readData[txnType] || readData[Object.keys(readData)[0]];
              if (!entity) return { error: `QuickBooks ${txnType} ${qbIntuitId} not found` };
              const updates = {};
              if (msg.fields.txn_date) updates.TxnDate = msg.fields.txn_date;
              if (msg.fields.doc_number) updates.DocNumber = msg.fields.doc_number;

              const amount = msg.fields.amount != null ? Number(msg.fields.amount) : null;
              if (amount != null && Math.abs(amount - Number(entity.TotalAmt || 0)) >= 0.005) {
                if (txnType === 'BillPayment') {
                  return { error: 'QuickBooks does not allow changing a bill payment amount. Adjust the bill, then re-pay it.' };
                }
                // QuickBooks derives TotalAmt from the lines: scale each line, then fix rounding on the last
                // (same rule as frontend/pages/api/qbo/update-transaction.ts).
                const lines = Array.isArray(entity.Line) ? entity.Line : [];
                const current = Number(entity.TotalAmt) || lines.reduce((s, l) => s + (Number(l.Amount) || 0), 0);
                if (!lines.length || current <= 0) return { error: 'This QuickBooks transaction has no line amounts to change.' };
                const ratio = amount / current;
                updates.Line = lines.map(l => (l.Amount != null && !isNaN(Number(l.Amount)))
                  ? { ...l, Amount: Number((Number(l.Amount) * ratio).toFixed(2)) } : { ...l });
                const drift = +(amount - updates.Line.reduce((s, l) => s + (Number(l.Amount) || 0), 0)).toFixed(2);
                if (Math.abs(drift) >= 0.01) {
                  const last = updates.Line[updates.Line.length - 1];
                  last.Amount = Number(((Number(last.Amount) || 0) + drift).toFixed(2));
                }
                updates.TotalAmt = amount;
              }

              const payee = (msg.fields.payee || '').trim();
              const currentPayee = (entity.EntityRef || entity.VendorRef || {}).name || '';
              if (payee && payee.toLowerCase() !== currentPayee.toLowerCase()) {
                if (txnType === 'BillPayment') {
                  return { error: 'QuickBooks does not allow changing the vendor on a bill payment.' };
                }
                const q = `SELECT Id, DisplayName FROM Vendor WHERE DisplayName = '${payee.replace(/'/g, "\\'")}'`;
                const found = await qbApiRequest(`query?query=${encodeURIComponent(q)}&minorversion=73`);
                const vendor = found?.QueryResponse?.Vendor?.[0];
                if (!vendor) return { error: `No QuickBooks vendor named "${payee}". Add the vendor in QuickBooks or pick the exact name.` };
                updates.EntityRef = { value: vendor.Id, name: vendor.DisplayName };
              }

              if (Object.keys(updates).length > 0) {
                updates.PrivateNote = `[Kyriq edit] ${new Date().toISOString().slice(0, 10)}\n${entity.PrivateNote || ''}`.trim().slice(0, 4000);
                // Sparse update: only send Id + SyncToken + changed fields.
                // Sending the full entity ({ ...entity, ...updates }) triggers QB error 6070
                // ("Operation fileimport not supported") when the entity has AttachableRef,
                // RecurDataRef, or Line[].LinkedTxn — fields QB won't accept in write ops.
                await qbApiRequest(`${txnType.toLowerCase()}?minorversion=73`, 'POST', {
                  Id: entity.Id,
                  SyncToken: entity.SyncToken,
                  sparse: true,
                  ...qbRequiredExtras(txnType, entity),
                  ...updates,
                });
                log('SAVE_QB_TXN: QB entity updated', { txnType, qbIntuitId, fields: Object.keys(updates) });
              }
            } catch (qbErr) {
              logErr('SAVE_QB_TXN: QB update failed, nothing saved', qbErr);
              return { error: `QuickBooks rejected the change: ${qbErr.message}`, qbRaw: qbErr.qbRaw || null, qbStatus: qbErr.qbStatus || null };
            }

            // 2. Kyriq caches, only after QuickBooks accepted (qb_entries is the canonical table)
            if (cacheId) {
              await supabaseRequest(
                `qb_entries?id=eq.${encodeURIComponent(cacheId)}&tenant_id=eq.${tenantId}`,
                { method: 'PATCH', body: JSON.stringify({ ...msg.fields, synced_at: new Date().toISOString() }) }
              ).catch(e => logErr('SAVE_QB_TXN: local cache update skipped', e));
            }
            {

              // 3. Mirror edits to qb_transactions so the web app MatchRow reflects changes
              //    without needing a full QB re-sync. txn_id format: "{type}-{intuitId}"
              const qbTxnRowId = `${txnType.toLowerCase()}-${qbIntuitId}`;
              const qbTxnPatch = {};
              if (msg.fields.txn_date)       qbTxnPatch.txn_date   = msg.fields.txn_date;
              if (msg.fields.doc_number)     qbTxnPatch.doc_number = msg.fields.doc_number;
              if (msg.fields.amount != null) qbTxnPatch.amount     = msg.fields.amount;
              if (msg.fields.payee)          qbTxnPatch.payee      = msg.fields.payee;
              if (Object.keys(qbTxnPatch).length) {
                await supabaseRequest(
                  `qb_transactions?txn_id=eq.${encodeURIComponent(qbTxnRowId)}&tenant_id=eq.${tenantId}`,
                  { method: 'PATCH', body: JSON.stringify(qbTxnPatch) }
                ).catch(e => logErr('SAVE_QB_TXN: qb_transactions mirror skipped', e));
              }
            }

            return { success: true };
          } catch (e) {
            logErr('SAVE_QB_TXN failed', e);
            return { error: e.message };
          }
        }
        case 'UPDATE_CHECK_FIELDS': {
          log('UPDATE_CHECK_FIELDS', { checkId: msg.checkId, fields: msg.fields });
          const s = await getSession();
          if (!s?.access_token) return { error: 'Not logged in' };
          const bootstrap = getBootstrapConfig();
          // /api/jobs/... routes are in Next.js (frontendUrl), NOT the Python backendUrl
          const fieldsHost = (bootstrap.frontendUrl || bootstrap.backendUrl || '').replace(/\/$/, '');
          try {
            if (fieldsHost && msg.jobId) {
              const res = await fetch(`${fieldsHost}/api/jobs/${msg.jobId}/checks/${msg.checkId}/fields`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${s.access_token}` },
                body: JSON.stringify(msg.fields),
              });
              if (res.ok) return { success: true };
              const body = await res.json().catch(() => ({}));
              return { error: body.error || `Save failed (${res.status})` };
            }
            // check_0182-style IDs live in jobs.checks_data JSON, NOT in checks table (UUID PK)
            logErr('UPDATE_CHECK_FIELDS: jobId missing, cannot update job check', { checkId: msg.checkId });
            return { error: 'This cheque has no job id, so it could not be saved. Refresh and try again.' };
          } catch (e) {
            logErr('UPDATE_CHECK_FIELDS failed', e);
            return { error: e.message };
          }
        }
        case 'UPDATE_CHECK_STATUS': {
          // Updates a check's status (approve/reject) via the Next.js job endpoint
          // Falls back to direct Supabase PATCH on checks.check_id if route unavailable
          log('UPDATE_CHECK_STATUS', { checkId: msg.checkId, status: msg.status });
          const s = await getSession();
          if (!s?.access_token) return { error: 'Not logged in' };

          // Patch in-memory cache AND persist to chrome.storage so subsequent RUN_MATCHING
          // calls survive SW idle eviction (MV3 reloads _swChecksCache from kyriqChecksCache).
          if (_swChecksCache && msg.checkId && msg.status) {
            const cached = findCachedCheck(msg.checkId, msg.jobId);
            if (cached) {
              cached.status = msg.status;
              chrome.storage.local.set({ kyriqChecksCache: _swChecksCache }).catch(() => {});
            }
          }

          const bootstrap = getBootstrapConfig();
          // /api/jobs/... routes are in Next.js (frontendUrl), NOT the Python backendUrl
          const statusHost = (bootstrap.frontendUrl || bootstrap.backendUrl || '').replace(/\/$/, '');
          try {
            // Try Next.js route first (operates on jobs.checks_data JSON)
            if (statusHost && msg.jobId) {
              const res = await fetch(`${statusHost}/api/jobs/${msg.jobId}/checks/${msg.checkId}/status`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${s.access_token}` },
                body: JSON.stringify({ status: msg.status }),
              });
              if (res.ok) return { success: true };
              const body = await res.json().catch(() => ({}));
              return { error: body.error || `Status change failed (${res.status})` };
            }
            // check_0182-style IDs live in jobs.checks_data JSON, NOT in checks table (UUID PK)
            logErr('UPDATE_CHECK_STATUS: jobId missing, cannot update job check', { checkId: msg.checkId, status: msg.status });
            return { error: 'This cheque has no job id, so its status could not be saved. Refresh and try again.' };
          } catch (e) {
            logErr('UPDATE_CHECK_STATUS failed', e);
            return { error: e.message };
          }
        }
        case 'UPLOAD_DOCUMENT': {
          log('UPLOAD_DOCUMENT', { name: msg.fileName, size: msg.fileSize });
          const s = await getSession();
          if (!s?.access_token) return { error: 'Not logged in' };
          const bootstrap = getBootstrapConfig();
          const backendUrl = bootstrap.backendUrl?.replace(/\/$/, '') || '';
          if (!backendUrl) return { error: 'Backend URL not configured' };
          try {
            // Reconstruct file from base64
            const bytes = Uint8Array.from(atob(msg.fileBase64), c => c.charCodeAt(0));
            const blob = new Blob([bytes], { type: 'application/pdf' });
            const form = new FormData();
            form.append('file', blob, msg.fileName || 'document.pdf');
            const qs = msg.confirmReupload ? '?confirm_reupload=true' : '';
            const res = await fetch(`${backendUrl}/api/upload-analyze${qs}`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${s.access_token}` },
              body: form,
            });
            const data = await res.json();
            // 409 = same file uploaded before; the backend explains it in `message`.
            if (!res.ok) return { error: apiErrorText(data, `Upload failed (${res.status})`), blocked: res.status === 402, blockReason: data.detail?.reason || data.reason || null, duplicate: !!data.duplicate, previousUploadedAt: data.previous_last_uploaded_at || data.previous_uploaded_at || null, previousJobId: data.previous_job_id || null };
            log('UPLOAD_DOCUMENT success', { job_id: data.job_id });
            try {
              const { realm_id: uploadRealm } = await getActiveConnection();
              if (uploadRealm && data.job_id) {
                await supabaseRequest(`check_jobs?job_id=eq.${encodeURIComponent(data.job_id)}`, {
                  method: 'PATCH', body: JSON.stringify({ realm_id: uploadRealm }),
                });
              }
            } catch (tagErr) { logErr('UPLOAD_DOCUMENT: could not tag the company', tagErr); }
            return { success: true, job_id: data.job_id, job: data };
          } catch (e) {
            logErr('UPLOAD_DOCUMENT failed', e);
            return { error: e.message };
          }
        }
        case 'POLL_JOB': {
          const bootstrap = getBootstrapConfig();
          const backendUrl = bootstrap.backendUrl?.replace(/\/$/, '') || '';
          if (!backendUrl || !msg.jobId) return { error: 'Missing backendUrl or jobId' };
          try {
            const pollSession = await getSession();
            const pollHeaders = pollSession?.access_token ? { Authorization: `Bearer ${pollSession.access_token}` } : {};
            let res = await fetch(`${backendUrl}/api/jobs/${msg.jobId}?source=auto`, { headers: pollHeaders });
            let data = await res.json().catch(() => ({}));
            if (!res.ok || !data?.status) {
              res = await fetch(`${backendUrl}/api/jobs/${msg.jobId}?source=db`, { headers: pollHeaders });
              data = await res.json().catch(() => ({}));
            }
            if (!res.ok || !data?.status) {
              return { error: data?.detail || data?.error || `Job lookup failed (${res.status})`, notFound: res.status === 404 };
            }
            return { success: true, job: data };
          } catch (e) {
            logErr('POLL_JOB failed', e);
            return { error: e.message };
          }
        }
        case 'START_EXTRACTION': {
          log('START_EXTRACTION', { jobId: msg.jobId, methods: msg.methods });
          const bootstrap = getBootstrapConfig();
          const backendUrl = bootstrap.backendUrl?.replace(/\/$/, '') || '';
          if (!backendUrl) return { error: 'Backend URL not configured' };
          try {
            const extSession = await getSession();
            const extHeaders = { 'Content-Type': 'application/json' };
            if (extSession?.access_token) extHeaders['Authorization'] = `Bearer ${extSession.access_token}`;
            const res = await fetch(`${backendUrl}/api/start-extraction`, {
              method: 'POST',
              headers: extHeaders,
              body: JSON.stringify({
                job_id: msg.jobId,
                methods: msg.methods || ['hybrid'],
                force: true,
              }),
            });
            const data = await res.json();
            if (!res.ok) return { error: data.detail || data.error || `Extraction failed (${res.status})` };
            log('START_EXTRACTION success', { job_id: msg.jobId });
            return { success: true, job: data };
          } catch (e) {
            logErr('START_EXTRACTION failed', e);
            return { error: e.message };
          }
        }
        case 'PULL_QB_TXNS': {
          log('PULL_QB_TXNS start');
          try {
            const { txns: pullTxns, partialErrors } = await pullQBTransactions();
            log('PULL_QB_TXNS done', { count: pullTxns.length, partialErrors });
            return { success: true, count: pullTxns.length, partialErrors: partialErrors || [] };
          } catch (pullErr) {
            if (pullErr.message === 'QB_RECONNECT_NEEDED') {
              logErr('PULL_QB_TXNS: QB authorization expired — reconnect required', pullErr);
              return { error: 'QuickBooks authorization has expired. Please reconnect.', reconnectNeeded: true };
            }
            if (pullErr.message === 'QB_ENDPOINT_NOT_DEPLOYED') {
              logErr('PULL_QB_TXNS: refresh-token endpoint not found on kyriq.com — frontend needs to be deployed', pullErr);
              return { error: 'Token refresh endpoint not found on kyriq.com. Please deploy the latest frontend build.', endpointMissing: true };
            }
            throw pullErr;
          }
        }
        case 'UNTAGGED_UPLOADS':
        case 'ASSIGN_UNTAGGED_UPLOADS': {
          // Count / assign uploads that have no QuickBooks company (web route
          // /api/jobs/assign-company does the tenant-checked write).
          const s = await getSession();
          if (!s?.access_token) return { error: 'Not logged in' };
          const assign = msg.type === 'ASSIGN_UNTAGGED_UPLOADS';
          try {
            const res = await fetch(`${BOOTSTRAP_CONFIG.frontendUrl}/api/jobs/assign-company`, {
              method: assign ? 'POST' : 'GET',
              headers: { Authorization: `Bearer ${s.access_token}` },
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) return { error: data.error || `Request failed (${res.status})` };
            if (assign) _swChecksCache = null; // next load re-reads the now-tagged uploads
            return { success: true, ...data };
          } catch (e) {
            return { error: e.message };
          }
        }
        case 'RUN_MATCHING': {
          const checksToMatch = await scopeChecksToActiveRealm((_swChecksCache?.length ? _swChecksCache : msg.checks) || []);
          log('RUN_MATCHING', { checksCount: checksToMatch.length, fromCache: !msg.checks });
          const matches = await runFullMatch(checksToMatch);
          log('RUN_MATCHING done', { matchCount: matches?.length });
          return { success: true, matches };
        }
        case 'FIX_DISCREPANCY': {
          const { refNo, corrections } = msg;
          if (!refNo || !corrections || Object.keys(corrections).length === 0) {
            return { error: 'No reference number or corrections provided' };
          }
          const fixTabs = await chrome.tabs.query({
            url: ['*://*.intuit.com/*', '*://*.qbo.intuit.com/*'],
          });
          if (!fixTabs.length) {
            return { error: 'Open QuickBooks → Reconcile in a tab, then click Fix again.' };
          }
          let lastResult = null;
          for (const t of fixTabs) {
            try {
              const r = await chrome.tabs.sendMessage(t.id, {
                type: 'KYRIQ_FIX_DISCREPANCY',
                realmId: (await getActiveConnection().catch(() => null))?.realm_id || null,
                refNo,
                corrections,
              });
              if (r) {
                lastResult = r;
                if (r.status === 'saved' || r.status === 'saved_unverified') break;
              }
            } catch (_) { /* tab has no content script — skip */ }
          }
          return { result: lastResult || { status: 'no_qb_tab' } };
        }
        case 'APPROVE_AND_CLEAR': {
          const { qbTxn } = msg;
          if (!qbTxn) return { success: false, error: 'No QB transaction provided' };

          const txnType = qbTxn.txn_type;
          // Prefer the stored intuit_id (added in migration 022); fall back to parsing txn_id
          let qbIntuitId = qbTxn.intuit_id || null;
          if (!qbIntuitId && qbTxn.txn_id) {
            const parts = String(qbTxn.txn_id).split('-');
            qbIntuitId = parts.slice(1).join('-') || null;
          }

          if (!txnType || !qbIntuitId) {
            log('APPROVE_AND_CLEAR: missing QB identifiers — marking approved locally only');
            // Still persist approval to DB and notify UI even without QB link
            let persistR = { ok: true }; // no checkId = nothing to persist = not a failure
            if (msg.checkId) {
              const s0 = await getSession();
              if (!s0?.access_token) {
                persistR = { ok: false, reason: 'no_session' };
              } else {
                const bs0 = getBootstrapConfig();
                const h0 = (bs0.frontendUrl || bs0.backendUrl || '').replace(/\/$/, '');
                if (h0 && msg.jobId) {
                  persistR = await fetchWithRetry(`${h0}/api/jobs/${msg.jobId}/checks/${msg.checkId}/status`, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${s0.access_token}` },
                    body: JSON.stringify({ status: 'approved' }),
                  }).then(r => ({ ok: r.ok, status: r.status })).catch(e => ({ ok: false, reason: e?.message }));
                  if (!persistR.ok) {
                    logErr(`APPROVE_AND_CLEAR: PATCH ${persistR.status} — approval NOT persisted (no QB link)`, { checkId: msg.checkId, jobId: msg.jobId });
                  }
                }
              }
            }
            chrome.runtime.sendMessage({ type: 'CHECK_UPDATED', checkId: msg.checkId, jobId: msg.jobId, status: 'approved', cleared: false }).catch(() => {});
            return { success: persistR.ok, cleared: false, persisted: persistR.ok, persistError: persistR.ok ? null : (persistR.reason || persistR.status || null), warning: 'QB transaction not linked — approved in Kyriq only' };
          }

          // One QuickBooks cheque clears one bank item. A second Kyriq cheque
          // approving the same QB transaction is a duplicate the user must resolve.
          if (msg.checkId) {
            const { kyriqApproved } = await chrome.storage.local.get('kyriqApproved').catch(() => ({}));
            const holder = kyriqApproved?.[String(qbIntuitId)]?.check_id;
            if (holder && holder !== `${msg.jobId}:${msg.checkId}`) {
              return { success: false, error: `QuickBooks cheque #${qbTxn.doc_number || qbIntuitId} is already approved against another Kyriq cheque. Review the duplicate before approving.` };
            }
          }

          // Save approval status via Next.js status route (handles jobs.checks_data JSON)
          const saveCheckApproval = async (checkId, jobId) => {
            if (!checkId) return { ok: false, reason: 'no_check_id' };

            // Patch the in-memory cache AND persist to chrome.storage so the
            // approval survives service-worker idle eviction (MV3 unloads after ~30s,
            // then reloads _swChecksCache from kyriqChecksCache — if we don't write
            // back, we lose the approval and the row reappears as pending).
            if (_swChecksCache) {
              const cached = findCachedCheck(checkId, msg.jobId);
              if (cached) {
                cached.status = 'approved';
                chrome.storage.local.set({ kyriqChecksCache: _swChecksCache }).catch(() => {});
              }
            }

            const s2 = await getSession();
            if (!s2?.access_token) return { ok: false, reason: 'no_session' };
            const bootstrap2 = getBootstrapConfig();
            const approvalHost = (bootstrap2.frontendUrl || bootstrap2.backendUrl || '').replace(/\/$/, '');
            if (!approvalHost || !jobId) {
              logErr('APPROVE_AND_CLEAR: jobId/host missing, approval not persisted', { checkId, jobId, approvalHost });
              return { ok: false, reason: 'missing_job_or_host' };
            }
            try {
              const res = await fetchWithRetry(`${approvalHost}/api/jobs/${jobId}/checks/${checkId}/status`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${s2.access_token}` },
                body: JSON.stringify({ status: 'approved' }),
              });
              if (!res.ok) {
                const txt = await res.text().catch(() => '');
                logErr(`APPROVE_AND_CLEAR: PATCH ${res.status} — approval NOT persisted`, { checkId, jobId, body: txt.slice(0, 300) });
                return { ok: false, reason: `patch_${res.status}`, detail: txt.slice(0, 300) };
              }
              return { ok: true };
            } catch (dbErr) {
              logErr('APPROVE_AND_CLEAR: status route failed', dbErr);
              return { ok: false, reason: 'fetch_failed', detail: dbErr?.message || String(dbErr) };
            }
          };

          // Skip QB API entirely for file-import entries — they have no Intuit record to update
          const isFileImport = (qbTxn.qb_type === 'FileImport' || qbTxn.txn_type === 'FileImport' || qbTxn.qb_source === 'qbo_file_upload');
          if (isFileImport) {
            const persistResult = await saveCheckApproval(msg.checkId, msg.jobId);
            chrome.runtime.sendMessage({ type: 'CHECK_UPDATED', checkId: msg.checkId, jobId: msg.jobId, status: 'approved', cleared: false }).catch(() => {});
            return { success: persistResult?.ok === true, cleared: false, persisted: persistResult?.ok === true, persistError: persistResult?.ok ? null : (persistResult?.reason || null), warning: 'File import entry — approval saved in Kyriq. No QB Online update needed.' };
          }

          // BankTransaction (pending bank feed item) — create a Purchase in QB to confirm/categorize it.
          // The newly-created Purchase is NOT yet cleared in QB; it must be ticked via the overlay
          // on /app/reconcile (same as any other Purchase). Push its new intuit_id onto kyriqApproved
          // so the overlay picks it up.
          const isBankFeed = txnType === 'BankTransaction';
          if (isBankFeed) {
            try {
              const bankAmt = parseFloat(qbTxn.amount) || 0;
              const refs = await resolveQbAccountRefs(qbTxn.account);
              if (!refs.bank || !refs.expense) throw new Error(`This QuickBooks company has no ${!refs.bank ? 'Bank' : 'Expense'} account. Add one in QuickBooks, then retry.`);
              const purchasePayload = {
                PaymentType: 'Check',
                AccountRef: refs.bank,
                TxnDate: qbTxn.txn_date,
                DocNumber: qbTxn.doc_number || '',
                TotalAmt: bankAmt,
                Line: [{
                  DetailType: 'AccountBasedExpenseLineDetail',
                  Amount: bankAmt,
                  AccountBasedExpenseLineDetail: {
                    AccountRef: refs.expense,
                  },
                }],
              };
              const created = await qbApiRequest('purchase?minorversion=73', 'POST', purchasePayload);
              const newPurchase = created?.Purchase || created?.[Object.keys(created)[0]] || {};
              const newIntuitId = newPurchase.Id || null;
              log(`APPROVE_AND_CLEAR: created Purchase from BankTransaction -> new intuit_id=${newIntuitId}`);

              // Queue the new Purchase for the Reconcile overlay to auto-tick.
              try {
                const stored = await chrome.storage.local.get('kyriqApproved');
                const map = stored.kyriqApproved || {};
                if (newIntuitId) {
                  map[String(newIntuitId)] = {
                    intuit_id: String(newIntuitId),
                    txn_type: 'Purchase',
                    doc_number: qbTxn.doc_number || null,
                    amount: bankAmt,
                    payee: qbTxn.payee || null,
                    txn_date: qbTxn.txn_date || null,
                    account: qbTxn.account || null,
                    approved_at: new Date().toISOString(),
                    source: 'bank_feed_to_purchase',
                  };
                  await chrome.storage.local.set({ kyriqApproved: map });
                }
              } catch (storeErr) {
                logErr('APPROVE_AND_CLEAR: failed to queue new Purchase for overlay', storeErr);
              }

              const persistResult = await saveCheckApproval(msg.checkId, msg.jobId);
              chrome.runtime.sendMessage({ type: 'CHECK_UPDATED', checkId: msg.checkId, jobId: msg.jobId, status: 'approved', cleared: false, qbStatus: 'queued_for_reconcile' }).catch(() => {});
              return {
                success: persistResult?.ok === true,
                cleared: false,
                qbStatus: 'queued_for_reconcile',
                txnType: 'Purchase',
                newIntuitId,
                persisted: persistResult?.ok === true,
                persistError: persistResult?.ok ? null : (persistResult?.reason || null),
                warning: 'Bank feed item converted to a Purchase in QB. Open QB Reconcile and click "Auto-Clear Kyriq Approved" to tick the C.',
              };
            } catch (e) {
              logErr('APPROVE_AND_CLEAR: BankTransaction -> Purchase creation failed — check left pending', e);
              // QB did not change, so the check stays pending (same rule as the main path).
              return { success: false, cleared: false, qbStatus: 'failed', persisted: false, error: `QuickBooks was not updated: ${e.message}`, warning: `QB not updated: ${e.message}`, qbRaw: e.qbRaw || null };
            }
          }

          // Persist approved QB txn to local storage so content script can
          // auto-check the reconciliation page without another API round-trip.
          // Queued: "Approve all" runs three approvals at once, and each read
          // the map, added its entry and wrote it back, so two were lost.
          const storeKyriqApproved = () => (_kyriqApprovedWrites = _kyriqApprovedWrites.then(async () => {
            const entry = {
              intuit_id: String(qbIntuitId),
              txn_type: txnType,
              doc_number: qbTxn.doc_number || null,
              amount: parseFloat(qbTxn.amount) || null,
              payee: qbTxn.payee || null,
              txn_date: qbTxn.txn_date || null,
              account: qbTxn.account || null,
              approved_at: new Date().toISOString(),
              check_id: msg.checkId ? `${msg.jobId}:${msg.checkId}` : null, // check ids repeat across jobs
            };
            for (let attempt = 0; attempt < 3; attempt++) {
              try {
                const stored = await chrome.storage.local.get('kyriqApproved');
                const map = (stored?.kyriqApproved && typeof stored.kyriqApproved === 'object')
                  ? stored.kyriqApproved : {};
                map[entry.intuit_id] = entry;
                await chrome.storage.local.set({ kyriqApproved: map });
                return; // success
              } catch (e) {
                logErr(`storeKyriqApproved: attempt ${attempt + 1} failed`, e);
                if (attempt < 2) await new Promise(r => setTimeout(r, 300 * (attempt + 1)));
              }
            }
          }).catch(e => logErr('storeKyriqApproved failed', e)));

          try {
            const clearResult = await clearQBTransaction(txnType, qbIntuitId, msg.check || null, qbTxn);
            const { confirmedNote, noteStamped, status: qbStatus, readOnlyClearedStatus } = clearResult;
            const didClear = qbStatus === 'already_cleared';
            log(`APPROVE_AND_CLEAR: ${qbStatus} ${txnType} #${qbIntuitId} in QB`, { noteStamped, readOnlyClearedStatus });
            // Log QB clear action to audit_logs (general-purpose table, confirmed in live schema)
            // match_audit_log requires match_id FK and has no tenant_id — wrong table for this flow
            try {
              const s3 = await getSession();
              const tid3 = s3 ? await getTenantId(s3.user.id).catch(() => null) : null;
              if (tid3) {
                await supabaseRequest(
                  'audit_logs',
                  {
                    method: 'POST',
                    body: JSON.stringify({
                      tenant_id: tid3,
                      action: `qb_${qbStatus}`,
                      entity_type: 'qb_transaction',
                      // check_id is UUID column — put text check_id in metadata instead
                      metadata: {
                        txn_type: txnType,
                        intuit_id: qbIntuitId,
                        check_id: msg.checkId || null,
                        check_number: qbTxn.doc_number || null,
                        qb_status: qbStatus,
                        read_only_cleared_status: readOnlyClearedStatus || null,
                        cleared_at: new Date().toISOString(),
                      },
                    }),
                  }
                );
              }
            } catch (auditErr) {
              logErr('APPROVE_AND_CLEAR: audit log write failed (non-critical)', auditErr);
            }
            await storeKyriqApproved();
            // Tell any open QB tab to immediately click the C button for this row —
            // no page reload or manual button click needed.
            const { realmId: approvalRealm } = await getValidQBToken().catch(() => ({}));
            const approvalPayload = {
              type: 'KYRIQ_APPROVAL_ADDED',
              realmId: approvalRealm || null,
              txn: {
                intuit_id: String(qbIntuitId),
                txn_type:  txnType,
                doc_number: qbTxn.doc_number || null,
                amount:    parseFloat(qbTxn.amount) || null,
                payee:     qbTxn.payee  || null,
                account:   qbTxn.account || null,
              },
            };
            chrome.tabs.query({ url: 'https://*.intuit.com/*' }).then(tabs => {
              for (const tab of tabs) {
                chrome.tabs.sendMessage(tab.id, approvalPayload).catch(e => {
                  log('KYRIQ_APPROVAL_ADDED: tab send failed', { tabId: tab.id, err: e?.message });
                });
              }
            }).catch(e => logErr('KYRIQ_APPROVAL_ADDED: tabs.query failed', e));
            let persistResult = await saveCheckApproval(msg.checkId, msg.jobId);
            if (persistResult?.ok !== true) persistResult = await saveCheckApproval(msg.checkId, msg.jobId);
            const rId = approvalRealm;
            const qbUrl = rId ? qbTxnUrl(rId, txnType, qbIntuitId) : null;
            chrome.runtime.sendMessage({ type: 'CHECK_UPDATED', checkId: msg.checkId, jobId: msg.jobId, status: 'approved', cleared: didClear, qbStatus }).catch(() => {});
            const warning =
              qbStatus === 'already_cleared'      ? 'QB already has this transaction cleared.' :
              qbStatus === 'manual_required'      ? 'Bill Payment cleared-status cannot be set via API. Open QB Reconcile and tick it manually.' :
              qbStatus === 'queued_for_reconcile' ? 'Open QB Reconcile and click "Auto-Clear Kyriq Approved" to tick the C.' :
              qbStatus === 'inactive_entity'      ? 'A linked vendor or account is inactive in QuickBooks. Reactivate it and re-approve to stamp the note.' :
              undefined;
            return {
              success: persistResult?.ok === true,
              cleared: didClear,
              qbStatus,
              readOnlyClearedStatus,
              txnType,
              qbUrl,
              confirmedNote,
              noteStamped,
              warning,
              persisted: persistResult?.ok === true,
              persistError: persistResult?.ok ? null : (persistResult?.reason || null),
              // QB already changed: the panel must say so, not show a plain failure.
              qbChanged: true,
              error: persistResult?.ok === true ? undefined : 'Cleared in QuickBooks, but Kyriq could not save it. Retry to save.',
            };
          } catch (e) {
            logErr('APPROVE_AND_CLEAR QB clear failed — check left pending', e);
            // QB did not change, so Kyriq must not say "approved": the check
            // stays pending and the user retries.
            return { success: false, cleared: false, qbStatus: 'failed', persisted: false, error: `QuickBooks was not updated: ${e.message}`, warning: `QB not cleared: ${e.message}`, qbRaw: e.qbRaw || null, qbHttpStatus: e.qbStatus || null };
          }
        }
        case 'UNDO_QB_TICK': {
          const intuitId = msg.intuitId ? String(msg.intuitId) : null;
          if (!intuitId) return { success: false, error: 'intuit_id missing' };

          let entry = null;
          try {
            const stored = await chrome.storage.local.get('kyriqApproved');
            entry = stored?.kyriqApproved?.[intuitId] || null;
          } catch (_) {}

          const removalRealm = (await getActiveConnection().catch(() => null))?.realm_id || null;
          const removalPayload = {
            type: 'KYRIQ_APPROVAL_REMOVED',
            realmId: removalRealm,
            txn: entry || {
              intuit_id: intuitId,
              txn_type:   msg.txnType   || null,
              doc_number: msg.docNumber || null,
              amount:     msg.amount    || null,
              payee:      msg.payee     || null,
              account:    msg.account   || null,
            },
          };
          chrome.tabs.query({ url: 'https://*.intuit.com/*' }).then(tabs => {
            for (const tab of tabs) {
              chrome.tabs.sendMessage(tab.id, removalPayload).catch(e => {
                log('KYRIQ_APPROVAL_REMOVED: tab send failed', { tabId: tab.id, err: e?.message });
              });
            }
          }).catch(e => logErr('KYRIQ_APPROVAL_REMOVED: tabs.query failed', e));

          try {
            const stored2 = await chrome.storage.local.get('kyriqApproved');
            const map = (stored2?.kyriqApproved && typeof stored2.kyriqApproved === 'object')
              ? stored2.kyriqApproved : {};
            if (map[intuitId]) {
              delete map[intuitId];
              await chrome.storage.local.set({ kyriqApproved: map });
            }
          } catch (e) { logErr('UNDO_QB_TICK: kyriqApproved cleanup failed', e); }

          if (_swChecksCache && msg.checkId) {
            const cached = findCachedCheck(msg.checkId, msg.jobId);
            if (cached) {
              cached.status = 'pending_review';
              chrome.storage.local.set({ kyriqChecksCache: _swChecksCache }).catch(() => {});
            }
          }

          try {
            const { tenantId: undoTenantId } = await getActiveConnection();
            const undoSession = await getSession();
            if (undoTenantId && undoSession?.access_token) {
              await supabaseRequest('audit_logs', {
                method: 'POST',
                body: JSON.stringify({
                  tenant_id: undoTenantId,
                  action: 'qb_undone',
                  metadata: {
                    intuit_id: intuitId,
                    check_id: msg.checkId || null,
                    check_number: entry?.doc_number || msg.docNumber || null,
                    undone_at: new Date().toISOString(),
                  },
                }),
              });
            }
          } catch (e) { logErr('UNDO_QB_TICK: audit log failed', e); }

          return { success: true };
        }

        case 'SEARCH_QB': {
          const { tenantId: tid2 } = await getActiveConnection();
          // qb_entries is the canonical store (written by /api/qbo/pull-checks); qb_transactions is empty
          // encodeURIComponent the query so spaces and special chars don't break the PostgREST filter
          const safeQuery = encodeURIComponent(msg.query || '');
          const results = await supabaseRequest(
            `qb_entries?tenant_id=eq.${tid2}${await activeRealmFilter(tid2)}&or=(payee.ilike.%25${safeQuery}%25,check_number.ilike.%25${safeQuery}%25)&order=date.desc&limit=20`
          ).catch(() => []);
          return { results: results || [] };
        }

        // Content-script pulls the current UI visibility state on load
        // (the broadcast `KYRIQ_UI_STATE` only fires on change; late-injected
        // content scripts need an initial snapshot).
        case 'GET_KYRIQ_UI_STATE': {
          return {
            sidepanelOpen: _sidepanelOpen,
            overlayMode: getOverlayModeSync(),
          };
        }

        // Helper — extract accountId from any open Intuit tab URL so we never have
        // to fall back to /app/banking when the user hasn't selected an account.
        // Returns null if no Intuit tab carries an accountId in its URL.
        // (Defined inline here because OPEN_QB_RECONCILE / OPEN_QB_REGISTER both need it.)
        // eslint-disable-next-line no-inner-declarations
        // (case-statement scope shenanigans — declare via const inside the case)

        // Open (or focus) the QB Online Reconcile page for a specific bank account.
        // Called by the sidepanel toast CTA and can be called from the content script overlay too.
        case 'OPEN_QB_RECONCILE': {
          const findAccountIdFromTabs = async () => {
            try {
              const tabs = await chrome.tabs.query({ url: 'https://*.intuit.com/*' });
              for (const t of tabs) {
                const m = t.url?.match(/[?&]accountId=([^&]+)/);
                if (m) return decodeURIComponent(m[1]);
              }
            } catch {}
            return null;
          };

          let accountId = msg.accountId || null;
          if (!accountId) accountId = await findAccountIdFromTabs();

          let _reconRealmId = null;
          try { ({ realmId: _reconRealmId } = await getValidQBToken()); } catch (_) {}
          const _reconCompany = _reconRealmId ? `&company=${encodeURIComponent(_reconRealmId)}` : '';
          // qbo.intuit.com is the canonical host; app.qbo.intuit.com 301-redirects there.
          // We use the canonical form so chrome.tabs.update lands on a stable URL.
          const targetUrl = accountId
            ? `https://qbo.intuit.com/app/reconcileAccount?accountId=${encodeURIComponent(accountId)}&statements=true${_reconCompany}`
            // No accountId anywhere — open the chart of accounts so the user can pick one,
            // not the bank-feed page.
            : `https://qbo.intuit.com/app/chartofaccounts${_reconRealmId ? `?company=${encodeURIComponent(_reconRealmId)}` : ''}`;
          try {
            // Match both qbo.intuit.com and app.qbo.intuit.com — users may have
            // either form open from a stale shortcut.
            const tabs = await chrome.tabs.query({
              url: ['https://qbo.intuit.com/app/reconcile*', 'https://app.qbo.intuit.com/app/reconcile*'],
            });
            if (tabs && tabs.length > 0) {
              await chrome.tabs.update(tabs[0].id, { active: true, url: targetUrl });
              if (tabs[0].windowId) await chrome.windows.update(tabs[0].windowId, { focused: true });
              return { success: true, focused: true, tabId: tabs[0].id };
            }
            const tab = await chrome.tabs.create({ url: targetUrl });
            return { success: true, focused: false, tabId: tab.id };
          } catch (e) {
            logErr('OPEN_QB_RECONCILE failed', e);
            return { success: false, error: e?.message || String(e) };
          }
        }

        // Open (or focus) the QB Online Bank Register page for a specific account.
        case 'OPEN_QB_REGISTER': {
          const findAccountIdFromTabs = async () => {
            try {
              const tabs = await chrome.tabs.query({ url: 'https://*.intuit.com/*' });
              for (const t of tabs) {
                const m = t.url?.match(/[?&]accountId=([^&]+)/);
                if (m) return decodeURIComponent(m[1]);
              }
            } catch {}
            return null;
          };

          let accountId = msg.accountId || null;
          if (!accountId) accountId = await findAccountIdFromTabs();

          let _regRealmId = null;
          try { ({ realmId: _regRealmId } = await getValidQBToken()); } catch (_) {}
          const _regCompany = _regRealmId ? `&company=${encodeURIComponent(_regRealmId)}` : '';
          const targetUrl = accountId
            ? `https://qbo.intuit.com/app/register?accountId=${encodeURIComponent(accountId)}${_regCompany}`
            : `https://qbo.intuit.com/app/chartofaccounts${_regRealmId ? `?company=${encodeURIComponent(_regRealmId)}` : ''}`;
          try {
            const tabs = await chrome.tabs.query({
              url: ['https://qbo.intuit.com/app/register*', 'https://app.qbo.intuit.com/app/register*'],
            });
            if (tabs && tabs.length > 0) {
              await chrome.tabs.update(tabs[0].id, { active: true, url: targetUrl });
              if (tabs[0].windowId) await chrome.windows.update(tabs[0].windowId, { focused: true });
              return { success: true, focused: true, tabId: tabs[0].id };
            }
            const tab = await chrome.tabs.create({ url: targetUrl });
            return { success: true, focused: false, tabId: tab.id };
          } catch (e) {
            logErr('OPEN_QB_REGISTER failed', e);
            return { success: false, error: e?.message || String(e) };
          }
        }

        // ── Return Kyriq-approved QB transactions for content script UI ──
        // Used by qbo-overlay.js to auto-clear rows on the reconciliation page.
        // Merges: (1) locally stored approvals from this session's APPROVE_AND_CLEAR calls,
        //         (2) all qb_entries whose intuit_id or check_number matches an approved check.
        case 'GET_KYRIQ_APPROVED': {
          // (1) Local approvals stored during this/previous sessions
          let localMap = {};
          try {
            const stored = await chrome.storage.local.get('kyriqApproved');
            if (stored?.kyriqApproved && typeof stored.kyriqApproved === 'object') {
              localMap = stored.kyriqApproved;
            }
          } catch (storageErr) {
            logErr('GET_KYRIQ_APPROVED: storage read failed, using empty map', storageErr);
          }

          // (2) Approved cheques read live from the database, so approvals made in
          //     the web app reach QB Reconcile too. _swChecksCache only refreshed when
          //     the side panel reloaded, so app approvals were silently missed.
          // Logged out: nothing to tick, and the page must show no Kyriq UI.
          const s = await getSession();
          if (!s) return { approved: [], loggedIn: false };
          const tenantId = await getTenantId(s.user.id).catch(() => null);
          if (!tenantId) return { approved: Object.values(localMap), loggedIn: true };

          const [entries, approvedChecks] = await Promise.all([
            fetchAllQbEntries(
              `qb_entries?tenant_id=eq.${tenantId}${await activeRealmFilter(tenantId)}&select=id,intuit_id,check_number,date,amount,payee,qb_type&order=id.asc`
            ).catch(() => []),
            fetchAllQbEntries(
              `checks?tenant_id=eq.${tenantId}&status=eq.approved&select=check_number,amount,check_date&order=id.asc`
            ).catch(() => []),
          ]);

          // Match on cheque number, and on amount too when both sides have one.
          // No amount-only fallback: two cheques can share an amount.
          const approvedByNum = {};
          for (const c of (approvedChecks || [])) {
            const num = String(c.check_number || '').replace(/^0+/, '');
            if (num) (approvedByNum[num] ||= []).push(c);
          }
          const amt2 = v => (v == null || v === '' ? null : Math.abs(parseFloat(v)).toFixed(2));

          // Merge: any qb_entry that matches an approved check gets added to the map
          const usedChecks = new Set();
          for (const e of (entries || [])) {
            if (!e.intuit_id) continue;
            const id = String(e.intuit_id);
            if (localMap[id]) continue; // already have it from local store

            const num = String(e.check_number || '').replace(/^0+/, '');
            const amt = amt2(e.amount);
            const matched = (approvedByNum[num] || []).find(c => !amt || !amt2(c.amount) || amt2(c.amount) === amt);
            if (matched) {
              usedChecks.add(matched);
              localMap[id] = {
                intuit_id: id,
                txn_type: e.qb_type || 'Purchase',
                doc_number: e.check_number || null,
                amount: parseFloat(e.amount) || null,
                payee: e.payee || null,
                txn_date: e.date || null,
                account: null,
                approved_at: matched.check_date || null,
              };
            }
          }

          // Approvals made in the web app go through matches/qb_transactions,
          // not qb_entries (comparison-page data, often never synced). Without
          // this, an approved cheque with no qb_entries row never reached the
          // page ("0 approved"). The content script matches these by
          // ref no. + amount against the reconcile rows.
          const localNums = new Set(Object.values(localMap).map(t => String(t.doc_number || '').replace(/^0+/, '')));
          for (const c of (approvedChecks || [])) {
            const num = String(c.check_number || '').replace(/^0+/, '');
            if (!num || usedChecks.has(c) || localNums.has(num)) continue;
            localMap['chk:' + num + ':' + amt2(c.amount)] = {
              intuit_id: null,
              txn_type: null,
              doc_number: num,
              amount: c.amount != null && c.amount !== '' ? parseFloat(c.amount) : null,
              payee: null,
              txn_date: c.check_date || null,
              account: null,
              approved_at: c.check_date || null,
            };
          }

          return { approved: Object.values(localMap), loggedIn: true };
        }

        // ── Return the matched Kyriq check for a given QB txnId (used by Smart Fill) ──
        // Called from the content script on transaction-detail pages. Looks up
        // the approved/matched Kyriq check by intuit_id (from kyriqApproved map
        // first, then by joining qb_entries→checks on check_number/amount).
        case 'GET_KYRIQ_MATCH_FOR_TXN': {
          const intuitId = String(msg.intuitId || '').trim();
          if (!intuitId) return { match: null };
          try {
            const stored = await chrome.storage.local.get('kyriqApproved');
            const localMap = stored.kyriqApproved || {};
            const localHit = localMap[intuitId];

            const s = await getSession();
            if (!s) return { match: localHit || null };
            const tenantId = await getTenantId(s.user.id).catch(() => null);
            if (!tenantId) return { match: localHit || null };

            // Fetch the qb_entry to get check_number / amount for cross-joining
            const entries = await supabaseRequest(
              `qb_entries?tenant_id=eq.${tenantId}${await activeRealmFilter(tenantId)}&intuit_id=eq.${intuitId}&select=intuit_id,check_number,amount,payee,account,memo,date,qb_type&limit=1`
            ).catch(() => []);
            const entry = (entries || [])[0];
            if (!entry) return { match: localHit || null };

            const checkNum = String(entry.check_number || '').replace(/^0+/, '');
            const amtKey = entry.amount != null ? Math.abs(parseFloat(entry.amount)).toFixed(2) : null;
            // Match against approved Kyriq checks (with full extraction fields)
            const approvedFilters = [];
            if (checkNum) approvedFilters.push(`check_number.eq.${encodeURIComponent(checkNum)}`);
            if (amtKey)   approvedFilters.push(`amount.eq.${amtKey}`);
            if (!approvedFilters.length) return { match: localHit || null };

            const checks = await supabaseRequest(
              `checks?tenant_id=eq.${tenantId}&status=eq.approved&or=(${approvedFilters.join(',')})&select=check_number,check_date,amount,payee,memo,bank_name,account_number,routing_number&limit=1`
            ).catch(() => []);
            const check = (checks || [])[0];

            return {
              match: {
                intuit_id: intuitId,
                qb_type: entry.qb_type,
                qb_entry: entry,
                kyriq_check: check || null,
                local_approved: localHit || null,
              },
            };
          } catch (e) {
            logErr('GET_KYRIQ_MATCH_FOR_TXN failed', e);
            return { match: null, error: e?.message || String(e) };
          }
        }

        // ── Wipe local approval store (e.g. on logout / company switch) ──
        // The Reconcile tick button's markup, saved once when Kyriq couldn't
        // read it (see qbo-overlay.js), so the read can be fixed from real data.
        case 'KYRIQ_TICK_MARKUP': {
          const s = await getSession();
          const tid = s ? await getTenantId(s.user.id).catch(() => null) : null;
          if (!tid) return { success: false };
          await supabaseRequest('audit_logs', {
            method: 'POST',
            body: JSON.stringify({ tenant_id: tid, action: 'qb_tick_markup', entity_type: 'qb_transaction',
              metadata: { ticked: !!msg.ticked, markup: String(msg.markup || '').slice(0, 2000) } }),
          }).catch(e => logErr('KYRIQ_TICK_MARKUP failed', e));
          return { success: true };
        }

        case 'CLEAR_KYRIQ_APPROVED': {
          await chrome.storage.local.remove('kyriqApproved').catch(() => {});
          return { success: true };
        }

        default:
          return { error: 'Unknown message type' };
      }
    } catch (err) {
      logErr(`Message handler error [${msg.type}]`, err);
      return { error: err.message };
    }
  };

  handler().then(sendResponse).catch(e => {
    logErr(`Message handler uncaught [${msg?.type}]`, e);
    try { sendResponse({ error: e?.message || String(e) }); } catch (_) {}
  });
  return true; // keep message channel open for async
});

// ── Detect QB OAuth completion from extension tab ────────────
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete') return;
  const url = tab.url || '';
  if (!url.includes('/qb-oauth-complete')) return;

  log('QB OAuth complete tab detected — closing and notifying sidepanel', { tabId, url });

  // Extract company name from URL if present
  let company = '', error = '';
  try {
    const urlObj = new URL(url);
    company = urlObj.searchParams.get('company') || '';
    error = urlObj.searchParams.get('error') || '';
  } catch (_) {}

  // An earlier attempt can leave Intuit's connect page open (often on its
  // error). Once a company is connected it only confuses: close it.
  if (!error) {
    chrome.tabs.query({ url: 'https://appcenter.intuit.com/*' })
      .then(tabs => tabs.filter(t => (t.url || '').includes('/connect/oauth2')).forEach(t => chrome.tabs.remove(t.id).catch(() => {})))
      .catch(() => {});
  }

  // Close the OAuth tab after a brief delay so the page renders first
  setTimeout(() => {
    chrome.tabs.remove(tabId).catch(() => {});
  }, 1500);

  // Notify all extension views (sidepanel, popup) about the completion
  chrome.runtime.sendMessage({ type: 'QB_OAUTH_COMPLETE', company, error }).catch(() => {});
});

// ── Badge update ─────────────────────────────────────────────
async function updateBadge() {
  try {
    const session = await getSession();
    if (!session) {
      chrome.action.setBadgeText({ text: '' });
      return;
    }
    const { tenantId } = await getActiveConnection();
    const pending = await supabaseRequest(
      `checks?tenant_id=eq.${tenantId}&status=eq.pending_review&select=id&limit=99`
    );
    const count = pending?.length || 0;
    chrome.action.setBadgeText({ text: count > 0 ? String(count) : '' });
    chrome.action.setBadgeBackgroundColor({ color: '#f59e0b' });
  } catch {
    chrome.action.setBadgeText({ text: '' });
  }
}

// ═════════════════════════════════════════════════════════════
//  Live updates — Supabase Realtime over a raw Phoenix websocket
//  (no supabase-js vendored; MV3 forbids remote code). Open only while the
//  side panel is open. One channel per table so a table missing from the
//  realtime publication (checks / check_jobs until the migration lands)
//  fails its own join silently without taking down `matches`.
// ═════════════════════════════════════════════════════════════
const RT_TABLES = ['matches', 'checks', 'check_jobs'];
let _rt = null, _rtRef = 0, _rtHb = null, _rtDebounce = null, _rtRetry = null;

function rtSend(topic, event, payload) {
  if (_rt?.readyState !== WebSocket.OPEN) return;
  _rt.send(JSON.stringify({ topic, event, payload, ref: String(++_rtRef) }));
}

async function startRealtime() {
  if (!_sidepanelOpen || (_rt && _rt.readyState <= WebSocket.OPEN)) return;
  const s = await getSession();
  if (!s?.access_token) return;
  const tid = await getTenantId(s.user.id).catch(() => null);
  if (!tid || !_sidepanelOpen || (_rt && _rt.readyState <= WebSocket.OPEN)) return;
  const cfg = getBootstrapConfig();
  let ws;
  try {
    const host = new URL(cfg.supabaseUrl).host;
    ws = new WebSocket(`wss://${host}/realtime/v1/websocket?apikey=${encodeURIComponent(cfg.supabaseAnonKey)}&vsn=1.0.0`);
  } catch (e) { logErr('realtime: connect failed', e); return; }
  _rt = ws;
  ws.onopen = () => {
    for (const table of RT_TABLES) {
      rtSend(`realtime:kyriq-${table}`, 'phx_join', {
        config: {
          broadcast: { self: false }, presence: { key: '' },
          postgres_changes: [{ event: '*', schema: 'public', table, filter: `tenant_id=eq.${tid}` }],
        },
        access_token: s.access_token,
      });
    }
    clearInterval(_rtHb);
    _rtHb = setInterval(() => rtSend('phoenix', 'heartbeat', {}), 25000);
    log('realtime: connected');
  };
  ws.onmessage = (ev) => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.event === 'postgres_changes') onRealtimeChange();
    // phx_reply {status:'error'} / system errors (table not in publication)
    // are ignored on purpose: the 60s panel refresh covers those tables.
  };
  ws.onerror = () => {};
  ws.onclose = () => {
    if (_rt !== ws) return;
    _rt = null; clearInterval(_rtHb); _rtHb = null;
    if (_sidepanelOpen) { clearTimeout(_rtRetry); _rtRetry = setTimeout(startRealtime, 5000); }
  };
}

function stopRealtime() {
  clearTimeout(_rtRetry); clearInterval(_rtHb); _rtHb = null;
  const ws = _rt; _rt = null;
  try { ws?.close(); } catch {}
}

function realtimeSetToken(token) {
  for (const table of RT_TABLES) rtSend(`realtime:kyriq-${table}`, 'access_token', { access_token: token });
}

function onRealtimeChange() {
  clearTimeout(_rtDebounce);
  _rtDebounce = setTimeout(() => {
    _swChecksAt = 0; // next GET_CHECKS refetches
    chrome.runtime.sendMessage({ type: 'KYRIQ_DATA_CHANGED' }).catch(() => {});
  }, 500);
}

// Update badge periodically
chrome.alarms.create('updateBadge', { periodInMinutes: 5 });
// Wake-up check: re-open the realtime socket if the SW slept while the panel stayed open.
chrome.alarms.create('kyriqRealtime', { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === 'updateBadge') updateBadge();
  if (alarm.name === 'kyriqRealtime') startRealtime();
});

// Update on install
chrome.runtime.onInstalled.addListener(() => {
  console.log('Kyriq installed');
  updateBadge();
  // Older versions cached a Gemini provider key in configCache; drop it so
  // the key does not outlive the update in local storage.
  chrome.storage.local.remove('configCache');
  
  // Enable side panel to open when clicking extension icon
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch((error) => console.error('Side panel setup error:', error));
});
