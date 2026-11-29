/**
 * Cloudflare API helpers used by `create-op-node init`.
 *
 * The probe replicates what we built interactively on 2026-06-16: hit each of
 * the 5 endpoints we need so we know the token has every scope before going any
 * further. Failing early here saves a ~60-second Terraform plan that would fail
 * with a less useful error.
 *
 * Account-owned tokens (`cfat_…`) cannot use `/user/tokens/verify`. We hit
 * `/accounts/{id}/tokens/verify` for validity and the 5 resource endpoints for
 * scope coverage.
 */

import { API_REQUEST_TIMEOUT_MS } from './constants.js';

const CF_API = 'https://api.cloudflare.com/client/v4';

interface ProbeInput {
  token: string;
  accountId: string;
  zoneId: string;
}

export interface ProbeResult {
  ok: boolean;
  issues: string[];
  /** Ruleset phases where the zone ALREADY has a ruleset (a dashboard one,
   *  or another region's workspace on a shared zone). A zone holds one per
   *  phase, so this node's Terraform mustn't try to create its own there. */
  occupiedRulesetPhases: string[];
}

/**
 * GET a Cloudflare API path as JSON, with a hard per-request timeout.
 *
 * Native `fetch` has no default timeout, so a stalled connection would hang
 * `init` indefinitely (`probeCloudflareToken` makes 6 sequential calls). We
 * wrap the call in an `AbortController` and, on any throw (timeout / DNS blip
 * / TLS reset / proxy error), return `{ status: 0, body: null }`. Callers
 * treat a non-200 status as a soft failure, so a `0` degrades to a
 * network-error message instead of rejecting out of the wizard.
 */
async function get(
  token: string,
  path: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ status: number; body: unknown }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), API_REQUEST_TIMEOUT_MS);
  try {
    const res = await fetchImpl(`${CF_API}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: ctrl.signal,
    });
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      /* non-JSON body — leave as null */
    }
    return { status: res.status, body };
  } catch {
    // Timeout (AbortError) or any network-layer throw. status 0 = "never got
    // a response" — see the docstring above.
    return { status: 0, body: null };
  } finally {
    clearTimeout(timer);
  }
}

function shortError(body: unknown): string {
  if (
    typeof body === 'object' &&
    body !== null &&
    'errors' in body &&
    Array.isArray((body as { errors: unknown[] }).errors)
  ) {
    const errs = (body as { errors: Array<{ message?: string; code?: number }> }).errors;
    return errs
      .map((e) => {
        const prefix = e.code ? `CF ${e.code}: ` : '';
        return `${prefix}${e.message ?? 'unknown'}`;
      })
      .join('; ');
  }
  return 'no error message returned';
}

interface ScopeCheck {
  name: string;
  path: string;
  /** Endpoints that 404 when the scope IS present but there's nothing there
   *  yet: R2 before "Enable R2", or a ruleset phase with no ruleset. We treat
   *  those as passes rather than failures. */
  treat404AsPass?: boolean;
  /** A ruleset phase entrypoint: a 200 means the phase is already occupied. */
  rulesetPhase?: string;
}

export async function probeCloudflareToken(input: ProbeInput): Promise<ProbeResult> {
  const issues: string[] = [];

  // ---- Validity probe (Account-owned token endpoint) ----
  const verify = await get(input.token, `/accounts/${input.accountId}/tokens/verify`);
  if (verify.status === 0) {
    issues.push(
      "Couldn't reach Cloudflare (network error or timeout). Check your connection and retry.",
    );
    return { ok: false, issues, occupiedRulesetPhases: [] };
  }
  if (verify.status !== 200) {
    issues.push(
      `Token verify failed (HTTP ${verify.status}): ${shortError(verify.body)}`,
    );
    return { ok: false, issues, occupiedRulesetPhases: [] };
  }

  // ---- Scope probes ----
  const checks: ScopeCheck[] = [
    { name: 'Zone : Zone : Read', path: `/zones/${input.zoneId}` },
    { name: 'Zone : DNS : Edit', path: `/zones/${input.zoneId}/dns_records?per_page=1` },
    { name: 'Account : Cloudflare Tunnel : Edit', path: `/accounts/${input.accountId}/cfd_tunnel` },
    { name: 'Account : Workers R2 Storage : Edit', path: `/accounts/${input.accountId}/r2/buckets` },
    { name: 'Account : Cloudflare Pages : Edit', path: `/accounts/${input.accountId}/pages/projects` },
    // The zone's cache and custom-firewall rulesets, which serve and guard the
    // published map shapes (opuspopuli-node infra/cloudflare/assets.tf). A
    // zone with no ruleset in a phase yet answers 404, which still means the
    // token could read it. Like the DNS probe, this proves read access; Edit
    // is only proven at apply.
    rulesetCheck('Zone : Cache Rules : Edit', input.zoneId, 'http_request_cache_settings'),
    rulesetCheck('Zone : Zone WAF : Edit', input.zoneId, 'http_request_firewall_custom'),
  ];
  const occupiedRulesetPhases: string[] = [];

  for (const check of checks) {
    const res = await get(input.token, check.path);
    if (res.status === 200 && check.rulesetPhase) {
      occupiedRulesetPhases.push(check.rulesetPhase);
    }
    const issue = scopeIssue(check, res);
    if (issue) issues.push(issue);
  }

  return { ok: issues.length === 0, issues, occupiedRulesetPhases };
}

/** What a scope probe's answer says is wrong, or null when it passed. */
function scopeIssue(
  check: ScopeCheck,
  res: { status: number; body: unknown },
): string | null {
  if (res.status === 200) return null;
  if (res.status === 404 && check.treat404AsPass) return null;
  if (res.status === 0) {
    return `Couldn't reach Cloudflare while checking ${check.name} (network error or timeout).`;
  }
  if (res.status === 401 || res.status === 403) return `Missing scope: ${check.name}`;
  if (res.status === 400 && hasErrorCode(res.body, 10042)) {
    // R2 not enabled yet — actionable, not a scope problem.
    return (
      `R2 not enabled on this account. ` +
      `Enable it once in Cloudflare dashboard → R2 → Get started, then re-run.`
    );
  }
  return `${check.name} probe returned HTTP ${res.status}: ${shortError(res.body)}`;
}

function hasErrorCode(body: unknown, code: number): boolean {
  return (
    typeof body === 'object' &&
    body !== null &&
    'errors' in body &&
    Array.isArray((body as { errors: Array<{ code?: number }> }).errors) &&
    (body as { errors: Array<{ code?: number }> }).errors.some((e) => e.code === code)
  );
}

function rulesetCheck(name: string, zoneId: string, phase: string): ScopeCheck {
  return {
    name,
    path: `/zones/${zoneId}/rulesets/phases/${phase}/entrypoint`,
    treat404AsPass: true,
    rulesetPhase: phase,
  };
}

/* ------------------------------------------------------------------ *
 *  Tunnel-status probe (used by `verify`, not `init`)                *
 * ------------------------------------------------------------------ */

export interface TunnelStatusInput {
  token: string;
  accountId: string;
  tunnelId: string;
  /** Injectable for tests. */
  fetchImpl?: typeof fetch;
}

export interface TunnelStatusOk {
  ok: true;
  /** Active connector connections registered with Cloudflare's edge. Zero on
   *  a freshly-created tunnel that hasn't been started, > 0 on a healthy one. */
  connections: number;
  /** Cloudflare's own status field — `healthy`, `degraded`, `inactive`, etc. */
  status: string;
}

export interface TunnelStatusFailed {
  ok: false;
  reason: string;
}

export type TunnelStatusResult = TunnelStatusOk | TunnelStatusFailed;

interface CfTunnelEnvelope {
  result?: {
    status?: string;
    connections?: Array<unknown>;
  };
}

/**
 * Look up a single tunnel's current edge-side status. The CF API endpoint
 * returns `connections: []` until at least one cloudflared connector
 * registers — useful as a verify signal that the Studio's cloudflared is
 * actually online.
 */
export async function tunnelStatus(input: TunnelStatusInput): Promise<TunnelStatusResult> {
  const fetchImpl = input.fetchImpl ?? fetch;
  try {
    const res = await get(
      input.token,
      `/accounts/${input.accountId}/cfd_tunnel/${input.tunnelId}`,
      fetchImpl,
    );
    if (res.status === 0) {
      return { ok: false, reason: "couldn't reach Cloudflare (network error or timeout)" };
    }
    if (res.status !== 200) {
      return {
        ok: false,
        reason: `tunnel lookup failed (HTTP ${res.status}): ${shortError(res.body)}`,
      };
    }
    const env = res.body as CfTunnelEnvelope;
    const status = env.result?.status ?? '<no status>';
    const connections = env.result?.connections?.length ?? 0;
    return { ok: true, connections, status };
  } catch (err) {
    return { ok: false, reason: `tunnel lookup threw: ${(err as Error).message}` };
  }
}
