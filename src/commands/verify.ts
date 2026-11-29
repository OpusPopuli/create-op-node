import { readFileSync } from 'node:fs';

import { Command, Option } from 'commander';
import * as p from '@clack/prompts';
import pc from 'picocolors';

import { tunnelStatus, type TunnelStatusInput, type TunnelStatusResult } from '../lib/cloudflare.js';
import { cosignVerifyImage, type CosignVerifyInput, type CosignVerifyResult } from '../lib/cosign.js';
import { graphqlProbe, httpProbe, type GraphqlProbeInput, type GraphqlProbeResult, type HttpProbeInput, type HttpProbeResult } from '../lib/http.js';
import { unwrap } from '../lib/prompts.js';
import { tlsHandshake, type TlsProbeInput, type TlsHandshakeResult } from '../lib/tls.js';
import {
  checkOllamaHealth,
  detectOllamaMaxLoadedModels,
  modelPresent,
  type EmbeddingsProvider,
  type MaxLoadedModels,
  type OllamaHealth,
} from '../lib/ollama.js';
import { readEnvModelConfig, type NodeEnvModelConfig } from '../lib/env-file.js';
import { looksLikeNodeRepo } from '../lib/noderepo.js';
import { checkDiskSpace, formatGb, type DiskSpace } from '../lib/disk.js';
import { HOST_MEMORY_PROBE_SCRIPT, HOST_MEMORY_PROBE_URL, parseHostMemoryBody } from '../lib/host-memory-probe.js';

/**
 * The API host verify probes when --api-host isn't given. init names hosts
 * `<role>-<region>` (opuspopuli-node's prod.tfvars), so a node set up with a
 * region serves its API at api-<region>.<domain>; without one, api.<domain>.
 */
export function defaultApiHost(domain: string, region?: string): string {
  return region ? `api-${region}.${domain}` : `api.${domain}`;
}

interface VerifyOptions {
  domain?: string;
  apiHost?: string;
  region?: string;
  cfToken?: string;
  cfTokenFile?: string;
  cfAccountId?: string;
  tunnelId?: string;
  image?: string[];
  certWarnDays?: string;
  showSkipped?: boolean;
  analysisModel?: string;
  embeddingModel?: string;
  embeddingsProvider?: EmbeddingsProvider;
  repoDir?: string;
  localOnly?: boolean;
}

const DOMAIN_RE = /^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/i;

export interface VerifyPhase {
  readonly name: string;
  readonly status: 'ok' | 'warn' | 'fail' | 'skipped';
  readonly detail: string;
}

export interface VerifyReport {
  readonly phases: ReadonlyArray<VerifyPhase>;
}

export function summarize(report: VerifyReport): { ok: boolean; failed: number; warned: number } {
  let failed = 0;
  let warned = 0;
  for (const ph of report.phases) {
    if (ph.status === 'fail') failed++;
    if (ph.status === 'warn') warned++;
  }
  return { ok: failed === 0, failed, warned };
}

function formatExpiry(days: number): string {
  if (days < 0) return `expired ${-days}d ago`;
  if (days === 0) return 'expires today';
  return `${days}d to expiry`;
}

/* ------------------------------------------------------------------ *
 *  Injectable orchestration (review S3)                              *
 * ------------------------------------------------------------------ */

export interface VerifyDeps {
  tls: (input: TlsProbeInput) => Promise<TlsHandshakeResult>;
  http: (input: HttpProbeInput) => Promise<HttpProbeResult>;
  graphql: (input: GraphqlProbeInput) => Promise<GraphqlProbeResult>;
  tunnel: (input: TunnelStatusInput) => Promise<TunnelStatusResult>;
  cosign: (input: CosignVerifyInput) => Promise<CosignVerifyResult>;
  /** Local Ollama health probe (`/api/tags`). Defaults to checkOllamaHealth
   *  against localhost — meaningful only when verify runs ON the node. */
  ollama: (url?: string) => Promise<OllamaHealth>;
  /** Free space on the filesystem holding the node repo. Injected so the
   *  thresholds can be tested without a full disk. */
  disk: (path: string) => Promise<DiskSpace>;
  /** The host Ollama's effective OLLAMA_MAX_LOADED_MODELS. Injected so the
   *  cross-check can be tested without reading launchd state. */
  maxLoadedModels: () => Promise<MaxLoadedModels>;
  /** Called once per phase as it resolves — lets the CLI render spinners.
   *  Pass a no-op for tests that just want the report. */
  onPhase?: (phase: VerifyPhase) => void;
}

export interface VerifyInput {
  apiHost: string;
  certWarnDays: number;
  /** All three OR none. Mid-set is treated as a `warn` phase by runVerify. */
  cf?: {
    token?: string;
    accountId?: string;
    tunnelId?: string;
  };
  images: ReadonlyArray<string>;
  /** Configured model(s) to assert are present in the LOCAL Ollama. Resolved
   *  from `--analysis-model` or the node `.env` (readEnvModelConfig). Absent →
   *  the Ollama phase is skipped (preserves off-LAN "run from anywhere"). */
  ollama?: {
    analysisModel: string;
    embeddingModel?: string;
    provider?: EmbeddingsProvider;
  };
  /** Node has no public domain/tunnel (bootstrap --local-only). Skips the
   *  domain-dependent probes (TLS, /health, GraphQL, Cloudflare) as `skipped`
   *  rather than failing them, leaving the node-local checks (Ollama, cosign)
   *  to decide the outcome. See #104. */
  localOnly?: boolean;
  /** SUPABASE_URL read from the node `.env` managed block. Absent → the check
   *  is skipped (verify not run on the node). A non-local node still pinned to
   *  `http://localhost:8000` warns — browser-facing auth URLs would be wrong
   *  (opuspopuli-node#43). */
  supabaseUrl?: string;
  /** Whether the node `.env` was read (verify running on the node). Gates the
   *  backups check so an off-node run skips rather than false-warns. */
  envRead?: boolean;
  /** BACKUPS_DIR_HOST from the node `.env`. Absent while `envRead` → no
   *  scheduled backups configured → warn (#111). */
  backupsDirHost?: string;
  /** Node repo directory, used to pick the filesystem the disk check reads.
   *  Absent → the check is skipped (verify not running on the node). */
  repoDir?: string;
  /** How many civic regions this node syncs. Each one archives its own bulk
   *  exports, so the disk requirement scales with it. Defaults to 1. */
  regionCount?: number;
  /** LLM_HOST_MEMORY_URL from the node `.env`, when set. Empty = the backend's
   *  host-memory gate is off, so the probe check is skipped. */
  hostMemoryUrl?: string;
  /** LLM_HOST_MAX_LOADED_MODELS from the node `.env`, when present. */
  hostMaxLoadedModels?: string;
}

const DEFAULT_DEPS: VerifyDeps = {
  tls: tlsHandshake,
  http: httpProbe,
  graphql: graphqlProbe,
  tunnel: tunnelStatus,
  cosign: cosignVerifyImage,
  ollama: checkOllamaHealth,
  disk: checkDiskSpace,
  maxLoadedModels: () => detectOllamaMaxLoadedModels(),
};

type PushVerifyPhase = (ph: VerifyPhase) => void;

export async function runVerify(input: VerifyInput, deps: VerifyDeps = DEFAULT_DEPS): Promise<VerifyReport> {
  // Each phase pushes its result(s) via push(), which records + fires onPhase
  // in lockstep. push is threaded into the phase helpers (rather than having
  // them return arrays) so the cosign loop keeps firing onPhase per-image,
  // interleaved with its async calls — exactly as the original inline loop.
  const phases: VerifyPhase[] = [];
  const push: PushVerifyPhase = (ph) => {
    phases.push(ph);
    deps.onPhase?.(ph);
  };

  await verifyTlsPhase(input, deps, push);
  await verifyHealthPhase(input, deps, push);
  await verifyGraphqlPhase(input, deps, push);
  await verifyOllamaModelsPhase(input, deps, push);
  verifySupabaseUrlPhase(input, push);
  verifyBackupsPhase(input, push);
  await verifyDiskPhase(input, deps, push);
  await verifyHostMemoryProbePhase(input, deps, push);
  await verifyMaxLoadedModelsPhase(input, deps, push);
  await verifyCloudflarePhase(input, deps, push);
  await verifyCosignPhase(input, deps, push);

  return { phases };
}

// Record a domain-dependent phase as `skipped` on a --local-only node (no
// public endpoint / tunnel to reach), preserving phase ordering + counts so a
// healthy local node exits 0 instead of failing inapplicable probes. See #104.
function skipLocalOnly(name: string, detail: string, push: PushVerifyPhase): void {
  push({ name, status: 'skipped', detail });
}

const LOCAL_ONLY_NO_ENDPOINT = 'local-only node — no public endpoint to probe';

// ---- Phase 1: TLS handshake ---------------------------------------
async function verifyTlsPhase(input: VerifyInput, deps: VerifyDeps, push: PushVerifyPhase): Promise<void> {
  if (input.localOnly) return skipLocalOnly('TLS handshake', LOCAL_ONLY_NO_ENDPOINT, push);
  const tls = await deps.tls({ host: input.apiHost });
  if (!tls.ok) {
    push({ name: 'TLS handshake', status: 'fail', detail: tls.reason });
    return;
  }
  const line = `subject=${tls.subject}, issuer=${tls.issuer}, ${formatExpiry(tls.daysToExpiry)}`;
  if (tls.daysToExpiry < input.certWarnDays) {
    push({
      name: 'TLS handshake',
      status: 'warn',
      detail: tls.daysToExpiry < 0 ? line : `${line} (< warn threshold ${input.certWarnDays}d)`,
    });
    return;
  }
  push({ name: 'TLS handshake', status: 'ok', detail: line });
}

// ---- Phase 2: GET /health ------------------------------------------
async function verifyHealthPhase(input: VerifyInput, deps: VerifyDeps, push: PushVerifyPhase): Promise<void> {
  if (input.localOnly) return skipLocalOnly('GET /health', LOCAL_ONLY_NO_ENDPOINT, push);
  const health = await deps.http({ url: `https://${input.apiHost}/health` });
  if (health.ok) {
    push({ name: 'GET /health', status: 'ok', detail: `HTTP ${health.status}` });
  } else {
    push({ name: 'GET /health', status: 'fail', detail: health.reason });
  }
}

// ---- Phase 3: GraphQL { __typename } -------------------------------
async function verifyGraphqlPhase(input: VerifyInput, deps: VerifyDeps, push: PushVerifyPhase): Promise<void> {
  if (input.localOnly) return skipLocalOnly('GraphQL { __typename }', LOCAL_ONLY_NO_ENDPOINT, push);
  const gql = await deps.graphql({ url: `https://${input.apiHost}/api` });
  if (gql.ok) {
    push({ name: 'GraphQL { __typename }', status: 'ok', detail: `typename=${gql.typename}` });
  } else {
    push({ name: 'GraphQL { __typename }', status: 'fail', detail: gql.reason });
  }
}

// ---- Phase 4: Ollama model presence (optional, node-local) ---------
//
// Catches the config↔runtime drift that silently 404s at inference time: the
// configured LLM_MODEL naming a model that was never pulled into the host
// Ollama. Probes the LOCAL daemon, so it's meaningful only when verify runs
// ON the node — hence skipped (not failed) when no model was resolved, which
// keeps an off-LAN `verify --domain …` from tripping it.
async function verifyOllamaModelsPhase(input: VerifyInput, deps: VerifyDeps, push: PushVerifyPhase): Promise<void> {
  const cfg = input.ollama;
  if (!cfg?.analysisModel) {
    push({
      name: 'Ollama models',
      status: 'skipped',
      detail: 'pass --analysis-model (or run on the node so its .env is read) to enable',
    });
    return;
  }

  const health = await deps.ollama();
  if (!health.reachable) {
    push({
      name: 'Ollama models',
      status: 'fail',
      detail:
        'configured model set but the local Ollama daemon is unreachable on :11434 — ' +
        'start it with `brew services start ollama` (run this check on the node)',
    });
    return;
  }

  // Assert the LLM always; assert the embedding model only when the knowledge
  // service actually uses the Ollama provider for it (xenova is in-process).
  const required = [cfg.analysisModel];
  if (cfg.provider === 'ollama' && cfg.embeddingModel) required.push(cfg.embeddingModel);

  const missing = required.filter((m) => !modelPresent(m, health.models));
  if (missing.length > 0) {
    const remedy = missing.map((m) => `ollama pull ${m}`).join(' && ');
    push({
      name: 'Ollama models',
      status: 'fail',
      detail: `not installed: ${missing.join(', ')} — remedy: ${remedy}`,
    });
    return;
  }
  push({ name: 'Ollama models', status: 'ok', detail: `${required.join(', ')} present` });
}

// ---- Phase 4b: SUPABASE_URL sanity (node-local, optional) ---------
//
// The browser-facing auth URLs (API_EXTERNAL_URL, GOTRUE_JWT_ISSUER,
// SUPABASE_PUBLIC_URL) all derive from SUPABASE_URL. A non-local node left at
// the `http://localhost:8000` default silently ships magic-link / callback
// URLs pointing at localhost. Skipped off-node (no .env to read) and on
// --local-only nodes (localhost is correct there). See opuspopuli-node#43.
function verifySupabaseUrlPhase(input: VerifyInput, push: PushVerifyPhase): void {
  if (input.localOnly) {
    return skipLocalOnly('SUPABASE_URL', 'local-only node — localhost:8000 is expected', push);
  }
  if (input.supabaseUrl === undefined) {
    push({
      name: 'SUPABASE_URL',
      status: 'skipped',
      detail: 'run on the node (or pass --repo-dir) so its .env is read',
    });
    return;
  }
  if (input.supabaseUrl === 'http://localhost:8000') {
    push({
      name: 'SUPABASE_URL',
      status: 'warn',
      detail:
        'still http://localhost:8000 on a non-local node — browser-facing auth URLs ' +
        'will point at localhost; set SUPABASE_URL in the node .env to the public URL',
    });
    return;
  }
  push({ name: 'SUPABASE_URL', status: 'ok', detail: input.supabaseUrl });
}

// ---- Phase 4c: backups configured (node-local, optional) ----------
//
// A node with no BACKUPS_DIR_HOST in its .env has no scheduled backups — the
// exact #111 failure mode where a data node ran unprotected. Config-level check
// only (doesn't inspect the container / snapshot freshness). Skipped off-node.
function verifyBackupsPhase(input: VerifyInput, push: PushVerifyPhase): void {
  if (!input.envRead) {
    push({
      name: 'Backups configured',
      status: 'skipped',
      detail: 'run on the node (or pass --repo-dir) so its .env is read',
    });
    return;
  }
  if (!input.backupsDirHost) {
    push({
      name: 'Backups configured',
      status: 'warn',
      detail:
        'no BACKUPS_DIR_HOST in .env — this node has no scheduled DB backups; scraped ' +
        'data is unprotected. Enable with `create-op-node bootstrap --backup`.',
    });
    return;
  }
  push({ name: 'Backups configured', status: 'ok', detail: input.backupsDirHost });
}

/* ---- Disk headroom for retained bulk archives ---------------------- *
 *
 * Bulk civic exports are retained so a published figure can be traced to the
 * bytes it came from. Until opuspopuli#1363 that retention silently stored
 * NOTHING — the bucket and grants existed in no environment — so every
 * existing node has been using zero disk for archives and will now start
 * growing. This check exists because an operator can otherwise finish setup
 * cleanly and fill the disk weeks later with no warning.
 *
 * Sizing comes from the tiered schedule (opuspopuli#1374): newest always, one
 * per month for 12 months, then one per year. At the measured 1.52 GB per
 * CAL-ACCESS export that is ~20 GB in year one and ~26 GB by year five, per
 * region. The floor and target below add headroom for the database, which on
 * a synced California node is itself tens of GB.
 */

/** Per region: the tiered archive schedule's steady state, plus DB headroom. */
const DISK_TARGET_GB_PER_REGION = 50;
/** Per region: below this, archive retention will fail during a sync. */
const DISK_FLOOR_GB_PER_REGION = 25;

async function verifyDiskPhase(input: VerifyInput, deps: VerifyDeps, push: PushVerifyPhase): Promise<void> {
  const name = 'Disk headroom';

  if (!input.repoDir) {
    push({
      name,
      status: 'skipped',
      detail: 'run on the node (or pass --repo-dir) to measure its filesystem',
    });
    return;
  }

  const regions = Math.max(1, input.regionCount ?? 1);
  const targetGb = DISK_TARGET_GB_PER_REGION * regions;
  const floorGb = DISK_FLOOR_GB_PER_REGION * regions;

  let space: DiskSpace;
  try {
    space = await deps.disk(input.repoDir);
  } catch (err) {
    // Unreadable filesystem is not evidence of a full one.
    push({
      name,
      status: 'warn',
      detail: `could not read free space for ${input.repoDir}: ${(err as Error).message}`,
    });
    return;
  }

  const freeGb = space.freeBytes / 1_000_000_000;
  const free = formatGb(space.freeBytes);
  const scope = regions > 1 ? ` for ${regions} regions` : '';

  if (freeGb < floorGb) {
    push({
      name,
      status: 'fail',
      detail:
        `${free} free — below the ${floorGb} GB floor${scope}. Retained bulk ` +
        `archives need ~20 GB per region in the first year (~26 GB by year ` +
        `five) and the database needs more. A sync will fail to archive, and ` +
        `the source does not serve history, so those exports are gone for good.`,
    });
    return;
  }

  if (freeGb < targetGb) {
    push({
      name,
      status: 'warn',
      detail:
        `${free} free — under the ${targetGb} GB recommended${scope}. Enough ` +
        `to run now, but archive retention grows ~1.5 GB per month per region ` +
        `and will reach the floor.`,
    });
    return;
  }

  push({ name, status: 'ok', detail: `${free} free of ${formatGb(space.totalBytes)}` });
}

// ---- Phase 4e: host memory probe (node-local, optional) ------------
//
// The backend asks this probe before loading a model and fails CLOSED when it
// is configured but silent: every AI generation stops (opuspopuli#1435). It
// listens on the node's loopback, so the check is only meaningful on the node.
async function verifyHostMemoryProbePhase(
  input: VerifyInput,
  deps: VerifyDeps,
  push: PushVerifyPhase,
): Promise<void> {
  const name = 'Host memory probe';
  if (!input.envRead) {
    push({ name, status: 'skipped', detail: 'run on the node (or pass --repo-dir) to probe it' });
    return;
  }
  if (input.hostMemoryUrl === '') {
    push({ name, status: 'skipped', detail: 'LLM_HOST_MEMORY_URL is empty in .env — the gate is off' });
    return;
  }
  const remedy =
    `install it with \`${input.repoDir ?? '<node repo>'}/${HOST_MEMORY_PROBE_SCRIPT}\` ` +
    '(or re-run bootstrap); until then no model loads';
  const res = await deps.http({ url: HOST_MEMORY_PROBE_URL });
  if (!res.ok) {
    push({ name, status: 'fail', detail: `${HOST_MEMORY_PROBE_URL}: ${res.reason} — ${remedy}` });
    return;
  }
  const reading = parseHostMemoryBody(res.bodyPreview);
  if (!reading.ok) {
    push({ name, status: 'fail', detail: `${HOST_MEMORY_PROBE_URL}: ${reading.reason} — ${remedy}` });
    return;
  }
  const gib = (reading.reclaimableBytes / 2 ** 30).toFixed(1);
  push({ name, status: 'ok', detail: `${gib} GiB reclaimable` });
}

// ---- Phase 4f: gate's model limit matches Ollama's (node-local) ----
//
// The gate counts the memory Ollama frees by evicting a resident model once
// LLM_HOST_MAX_LOADED_MODELS are loaded. If that differs from Ollama's real
// OLLAMA_MAX_LOADED_MODELS the gate counts evictions that never happen (and
// admits a load that freezes the host) or misses ones that do (and stalls).

/** What compose falls back to when the `.env` has no LLM_HOST_MAX_LOADED_MODELS. */
const COMPOSE_DEFAULT_MAX_LOADED_MODELS = '3';

const MAX_LOADED_PHASE = 'Model limit (gate ↔ Ollama)';

/** Compare the `.env` value (absent = compose default) with Ollama's. Pure. */
export function compareMaxLoadedModels(
  envValue: string | undefined,
  ollama: { value: number; source: string },
): VerifyPhase {
  const name = MAX_LOADED_PHASE;
  const want = String(ollama.value);
  const ollamaSide = `OLLAMA_MAX_LOADED_MODELS=${want} (${ollama.source})`;
  if (envValue === undefined) {
    if (want === COMPOSE_DEFAULT_MAX_LOADED_MODELS) {
      return { name, status: 'ok', detail: `${ollamaSide}; .env unset, compose default ${want} matches` };
    }
    return {
      name,
      status: 'warn',
      detail:
        `LLM_HOST_MAX_LOADED_MODELS absent from .env (older bootstrap; compose defaults to ` +
        `${COMPOSE_DEFAULT_MAX_LOADED_MODELS}) but ${ollamaSide} — re-run create-op-node bootstrap, ` +
        `or set LLM_HOST_MAX_LOADED_MODELS=${want} in the managed block`,
    };
  }
  if (envValue.trim() === want) {
    return { name, status: 'ok', detail: `LLM_HOST_MAX_LOADED_MODELS=${want} matches ${ollamaSide}` };
  }
  return {
    name,
    status: 'fail',
    detail:
      `.env LLM_HOST_MAX_LOADED_MODELS=${envValue} but ${ollamaSide} — the gate will count ` +
      `evictions Ollama doesn't make (or miss ones it does). Re-run create-op-node bootstrap, ` +
      `or set LLM_HOST_MAX_LOADED_MODELS=${want} in the managed block`,
  };
}

async function verifyMaxLoadedModelsPhase(
  input: VerifyInput,
  deps: VerifyDeps,
  push: PushVerifyPhase,
): Promise<void> {
  const name = MAX_LOADED_PHASE;
  if (!input.envRead) {
    push({ name, status: 'skipped', detail: 'run on the node (or pass --repo-dir) so its .env is read' });
    return;
  }
  if (input.hostMemoryUrl === '') {
    push({ name, status: 'skipped', detail: 'LLM_HOST_MEMORY_URL is empty in .env — the gate is off' });
    return;
  }
  const ollama = await deps.maxLoadedModels();
  if (!ollama.ok) {
    push({ name, status: 'fail', detail: ollama.reason });
    return;
  }
  push(compareMaxLoadedModels(input.hostMaxLoadedModels, ollama));
}

// ---- Phase 5: Cloudflare Tunnel status (optional) ------------------
async function verifyCloudflarePhase(input: VerifyInput, deps: VerifyDeps, push: PushVerifyPhase): Promise<void> {
  if (input.localOnly) return skipLocalOnly('Cloudflare Tunnel', 'local-only node — no tunnel', push);
  const cfFields: ReadonlyArray<[string, string | undefined]> = [
    ['--cf-token', input.cf?.token],
    ['--cf-account-id', input.cf?.accountId],
    ['--tunnel-id', input.cf?.tunnelId],
  ];
  const cfSet = cfFields.filter(([, v]) => v !== undefined && v !== '');
  if (cfSet.length === 0) {
    push({
      name: 'Cloudflare Tunnel',
      status: 'skipped',
      detail: 'pass --cf-token + --cf-account-id + --tunnel-id to enable',
    });
    return;
  }
  if (cfSet.length < cfFields.length) {
    // (review S1) Partial config is operator-hostile — they almost certainly
    // meant to enable the check. Warn so the missing flag names are visible.
    const missing = cfFields.filter(([, v]) => v === undefined || v === '').map(([name]) => name).join(', ');
    push({
      name: 'Cloudflare Tunnel',
      status: 'warn',
      detail: `partial CF config — missing ${missing}; check skipped`,
    });
    return;
  }
  const tun = await deps.tunnel({
    token: input.cf!.token!,
    accountId: input.cf!.accountId!,
    tunnelId: input.cf!.tunnelId!,
  });
  if (!tun.ok) {
    push({ name: 'Cloudflare Tunnel', status: 'fail', detail: tun.reason });
  } else if (tun.connections === 0) {
    push({
      name: 'Cloudflare Tunnel',
      status: 'warn',
      detail: `status=${tun.status}, 0 connections — cloudflared on the Studio appears offline`,
    });
  } else {
    push({
      name: 'Cloudflare Tunnel',
      status: 'ok',
      detail: `${tun.connections} connections, status=${tun.status}`,
    });
  }
}

// ---- Phase 6: cosign signature check (optional) --------------------
async function verifyCosignPhase(input: VerifyInput, deps: VerifyDeps, push: PushVerifyPhase): Promise<void> {
  if (input.images.length === 0) {
    push({
      name: 'cosign verify',
      status: 'skipped',
      detail: 'pass --image <ref> (repeatable) to enable',
    });
    return;
  }
  for (const image of input.images) {
    const cos = await deps.cosign({ image });
    if (cos.ok) {
      push({ name: `cosign verify ${image}`, status: 'ok', detail: 'signature valid' });
    } else if (cos.skipped) {
      push({ name: `cosign verify ${image}`, status: 'skipped', detail: cos.reason });
    } else {
      push({ name: `cosign verify ${image}`, status: 'fail', detail: cos.reason });
    }
  }
}

/* ------------------------------------------------------------------ *
 *  CLI wrapper                                                       *
 * ------------------------------------------------------------------ */

function readTokenFile(path: string): string {
  const raw = readFileSync(path, 'utf8').trim();
  if (!raw) throw new Error(`--cf-token-file ${path} was empty`);
  return raw;
}

/**
 * Commander array collector for the repeatable `--image` option. Without an
 * argParser, commander stores only the last value as a plain string, which the
 * cosign phase then iterates character-by-character (verifying "g", "h", "c", …
 * as image refs). Mirrors `collectComposeFile` (#82). See #103.
 */
export function collectImage(value: string, previous: string[] | undefined): string[] {
  return [...(previous ?? []), value];
}

export const verifyCommand = new Command('verify')
  .description(
    'Off-LAN health probe of a live node — TLS, Apollo Federation reachability, GraphQL smoke. ' +
      'Run from anywhere with internet access.',
  )
  .addOption(
    new Option('--domain <domain>', 'Domain to probe (e.g. example.org → checks api.example.org)'),
  )
  .addOption(
    new Option(
      '--region <slug>',
      'Region label set during init (e.g. us-ca); the API is then checked at api-<region>.<domain>',
    ),
  )
  .addOption(
    new Option(
      '--api-host <host>',
      'Override the API hostname (default: api-<region>.<domain>, or api.<domain> without --region)',
    ),
  )
  .addOption(new Option('--cf-token <token>', 'Cloudflare API token (enables tunnel-status probe)'))
  .addOption(
    new Option('--cf-token-file <path>', 'Read CF token from a file (avoids exposing it via ps)'),
  )
  .addOption(new Option('--cf-account-id <id>', 'Cloudflare account ID (required with --cf-token)'))
  .addOption(
    new Option('--tunnel-id <id>', 'Cloudflare Tunnel ID to query (required with --cf-token)'),
  )
  .addOption(
    new Option('--image <ref>', 'Repeatable. Image to cosign-verify (e.g. ghcr.io/opuspopuli/api:tag)')
      .default([] as string[])
      .argParser(collectImage),
  )
  .addOption(
    new Option('--cert-warn-days <n>', 'Warn if cert expires within N days').default('14'),
  )
  .addOption(
    new Option(
      '--analysis-model <model>',
      'Assert this model is present in the local Ollama (catches config↔runtime drift). Defaults to LLM_MODEL from the node .env when run on the node.',
    ),
  )
  .addOption(
    new Option('--embedding-model <model>', 'Also assert this embedding model is present (only checked when --embeddings-provider=ollama).'),
  )
  .addOption(
    new Option('--embeddings-provider <provider>', 'Embeddings provider the node runs; the embedding model is only asserted for `ollama`.').choices(['xenova', 'ollama']),
  )
  .addOption(
    new Option('--repo-dir <path>', "Node repo dir whose .env supplies the model config when --llm-model is omitted (default: cwd)."),
  )
  .addOption(
    new Option(
      '--local-only',
      'Node has no public domain/tunnel — skip the TLS/health/GraphQL/tunnel probes (no domain prompt) and run only the node-local checks (Ollama model presence, cosign).',
    ).default(false),
  )
  .addOption(
    new Option('--show-skipped', 'Include skipped phases in the summary').default(false),
  )
  .action(async (opts: VerifyOptions) => {
    p.intro(pc.bgCyan(pc.black(' create-op-node verify ')));

    const localOnly = opts.localOnly ?? false;
    // A local-only node has no public endpoint, so don't resolve/prompt for a
    // domain — the domain-dependent phases self-skip below.
    const domain = localOnly ? undefined : await resolveDomain(opts);
    const certWarnDays = resolveCertWarnDays(opts);
    const cfToken = resolveCfToken(opts);

    const apiHost = localOnly ? '' : (opts.apiHost ?? defaultApiHost(domain ?? '', opts.region));
    const images = opts.image ?? [];
    const ollama = await resolveOllamaVerifyInput(opts);
    const nodeEnv = await resolveNodeEnvVerifyInput(opts);
    // Fixed phases: TLS, health, GraphQL, Ollama, SUPABASE_URL, Backups,
    // Disk, Host memory probe, Model limit, Cloudflare (10) + cosign (one line
    // when no --image, else one per image). Keep in step with runVerify — the
    // renderer numbers phases against this, so a missed bump prints "[11/10]".
    const totalPhases = 10 + (images.length === 0 ? 1 : images.length);

    const report = await runVerifyWithSpinner({
      apiHost,
      certWarnDays,
      cfToken,
      opts,
      images,
      totalPhases,
      localOnly,
      envRead: nodeEnv.envRead,
      // Same trust gate as `envRead`: only measure a directory we have
      // established is a node repo, so an unrelated cwd reports `skipped`
      // rather than the free space of some other filesystem.
      ...(nodeEnv.repoDir !== undefined ? { repoDir: nodeEnv.repoDir } : {}),
      ...(ollama ? { ollama } : {}),
      ...(nodeEnv.supabaseUrl !== undefined ? { supabaseUrl: nodeEnv.supabaseUrl } : {}),
      ...(nodeEnv.backupsDirHost !== undefined ? { backupsDirHost: nodeEnv.backupsDirHost } : {}),
      ...(nodeEnv.hostMemoryUrl !== undefined ? { hostMemoryUrl: nodeEnv.hostMemoryUrl } : {}),
      ...(nodeEnv.hostMaxLoadedModels !== undefined
        ? { hostMaxLoadedModels: nodeEnv.hostMaxLoadedModels }
        : {}),
    });

    renderVerifySummary(report, { opts, totalPhases });
    reportVerifyOutcome(report);
  });

function phaseIcon(ph: VerifyPhase): string {
  switch (ph.status) {
    case 'ok': return pc.green('✓');
    case 'warn': return pc.yellow('⚠');
    case 'skipped': return pc.dim('·');
    case 'fail': return pc.red('✗');
  }
}

function phaseColor(status: VerifyPhase['status']): (text: string) => string {
  switch (status) {
    case 'ok': return pc.green;
    case 'warn': return pc.yellow;
    case 'skipped': return pc.dim;
    case 'fail': return pc.red;
  }
}

function formatPhaseLine(prefix: string, ph: VerifyPhase): string {
  const icon = phaseIcon(ph);
  const colorize = phaseColor(ph.status);
  return colorize(`${icon} ${prefix}: ${ph.detail}`);
}

// ----------------------------------------------------------------------------
// Verify command phases
// ----------------------------------------------------------------------------
// The action delegates to these so no single function exceeds the
// cognitive-complexity budget. Behavior-preserving: interactive prompts,
// spinners, and process.exit calls are relocated verbatim.

async function resolveDomain(opts: VerifyOptions): Promise<string> {
  const domain = opts.domain
    ? opts.domain
    : unwrap(
        await p.text({
          message: 'Public domain of the node?',
          placeholder: 'yournode.example.org',
          validate: (v) =>
            DOMAIN_RE.test(v ?? '') ? undefined : 'lowercase letters, digits, hyphens, dots; must contain a dot and a TLD',
        }),
      );
  if (!DOMAIN_RE.test(domain)) {
    p.cancel(`--domain ${JSON.stringify(domain)} doesn't look like a domain.`);
    process.exit(2);
  }
  return domain;
}

// (review B1) Validate --cert-warn-days to a non-negative integer.
function resolveCertWarnDays(opts: VerifyOptions): number {
  const rawDays = opts.certWarnDays ?? '14';
  const certWarnDays = Number.parseInt(rawDays, 10);
  if (!Number.isFinite(certWarnDays) || certWarnDays < 0 || !/^\d+$/.test(rawDays)) {
    p.cancel(`--cert-warn-days must be a non-negative integer (got ${JSON.stringify(rawDays)}).`);
    process.exit(2);
  }
  return certWarnDays;
}

// Resolve the CF token from --cf-token or --cf-token-file (mutually exclusive).
function resolveCfToken(opts: VerifyOptions): string | undefined {
  if (opts.cfToken && opts.cfTokenFile) {
    p.cancel('Pass either --cf-token or --cf-token-file, not both.');
    process.exit(2);
  }
  if (opts.cfToken) return opts.cfToken;
  if (!opts.cfTokenFile) return undefined;
  try {
    return readTokenFile(opts.cfTokenFile);
  } catch (err) {
    p.cancel((err as Error).message);
    process.exit(2);
  }
}

/** Narrow an arbitrary `.env` string to a known provider, or undefined. */
function normalizeProvider(v: string | undefined): EmbeddingsProvider | undefined {
  return v === 'ollama' || v === 'xenova' ? v : undefined;
}

/**
 * Merge CLI flags over the node `.env` config, per field. A flag always wins
 * over the file for its own field, but a field the flag omits still falls back
 * to `.env` — so `--llm-model foo` on the node still picks up the provider /
 * embedding model from `.env`. Undefined when no model resolves at all (the
 * phase then skips). Pure — unit-tested independently of the filesystem.
 */
export function mergeOllamaModelConfig(
  opts: Pick<VerifyOptions, 'analysisModel' | 'embeddingModel' | 'embeddingsProvider'>,
  envCfg: NodeEnvModelConfig,
): VerifyInput['ollama'] {
  const analysisModel = opts.analysisModel ?? envCfg.analysisModel;
  if (!analysisModel) return undefined;
  const embeddingModel = opts.embeddingModel ?? envCfg.embeddingModel;
  const provider = normalizeProvider(opts.embeddingsProvider ?? envCfg.embeddingsProvider);
  return {
    analysisModel,
    ...(embeddingModel ? { embeddingModel } : {}),
    ...(provider ? { provider } : {}),
  };
}

// Resolve the model config the Ollama presence phase asserts. Reads the node
// `.env` (single source of truth written by bootstrap) and merges flags over
// it per field. The `.env` is only read from a dir we trust — an explicit
// --repo-dir, or a cwd that actually looks like a node repo — so a stray
// `.env` in an unrelated cwd can't trigger a localhost probe (false fail).
async function resolveOllamaVerifyInput(opts: VerifyOptions): Promise<VerifyInput['ollama']> {
  const explicit = opts.repoDir !== undefined;
  const dir = opts.repoDir ?? process.cwd();
  const envCfg: NodeEnvModelConfig =
    explicit || (await looksLikeNodeRepo(dir)) ? await readEnvModelConfig(dir) : {};

  // Surface a typo'd EMBEDDINGS_PROVIDER instead of silently skipping the
  // embedding-model check (only the .env can carry a bad value — the flag is
  // constrained by commander `.choices`).
  if (
    opts.embeddingsProvider === undefined &&
    envCfg.embeddingsProvider !== undefined &&
    normalizeProvider(envCfg.embeddingsProvider) === undefined
  ) {
    p.note(
      `${pc.yellow('⚠')} Unrecognized EMBEDDINGS_PROVIDER=${envCfg.embeddingsProvider} in .env — expected xenova|ollama; the embedding-model check is disabled.`,
      'verify',
    );
  }

  return mergeOllamaModelConfig(opts, envCfg);
}

// Read node `.env`-derived verify inputs (SUPABASE_URL + BACKUPS_DIR_HOST) in a
// single pass. Same node-repo gating as the Ollama resolver so an unrelated cwd
// never trips a false warn; `envRead` tells the phases whether the .env was seen.
async function resolveNodeEnvVerifyInput(
  opts: VerifyOptions,
): Promise<{
  envRead: boolean;
  supabaseUrl?: string;
  backupsDirHost?: string;
  repoDir?: string;
  hostMemoryUrl?: string;
  hostMaxLoadedModels?: string;
}> {
  const explicit = opts.repoDir !== undefined;
  const dir = opts.repoDir ?? process.cwd();
  if (!explicit && !(await looksLikeNodeRepo(dir))) return { envRead: false };
  const cfg = await readEnvModelConfig(dir);
  return {
    repoDir: dir,
    envRead: true,
    ...(cfg.supabaseUrl !== undefined ? { supabaseUrl: cfg.supabaseUrl } : {}),
    ...(cfg.backupsDirHost !== undefined ? { backupsDirHost: cfg.backupsDirHost } : {}),
    ...(cfg.hostMemoryUrl !== undefined ? { hostMemoryUrl: cfg.hostMemoryUrl } : {}),
    ...(cfg.hostMaxLoadedModels !== undefined ? { hostMaxLoadedModels: cfg.hostMaxLoadedModels } : {}),
  };
}

// Run the checks behind a single spinner that advances per phase.
async function runVerifyWithSpinner(args: {
  apiHost: string;
  certWarnDays: number;
  cfToken: string | undefined;
  opts: VerifyOptions;
  images: string[];
  totalPhases: number;
  localOnly: boolean;
  ollama?: VerifyInput['ollama'];
  envRead?: boolean;
  supabaseUrl?: string;
  backupsDirHost?: string;
  repoDir?: string;
  hostMemoryUrl?: string;
  hostMaxLoadedModels?: string;
}): Promise<VerifyReport> {
  const {
    apiHost,
    certWarnDays,
    cfToken,
    opts,
    images,
    totalPhases,
    localOnly,
    ollama,
    envRead,
    supabaseUrl,
    backupsDirHost,
    repoDir,
    hostMemoryUrl,
    hostMaxLoadedModels,
  } = args;

  let phaseIndex = 0;
  let activeSpin: ReturnType<typeof p.spinner> | null = null;
  const renderPhase = (ph: VerifyPhase): void => {
    phaseIndex++;
    const prefix = `[${phaseIndex}/${totalPhases}] ${ph.name}`;
    activeSpin?.stop(formatPhaseLine(prefix, ph));
    activeSpin = null;
  };

  const deps: VerifyDeps = { ...DEFAULT_DEPS, onPhase: renderPhase };

  activeSpin = p.spinner();
  activeSpin.start('Running checks…');

  const report = await runVerify(
    {
      apiHost,
      certWarnDays,
      cf: {
        ...(cfToken ? { token: cfToken } : {}),
        ...(opts.cfAccountId ? { accountId: opts.cfAccountId } : {}),
        ...(opts.tunnelId ? { tunnelId: opts.tunnelId } : {}),
      },
      images,
      localOnly,
      ...(envRead !== undefined ? { envRead } : {}),
      ...(ollama ? { ollama } : {}),
      ...(supabaseUrl !== undefined ? { supabaseUrl } : {}),
      ...(backupsDirHost !== undefined ? { backupsDirHost } : {}),
      ...(repoDir !== undefined ? { repoDir } : {}),
      ...(hostMemoryUrl !== undefined ? { hostMemoryUrl } : {}),
      ...(hostMaxLoadedModels !== undefined ? { hostMaxLoadedModels } : {}),
    },
    deps,
  );
  // If `runVerify` finished without firing onPhase for some pathological
  // reason, stop the spinner cleanly.
  activeSpin?.stop('Done.');
  return report;
}

// Render the per-phase summary note (hiding skipped phases unless asked).
function renderVerifySummary(
  report: VerifyReport,
  args: { opts: VerifyOptions; totalPhases: number },
): void {
  const { opts, totalPhases } = args;
  const visible = (opts.showSkipped ?? false)
    ? report.phases
    : report.phases.filter((ph) => ph.status !== 'skipped');
  const lines = visible.map((ph) => {
    const idx = report.phases.indexOf(ph) + 1;
    return `${phaseIcon(ph)} [${idx}/${totalPhases}] ${ph.name}: ${pc.dim(ph.detail)}`;
  });
  const skippedCount = report.phases.length - visible.length;
  if (skippedCount > 0 && !opts.showSkipped) {
    lines.push(pc.dim(`· ${skippedCount} phase${skippedCount === 1 ? '' : 's'} skipped (run with --show-skipped to see them)`));
  }
  p.note(lines.join('\n'), 'Summary');
}

// Final outro + exit code from the phase report.
function reportVerifyOutcome(report: VerifyReport): void {
  const summary = summarize(report);
  if (!summary.ok) {
    p.outro(pc.red(`${summary.failed} check${summary.failed === 1 ? '' : 's'} failed.`));
    process.exit(1);
  }
  if (summary.warned === 0) {
    p.outro(pc.green('All checks passed.'));
  } else {
    p.outro(pc.yellow(`Passed with ${summary.warned} warning${summary.warned === 1 ? '' : 's'}.`));
  }
}
