import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

import { Command, Option } from 'commander';
import * as p from '@clack/prompts';
import pc from 'picocolors';

import {
  PGSODIUM_KEY_RE,
  SAFE_LAUNCHCTL_VALUE_RE,
  SAFE_URL_RE,
  TUNNEL_TOKEN_RE,
  URL_SAFE_PASSWORD_RE,
  WELL_KNOWN_GATEWAY_HMAC_SECRET,
} from '../lib/constants.js';
import {
  detectBrew,
  HOMEBREW_INSTALL_COMMAND,
  installPackages,
  STUDIO_PACKAGES,
} from '../lib/homebrew.js';
import {
  detectUnifiedMemoryGB,
  disableDiskSleep,
  enableAutoRestartOnPowerFailure,
  inspectSystem,
} from '../lib/macos.js';
import {
  detectKeychain,
  isKeychainLocked,
  isSshSession,
  readSecret,
  saveSecret,
  unlockKeychain,
  type SecretAccount,
} from '../lib/keychain.js';
import {
  generateDashboardPassword,
  generateGatewayHmacSecret,
  generateGrafanaAdminPassword,
  generateHmacApiKey,
  generateJwtSecret,
  generatePgsodiumRootKey,
  generatePostgresPassword,
  renderApiKeys,
  signSupabaseJwt,
  verifySupabaseJwt,
} from '../lib/secrets.js';
import { setupLaunchAgent } from '../lib/launchagent.js';
import { installOpComposeWrapper } from '../lib/op-compose-install.js';
import {
  composeConfigImages,
  composePull,
  composeRemoveService,
  composeUp,
  filterVerifiableImages,
  loginToGhcr,
  waitForHealthy,
  type ComposeOptions,
} from '../lib/docker.js';
import { cosignVerifyImage } from '../lib/cosign.js';
import {
  DEFAULT_EMBEDDING_MODEL,
  DEFAULT_EMBEDDINGS_PROVIDER,
  DEFAULT_LLM_MODEL,
  RECOMMENDED_INGESTION_MODEL,
  checkOllamaHealth,
  detectOllamaMaxLoadedModels,
  probeHostDockerInternal,
  setupModels,
  startOllamaService,
  type EmbeddingsProvider,
} from '../lib/ollama.js';
import { writeManagedEnv } from '../lib/env-file.js';
import { installHostMemoryProbe, type ProbeScriptOutcome } from '../lib/host-memory-probe.js';
import { locateOrCloneRepo, type LocateOutcome } from '../lib/noderepo.js';
import { safeExeca } from '../lib/exec.js';
import { unwrap } from '../lib/prompts.js';
import { assertNever } from '../lib/assert.js';

/** Compose profile set used in production mode — activates cloudflared. */
const PUBLIC_PROFILES = ['public'] as const;
/** Compose profile set used in --local-only mode — keeps cloudflared down
 *  via the template's profile gating. */
const LOCAL_PROFILES = [] as const;

/** Node deployment topology — selects which docker compose stack(s) +
 *  Keychain entries bootstrap provisions.
 *
 *  - `region` — standard region node (civic data for one region). Connects
 *    to a REMOTE prompt-service via PROMPT_SERVICE_URL. The HMAC key for
 *    that remote service is issued by the prompts team and pasted in;
 *    bootstrap stores it under the same Keychain account as the colocated
 *    case so the wrapper exports it transparently. This is the production
 *    default for any operator who isn't on the prompts team.
 *
 *  - `region-with-prompts` — region node + colocated prompt-service overlay
 *    (the us-ca / team / dev case). Bootstrap generates a local HMAC key,
 *    a prompt-service admin key, and a prompts-db password — all stored
 *    in Keychain — and the op-compose wrapper exports them so the
 *    `docker-compose-prompt-service.yml` overlay can layer on top.
 *
 *  - `prompts-only` — STUB. Reserved for when the prompts team deploys the
 *    central prompts.opuspopuli.org instance. No region services; only the
 *    prompt-service + its DB. Bootstrap currently exits with a "not yet
 *    implemented" message — the flag exists so the CLI surface is stable
 *    for the future deployment.
 */
type NodeType = 'region' | 'region-with-prompts' | 'prompts-only';

interface BootstrapOptions {
  region?: string;
  owner?: string;
  repoDir?: string;
  composeFile?: string[];
  envFile?: string;
  skipBrew?: boolean;
  skipLaunchAgent?: boolean;
  skipOllama?: boolean;
  skipStack?: boolean;
  localOnly?: boolean;
  analysisModel?: string;
  /** Ingestion-lane model. Absent = the lane runs on `analysisModel` (§6.4). */
  ingestionModel?: string;
  embeddingModel?: string;
  embeddingsProvider?: EmbeddingsProvider;
  /** Public-facing Supabase URL. Defaults to `http://localhost:8000` in
   *  --local-only mode, otherwise `https://supabase.<domain>` — operator
   *  can override with --supabase-url. */
  supabaseUrl?: string;
  /** Bypass the fail-closed cosign signature gate before `compose pull`.
   *  Not recommended — trusts the registry contents unverified. */
  skipSignatureCheck?: boolean;
  /** Override the cosign certificate-identity regexp used to verify images
   *  (e.g. after a workflow rename). Escape valve for the pinned default. */
  certificateIdentityRegexp?: string;
  /** Selects which deployment stack to provision. Defaults to `region`. */
  nodeType?: NodeType;
  /** For `--node-type region` (remote prompt-service): the URL of the
   *  central prompt-service the backend should call. Defaults to
   *  `https://prompts.opuspopuli.org`. Ignored in `region-with-prompts`
   *  (the overlay pins it to the in-network hostname). */
  promptServiceUrl?: string;
  /** Tri-state: `true`=--backup, `false`=--no-backup, `undefined`=neither →
   *  interactive prompt (or hard error under --yes). Controls whether the
   *  backup overlay is provisioned + scheduled (#111). */
  backup?: boolean;
  /** Host path for backup snapshots (BACKUPS_DIR_HOST). Required when backups
   *  are enabled; prompted for when unset interactively. */
  backupsDir?: string;
  /** 5-field cron for the scheduled backup. Default `0 3 * * *`. */
  backupSchedule?: string;
  /** Days of snapshots to retain. Default 7. */
  backupRetentionDays?: string;
  /** Tri-state, mirroring `backup`: `true`=--grafana-tailnet,
   *  `false`=--no-grafana-tailnet, `undefined`=neither → interactive prompt
   *  (or the safe loopback default under --yes). */
  grafanaTailnet?: boolean;
  yes?: boolean;
}

export const bootstrapCommand = new Command('bootstrap')
  .description(
    'Configure the Mac Studio and bring the stack up. Run this on the Studio itself, after `init` has finished on your laptop.',
  )
  .addOption(new Option('--region <slug>', 'Region label set during init (e.g. us-ca)'))
  .addOption(new Option('--owner <owner>', 'GitHub owner for the node repo').default('OpusPopuli'))
  .addOption(new Option('--repo-dir <path>', 'Explicit path to a checked-out node repo (overrides cwd + clone)'))
  .addOption(
    new Option(
      '--compose-file <path>',
      'Repeatable. Compose file relative to repo root. Default: prod, plus the backup overlay when backups are enabled (see --backup).',
    ).argParser(collectComposeFile),
  )
  .addOption(new Option('--env-file <path>', 'Compose --env-file. Default: .env.production'))
  .addOption(new Option('--skip-brew', "Skip the Homebrew package install pass").default(false))
  .addOption(
    new Option(
      '--skip-launch-agent',
      "Skip the LaunchAgent setup (assumes one is already in place)",
    ).default(false),
  )
  .addOption(new Option('--skip-ollama', "Skip the Ollama model pull + warm").default(false))
  .addOption(
    new Option(
      '--analysis-model <model>',
      `Ollama model for the ANALYSIS lane — proposition analysis, minutes summaries, bios, RAG. Named for its job like every other model flag; written to the node as LLM_ANALYSIS_MODEL. Default: ${DEFAULT_LLM_MODEL}. Examples: \`llama3.3:70b\`, \`qwen2.5:72b\`. Memory sizing table: docs/docker-resources.md in the opuspopuli-node template (or your region repo's checkout).`,
    ),
  )
  .addOption(
    new Option(
      '--ingestion-model <model>',
      `Ollama model for the INGESTION lane: structural analysis, civics extraction, detail crawling, PDF extraction (opuspopuli roadmap §6.4). Omit and those run on --llm-model exactly as before — this is opt-in, unlike the vision model, because ingestion works fine on the analysis model and simply costs more than it needs to. Recommended: ${RECOMMENDED_INGESTION_MODEL}. Ingestion is throughput-bound structured extraction across far more documents than analysis, where reliable JSON matters and verbatim fidelity does not, so a smaller model does the same job roughly 10x cheaper. Pulls and warms a SECOND model; both resident on one host is what degrades throughput under memory pressure.`,
    ),
  )
  .addOption(
    new Option(
      '--embedding-model <model>',
      `Ollama embedding model. Default: ${DEFAULT_EMBEDDING_MODEL}. Used by the knowledge, region and documents services; only takes effect with EMBEDDINGS_PROVIDER=ollama (otherwise embeddings are computed in-process via xenova). Must produce 768-dimension vectors — a mismatch with the pgvector columns refuses to boot.`,
    ),
  )
  .addOption(
    new Option(
      '--embeddings-provider <provider>',
      `Where embeddings are computed. Default: ${DEFAULT_EMBEDDINGS_PROVIDER} (host daemon, using the embedding model above — the model the platform's Spanish retrieval was calibrated on). \`xenova\` computes them in-process instead, needing no model pull, but is English-first. Written to the node's .env as the single source of truth.`,
    ).choices(['xenova', 'ollama']),
  )
  .addOption(
    new Option(
      '--supabase-url <url>',
      'Public-facing Supabase URL (what browsers + microservices use). Default: `http://localhost:8000` in --local-only mode, otherwise `https://supabase.<domain>` (which the operator can override).',
    ),
  )
  .addOption(
    new Option(
      '--node-type <type>',
      'Deployment topology. `region` (default) = region node connecting to remote prompt-service. `region-with-prompts` = region node + colocated prompt-service overlay (team/dev use). `prompts-only` = future stub for the central prompts deployment.',
    ).choices(['region', 'region-with-prompts', 'prompts-only']),
  )
  .addOption(
    new Option(
      '--prompt-service-url <url>',
      "Remote prompt-service URL. Only meaningful for --node-type=region (default: https://prompts.opuspopuli.org). Ignored for --node-type=region-with-prompts (the overlay pins it to http://opuspopuli-prompts:3210).",
    ),
  )
  .addOption(
    new Option(
      '--backup',
      'Provision + schedule the DB backup overlay. Omit both --backup/--no-backup to be prompted (required under --yes).',
    ),
  )
  .addOption(new Option('--no-backup', 'Do NOT provision the backup overlay (node runs unprotected).'))
  .addOption(
    new Option(
      '--backups-dir <path>',
      'Host path for backup snapshots (BACKUPS_DIR_HOST). Required when backups are enabled; prompted for when unset. Prefer a separate external drive.',
    ),
  )
  .addOption(
    new Option(
      '--backup-schedule <cron>',
      'Cron (5 fields) for the scheduled backup. Default: `0 3 * * *` (daily 3 AM, node TZ).',
    ),
  )
  .addOption(
    new Option('--backup-retention-days <n>', 'Days of snapshots to keep. Default: 7.'),
  )
  .addOption(
    new Option(
      '--grafana-tailnet',
      "Bind Grafana to this node's Tailscale IP so the dashboard is reachable from the tailnet. Default is loopback-only.",
    ),
  )
  .addOption(
    new Option('--no-grafana-tailnet', 'Keep Grafana loopback-only (the default).'),
  )
  .addOption(new Option('--skip-stack', "Stop before `docker compose pull && up`").default(false))
  .addOption(
    new Option(
      '--skip-signature-check',
      'Bypass the fail-closed cosign verification of opuspopuli images before pull (NOT recommended — trusts the registry unverified).',
    ).default(false),
  )
  .addOption(
    new Option(
      '--certificate-identity-regexp <regexp>',
      'Override the cosign certificate-identity regexp used to verify images (escape valve for the pinned default).',
    ),
  )
  .addOption(
    new Option(
      '--local-only',
      "Run for local dev / testing: no Tunnel token required, cloudflared stays down. Auto-generates the pgsodium key if not in Keychain (init unnecessary).",
    ).default(false),
  )
  .addOption(new Option('-y, --yes', 'Skip confirmation prompts').default(false))
  .action(async (opts: BootstrapOptions) => {
    p.intro(pc.bgCyan(pc.black(' create-op-node bootstrap ')));

    const nodeType = await selectNodeType(opts);
    const region = await resolveRegion(opts);
    const owner = opts.owner ?? 'OpusPopuli';
    const repoName = `opuspopuli-node-${region}`;
    const backup = await resolveBackupConfig(opts);
    const grafanaBindAddr = await resolveGrafanaBindAddr(opts);
    const composeFile = opts.composeFile ?? defaultComposeFiles(backup.enabled);

    // Model selection: flags override > interactive prompt > defaults. The
    // resolved values flow to both Ollama (pull + warm) and the LaunchAgent
    // (LLM_MODEL / EMBEDDINGS_OLLAMA_MODEL). bootstrap is the source of truth for
    // what model runs. (N3)
    const analysisModelChoice = opts.analysisModel ?? (await selectLlmModel(opts));
    const [embeddingModel, analysisModel] = resolveModels({
      analysisModel: analysisModelChoice,
      ...(opts.embeddingModel !== undefined ? { embeddingModel: opts.embeddingModel } : {}),
    });
    const embeddingsProvider = opts.embeddingsProvider ?? DEFAULT_EMBEDDINGS_PROVIDER;

    // ---- Phases 1–4: system checks, Homebrew, auth, locate repo ----
    await runSystemChecksPhase();
    await runBrewPhase(opts);
    await ensureGhAuth();
    await promptTailscaleSignin();
    const repoPath = await locateRegionRepoPhase(opts, owner, repoName);

    // ---- Phase 5: secrets (Keychain unlock, load/generate, URLs) ----
    await unlockKeychainPhase();

    const secrets = await collectSecretsPhase({ region, nodeType, opts });
    await runLaunchAgentPhase({ opts, secrets });
    await installWrapperPhase({ repoPath, region, promptServiceUrl: secrets.promptServiceUrl });
    await loginGhcrPhase();
    await runOllamaPhase({
      opts,
      embeddingModel,
      analysisModel,
      ...(opts.ingestionModel ? { ingestionModel: opts.ingestionModel } : {}),
      embeddingsProvider,
    });
    // Before the stack: the backend fails closed (no model loads) when the
    // probe URL is set and nothing answers.
    await runHostMemoryProbePhase(repoPath);
    const hostMaxLoadedModels = await resolveHostMaxLoadedModels();
    await runEnvFilePhase({
      repoPath,
      hostMaxLoadedModels,
      analysisModel,
      ...(opts.ingestionModel ? { ingestionModel: opts.ingestionModel } : {}),
      embeddingModel,
      embeddingsProvider,
      localOnly: Boolean(opts.localOnly),
      supabaseUrl: secrets.supabaseUrl,
      backup,
      ...(grafanaBindAddr ? { grafanaBindAddr } : {}),
    });
    await runStackPhase({ opts, repoPath, region, composeFile, secrets });
  });

// ----------------------------------------------------------------------------
// Bootstrap phases
// ----------------------------------------------------------------------------
// The command action delegates to these phase helpers so no single function
// exceeds the cognitive-complexity budget. Each is behavior-preserving — the
// interactive prompts, spinners, and `process.exit` calls are relocated
// verbatim, not changed. The orchestrator threads values through explicitly.

interface CollectedSecrets {
  pgsodiumKey: string;
  tunnelToken: string | undefined;
  postgresPassword: string;
  jwtSecret: string;
  supabaseAnonKey: string;
  supabaseServiceRoleKey: string;
  dashboardPassword: string;
  /** API Gateway HMAC secret — signs gateway→microservice requests. Real
   *  per-node value; MUST NOT equal WELL_KNOWN_GATEWAY_HMAC_SECRET on a
   *  Tunnel-exposed node. */
  gatewayHmacSecret: string;
  /** Grafana admin password — overrides the `admin`/`admin` compose default. */
  grafanaAdminPassword: string;
  promptServiceUrl: string;
  supabaseUrl: string;
  /** prompt-service overlay secrets. Present for `--node-type
   *  region-with-prompts` (all three) and, for `region`, just the API key used
   *  to authenticate to the REMOTE prompt-service. These mirror what the
   *  op-compose wrapper exports so bootstrap's OWN compose calls can process
   *  the prompt-service overlay instead of failing on `${PROMPTS_DB_PASSWORD:?}`.
   *  (#90) */
  promptsDbPassword?: string;
  promptServiceApiKey?: string;
  /** `<region>:<key>` — the value prompt-service reads as its API_KEYS list. */
  promptServiceApiKeys?: string;
  promptServiceAdminApiKeys?: string;
}

// Default compose file set by mode (review S4): production runs the
// backup stack (restic / rclone) alongside the main stack; local-only
// skips it (don't burn dev-machine disk on backups; don't try to push
// to an R2 bucket that may not exist). Operator can still override
// with explicit --compose-file flags.
// The backup overlay is included based on the operator's explicit backup
// choice, NOT on --local-only. Coupling backups to tunnel-presence was the
// #111 bug: a --local-only node holding the real corpus shipped unprotected.
function defaultComposeFiles(backupEnabled: boolean): string[] {
  const files = ['docker-compose-prod.yml'];
  if (backupEnabled) files.push('docker-compose-backup.yml');
  return files;
}

const DEFAULT_BACKUP_SCHEDULE = '0 3 * * *';
const DEFAULT_RETENTION_DAYS = '7';
/** 5-field cron (m h dom mon dow). */
const CRON_RE = /^\S+ \S+ \S+ \S+ \S+$/;

interface BackupConfig {
  enabled: boolean;
  backupsDirHost?: string;
  schedule: string;
  retentionDays: string;
}

/** Resolve the enable/disable decision: explicit flag wins; else prompt (no
 *  safe default — the operator must choose); else hard-error under --yes. */
async function resolveBackupEnabled(opts: BootstrapOptions): Promise<boolean> {
  if (opts.backup === true) return true;
  if (opts.backup === false) return false;
  if (opts.yes) {
    p.cancel(
      'Backups require an explicit choice under --yes: pass --backup or --no-backup.',
    );
    process.exit(1);
  }
  const choice = unwrap(
    await p.select({
      message: 'Enable scheduled database backups? (protects your scraped data)',
      options: [
        { value: true, label: 'Yes — nightly backups (recommended)' },
        { value: false, label: 'No — run this node without backups' },
      ],
    }),
  );
  return choice as boolean;
}

/** Backup snapshot destination — flag wins; else prompt (no silent default);
 *  hard-error under --yes when unset. Warns (never blocks) if it looks like the
 *  same disk as Docker's data. */
async function resolveBackupsDir(opts: BootstrapOptions): Promise<string> {
  if (opts.backupsDir) return opts.backupsDir;
  if (opts.yes) {
    p.cancel('Backups enabled but --backups-dir is unset (required under --yes).');
    process.exit(1);
  }
  const dir = unwrap(
    await p.text({
      message:
        'Backup destination (host path). Prefer a SEPARATE external drive — a path on the internal disk survives corruption/bad-migrations but NOT disk failure.',
      placeholder: '/Volumes/T9/opuspopuli-backups',
      validate: (v) =>
        v && v.trim().startsWith('/') ? undefined : 'Enter an absolute host path (starts with /).',
    }),
  ) as string;
  return dir.trim();
}

/** Tailscale's IPv4 for this node, or undefined when Tailscale isn't present.
 *  The macOS app ships the CLI inside the bundle, so check both locations. */
function detectTailscaleIp(): string | undefined {
  const candidates = ['tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'];
  for (const bin of candidates) {
    try {
      const out = execFileSync(bin, ['ip', '-4'], {
        encoding: 'utf8',
        timeout: 5000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      const ip = out.split('\n')[0]?.trim();
      if (ip && /^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return ip;
    } catch {
      // Not installed at this path, or not logged in — try the next candidate.
    }
  }
  return undefined;
}

/** Decide what Grafana's port binds to.
 *
 *  Loopback is the default and stays the default: an observability dashboard
 *  reachable from other machines is a deliberate choice, not something a
 *  bootstrap should switch on because it happened to find Tailscale. Returns
 *  undefined to leave the key unset, so the compose default applies. */
async function resolveGrafanaBindAddr(opts: BootstrapOptions): Promise<string | undefined> {
  if (opts.grafanaTailnet === false) return undefined;

  const ip = detectTailscaleIp();
  if (!ip) {
    if (opts.grafanaTailnet === true) {
      p.cancel('--grafana-tailnet was passed but no Tailscale IPv4 was found (is Tailscale running and logged in?).');
      process.exit(1);
    }
    return undefined;
  }

  if (opts.grafanaTailnet === true) return ip;
  // --yes must not silently widen exposure, so it takes the safe branch.
  if (opts.yes) return undefined;

  const expose = unwrap(
    await p.confirm({
      message:
        `Expose Grafana on the tailnet at ${ip}:3101? Otherwise it stays loopback-only ` +
        '(reachable from this machine, or through an SSH tunnel).',
      initialValue: false,
    }),
  ) as boolean;
  return expose ? ip : undefined;
}

async function resolveBackupConfig(opts: BootstrapOptions): Promise<BackupConfig> {
  const enabled = await resolveBackupEnabled(opts);
  const schedule = opts.backupSchedule ?? DEFAULT_BACKUP_SCHEDULE;
  if (!CRON_RE.test(schedule)) {
    p.cancel(`--backup-schedule ${JSON.stringify(schedule)} is not a 5-field cron (m h dom mon dow).`);
    process.exit(1);
  }
  const retentionDays = opts.backupRetentionDays ?? DEFAULT_RETENTION_DAYS;
  if (!/^\d+$/.test(retentionDays)) {
    p.cancel(`--backup-retention-days ${JSON.stringify(retentionDays)} must be a positive integer.`);
    process.exit(1);
  }
  if (!enabled) return { enabled, schedule, retentionDays };
  const backupsDirHost = await resolveBackupsDir(opts);
  return { enabled, backupsDirHost, schedule, retentionDays };
}

// Node type selects which stack to provision. Default is `region` — the
// common case for any operator who isn't on the prompts team.
// `region-with-prompts` covers the team/dev case where the operator runs
// prompt-service alongside the region stack. `prompts-only` is a documented
// stub for the future central prompts deployment — exits early to keep the
// CLI surface stable now.
async function selectNodeType(opts: BootstrapOptions): Promise<NodeType> {
  const nodeType: NodeType = opts.nodeType
    ? opts.nodeType
    : (unwrap(
        await p.select({
          message: 'What kind of node are you provisioning?',
          options: [
            {
              value: 'region',
              label: 'Region node (civic data for one region, remote prompt-service)',
            },
            {
              value: 'region-with-prompts',
              label: 'Region + colocated prompt-service (team / dev)',
            },
            {
              value: 'prompts-only',
              label: 'Prompt-service node (central prompts deployment — future)',
            },
          ],
          initialValue: 'region',
        }),
      ) as NodeType);

  if (nodeType === 'prompts-only') {
    p.cancel(
      'prompts-only node deployment is not yet implemented. ' +
        'This flag exists so the CLI surface is stable for when the prompts team ' +
        'deploys the central prompts.opuspopuli.org instance — but the deployment ' +
        'stack (compose file, healthchecks, observability) is filled in later, ' +
        'when there is an actual central prompt-service to deploy.',
    );
    process.exit(1);
  }
  return nodeType;
}

// Region label (required to find Keychain items + repo name).
async function resolveRegion(opts: BootstrapOptions): Promise<string> {
  return opts.region
    ? opts.region
    : unwrap(
        await p.text({
          message: 'Region label (the slug used during init — e.g. us-ca)?',
          placeholder: 'us-ca',
          validate: (v) =>
            /^[a-z0-9-]{2,32}$/.test(v ?? '') ? undefined : 'lowercase letters, digits, hyphens; 2–32 chars',
        }),
      );
}

// ---- Phase 1: macOS sanity ----
async function runSystemChecksPhase(): Promise<void> {
  const sysSpin = p.spinner();
  sysSpin.start('Inspecting macOS…');
  const snap = await inspectSystem();
  sysSpin.stop(pc.green('✓ macOS inspected.'));

  if (!snap.isAppleSilicon) {
    p.cancel(
      `Bootstrap requires an Apple Silicon Mac (the runbook targets M-series). Detected: ${snap.osVersion ?? 'unknown'} (uname -m != arm64).`,
    );
    process.exit(1);
  }

  p.note(
    [
      `Hostname:                 ${pc.cyan(snap.hostname)}`,
      `macOS:                    ${pc.cyan(snap.osVersion ?? '(sw_vers failed)')}`,
      `Auto-restart on power:    ${kvBool(snap.autoRestartOnPowerFailure)}`,
      `Disk sleep disabled:      ${kvBool(snap.diskSleepDisabled)}`,
      `FileVault:                ${kvFileVault(snap.fileVaultEnabled)}`,
    ].join('\n'),
    'System snapshot',
  );

  if (!snap.autoRestartOnPowerFailure) {
    const fix = unwrap(
      await p.confirm({
        message: 'Auto-restart-on-power-failure is OFF. Enable now (requires sudo)?',
        initialValue: true,
      }),
    );
    if (fix) {
      const r = await enableAutoRestartOnPowerFailure();
      if (!r.ok) p.note(`${pc.red('✗')} ${r.reason}`, 'pmset failed');
    }
  }
  if (!snap.diskSleepDisabled) {
    const fix = unwrap(
      await p.confirm({
        message: 'Disk sleep is enabled. Disable now (requires sudo)?',
        initialValue: true,
      }),
    );
    if (fix) {
      const r = await disableDiskSleep();
      if (!r.ok) p.note(`${pc.red('✗')} ${r.reason}`, 'pmset failed');
    }
  }
}

// ---- Phase 2: Homebrew + tool installs ----
async function runBrewPhase(opts: BootstrapOptions): Promise<void> {
  if (opts.skipBrew) return;

  const brewInfo = await detectBrew();
  if (!brewInfo.installed) {
    p.note(
      [
        `Homebrew is not installed. Open another shell and run:`,
        '',
        pc.cyan(HOMEBREW_INSTALL_COMMAND),
        '',
        pc.dim('Then come back and press Enter.'),
      ].join('\n'),
      'Manual step',
    );
    unwrap(await p.confirm({ message: 'Homebrew installed?', initialValue: true }));
  }

  const brewSpin = p.spinner();
  brewSpin.start('Installing Studio packages… (~5–15 min first run)');
  const report = await installPackages(STUDIO_PACKAGES, (pkg, status) => {
    brewSpin.message(`${status}: ${pkg.name}`);
  });
  brewSpin.stop(
    report.failed.length === 0
      ? pc.green(
          `✓ ${report.installed.length} installed, ${report.alreadyPresent.length} already present`,
        )
      : pc.yellow(
          `⚠ ${report.installed.length} installed, ${report.alreadyPresent.length} present, ${report.failed.length} failed`,
        ),
  );
  if (report.failed.length > 0) {
    p.note(
      [
        report.failed.map((f) => `${pc.red('•')} ${f.pkg.name}: ${f.reason}`).join('\n'),
        '',
        pc.dim('A partial install usually fails downstream (Docker / Ollama / compose).'),
        pc.dim('Install the failed packages manually and re-run with --skip-brew.'),
      ].join('\n'),
      'Brew failures',
    );
    const cont = unwrap(
      await p.confirm({
        message: 'Continue anyway? (Default no — recommended to fix and re-run.)',
        initialValue: false,
      }),
    );
    if (!cont) process.exit(1);
  }
}

// ---- Phase 4: Locate / clone the region repo (fail-fast — S6 review fix) ----
// Moved up from Phase 8: a repo-not-found error after 5-10 minutes of
// brew + Ollama work is operator-hostile. The clone only needs `gh`
// (Phase 3), so we can validate the repo exists early and bail before
// the slow stuff if it doesn't.
async function locateRegionRepoPhase(
  opts: BootstrapOptions,
  owner: string,
  repoName: string,
): Promise<string> {
  const repoSpin = p.spinner();
  repoSpin.start('Locating your region node repo…');
  const located = await locateOrCloneRepo({
    owner,
    name: repoName,
    cwd: process.cwd(),
    ...(opts.repoDir ? { explicit: opts.repoDir } : {}),
  });
  const repoPath = repoPathFromLocate(located);
  if (!repoPath) {
    repoSpin.stop(pc.red('✗ Couldn\'t locate or clone the region repo.'));
    handleLocateError(located, owner, repoName);
    process.exit(1);
  }
  repoSpin.stop(
    located.kind === 'cloned'
      ? pc.green(`✓ Cloned ${owner}/${repoName} to ${repoPath}`)
      : pc.green(`✓ Found region repo at ${repoPath}`),
  );
  return repoPath;
}

// ---- Phase 5: keychain availability + SSH unlock ----
//
// The Keychain item is local to the machine that wrote it (`init` on the
// laptop). On a fresh Studio, both items will be missing on first run —
// bootstrap prompts the operator to paste, validates the format, and writes
// to the Studio's local Keychain for re-runs.
async function unlockKeychainPhase(): Promise<void> {
  const keychain = await detectKeychain();
  if (!keychain.available) {
    p.cancel(
      `${keychain.reason ?? 'Keychain unavailable'}. Bootstrap requires the macOS Keychain.`,
    );
    process.exit(1);
  }

  // SSH sessions don't auto-unlock the login keychain at session start.
  // When the operator is over SSH AND the keychain is currently locked,
  // every `security add-generic-password` call will fail with exit 36
  // (errSecInteractionNotAllowed). Prompt for the login password once
  // up front, unlock, then proceed — much better UX than 9 identical
  // failures (one per secret) before the operator figures it out.
  if (isSshSession() && (await isKeychainLocked())) {
    p.note(
      [
        'SSH session detected with a locked login keychain.',
        'macOS keychain operations require an unlocked keychain — your',
        'login password will be used once to unlock it for this session.',
        'The keychain remains unlocked until the session ends or it',
        'idle-locks. To skip and unlock manually, press Ctrl+C and run',
        '`security unlock-keychain` yourself.',
      ].join('\n'),
      'Keychain unlock required',
    );
    const pw = unwrap(
      await p.password({
        message: 'macOS login password (for `security unlock-keychain`):',
        validate: (v) => (v && v.length > 0 ? undefined : 'password required'),
      }),
    );
    const unlock = await unlockKeychain(pw);
    if (!unlock.ok) {
      p.cancel(unlock.reason ?? 'security unlock-keychain failed.');
      process.exit(1);
    }
    p.note(`${pc.green('✓')} Keychain unlocked for this session.`, 'Keychain');
  }
}

// ---- Phase 5a: pgsodium key, tunnel token, and Supabase self-hosted creds ----
//
// In --local-only mode there's no Tunnel token at all (cloudflared stays
// down via compose profile gating). The pgsodium key is still required
// since the data services use it; if missing, we generate a fresh one
// inline rather than requiring an `init` call first.
//
// The five Supabase values (postgres password, JWT secret, anon +
// service_role JWTs, dashboard password) are auto-generated on first run
// via the same `loadSecret` path used for the pgsodium key. The two JWTs
// are derived from JWT_SECRET and re-validated against it so a stale token
// cached from a prior bootstrap can't silently break auth.
async function collectCoreSecrets(args: {
  region: string;
  opts: BootstrapOptions;
}): Promise<Omit<CollectedSecrets, 'promptServiceUrl' | 'supabaseUrl'>> {
  const { region, opts } = args;
  const pgsodiumKey = await loadSecret({
    region,
    account: 'pgsodium-root-key',
    label: 'pgsodium master key',
    validate: (v) =>
      PGSODIUM_KEY_RE.test(v) ? undefined : 'must be exactly 64 lowercase hex characters',
    ...(opts.localOnly ? { generate: generatePgsodiumRootKey } : {}),
  });

  const tunnelToken = opts.localOnly
    ? undefined
    : await loadSecret({
        region,
        account: 'tunnel-token',
        label: 'Cloudflare Tunnel token',
        placeholder: 'JWT-style base64url string from `terraform output tunnel_token`',
        validate: (v) =>
          TUNNEL_TOKEN_RE.test(v) ? undefined : 'tunnel token must be a base64-url JWT',
      });

  const postgresPassword = await loadSecret({
    region,
    account: 'postgres-password',
    label: 'Postgres password',
    // URL-safe alphabet required — value lands in postgres:// URIs where
    // `+`/`/`/`=` cause parser ambiguity in gotrue/postgrest/storage.
    validate: (v) =>
      URL_SAFE_PASSWORD_RE.test(v) ? undefined : 'must be base64url chars only (no + / =)',
    generate: generatePostgresPassword,
  });

  const jwtSecret = await loadSecret({
    region,
    account: 'jwt-secret',
    label: 'JWT signing secret',
    validate: (v) =>
      SAFE_LAUNCHCTL_VALUE_RE.test(v) && v.length >= 32
        ? undefined
        : 'must be ≥32 base64 characters',
    generate: generateJwtSecret,
  });

  // Derived JWTs MUST match the current jwtSecret's signature — otherwise
  // a stale anon/service_role token (cached from a previous bootstrap with
  // a different JWT_SECRET) sails past the shape check and breaks every
  // auth call silently. verifySupabaseJwt re-runs the HMAC and rejects on
  // mismatch, triggering regeneration with the current secret.
  const supabaseAnonKey = await loadSecret({
    region,
    account: 'supabase-anon-key',
    label: 'Supabase anon key',
    validate: (v) =>
      SAFE_LAUNCHCTL_VALUE_RE.test(v) && verifySupabaseJwt(v, jwtSecret)
        ? undefined
        : 'must be a base64url JWT signed by the current JWT_SECRET',
    generate: () => signSupabaseJwt({ role: 'anon', secret: jwtSecret }),
  });

  const supabaseServiceRoleKey = await loadSecret({
    region,
    account: 'supabase-service-role-key',
    label: 'Supabase service role key',
    validate: (v) =>
      SAFE_LAUNCHCTL_VALUE_RE.test(v) && verifySupabaseJwt(v, jwtSecret)
        ? undefined
        : 'must be a base64url JWT signed by the current JWT_SECRET',
    generate: () => signSupabaseJwt({ role: 'service_role', secret: jwtSecret }),
  });

  const dashboardPassword = await loadSecret({
    region,
    account: 'dashboard-password',
    label: 'Supabase Studio dashboard password',
    // URL-safe alphabet required — value lands in basic-auth headers via
    // kong's declarative config. Avoid `+`/`/`/`=` for the same reasons.
    validate: (v) =>
      URL_SAFE_PASSWORD_RE.test(v) ? undefined : 'must be base64url chars only (no + / =)',
    generate: generateDashboardPassword,
  });

  // API Gateway HMAC secret. Always generated so a bootstrapped node never
  // runs on the template's well-known compose default (which every checkout
  // shares). The value ALSO drives API_KEYS `{"api-gateway":"<this>"}`, so
  // the api-gateway's key equals GATEWAY_HMAC_SECRET and its signature
  // verifies. URL-safe alphabet keeps it clean inside the API_KEYS JSON.
  // Reject the well-known default explicitly: if a prior run (or a manual
  // paste) stored the placeholder, treat it as invalid and regenerate.
  const gatewayHmacSecret = await loadSecret({
    region,
    account: 'gateway-hmac-secret',
    label: 'API Gateway HMAC secret',
    validate: (v) =>
      URL_SAFE_PASSWORD_RE.test(v) && v !== WELL_KNOWN_GATEWAY_HMAC_SECRET
        ? undefined
        : 'must be base64url chars only (no + / =) and not the well-known template default',
    generate: generateGatewayHmacSecret,
  });

  const grafanaAdminPassword = await loadSecret({
    region,
    account: 'grafana-admin-password',
    label: 'Grafana admin password',
    // URL-safe alphabet — exported into the compose env for Grafana's
    // GF_SECURITY_ADMIN_PASSWORD; keep it free of shell/URL metacharacters.
    validate: (v) =>
      URL_SAFE_PASSWORD_RE.test(v) ? undefined : 'must be base64url chars only (no + / =)',
    generate: generateGrafanaAdminPassword,
  });

  return {
    pgsodiumKey,
    tunnelToken,
    postgresPassword,
    jwtSecret,
    supabaseAnonKey,
    supabaseServiceRoleKey,
    dashboardPassword,
    gatewayHmacSecret,
    grafanaAdminPassword,
  };
}

// ---- Phase 5b: prompt-service credentials + URL ----
//
// Branches on nodeType:
//   `region-with-prompts` — operator owns both ends. Generate all three
//     secrets (DB password + HMAC + admin HMAC); the colocated overlay
//     consumes them via env.
//   `region` — operator's prompt-service is REMOTE. They received an HMAC
//     key from the prompts team; bootstrap prompts them to paste it. The DB
//     password + admin key are skipped (no local DB, no admin access).
interface PromptServiceSecrets {
  url: string;
  promptsDbPassword?: string;
  promptServiceApiKey?: string;
  promptServiceApiKeys?: string;
  promptServiceAdminApiKeys?: string;
}

async function collectPromptServiceSecrets(args: {
  region: string;
  nodeType: NodeType;
  opts: BootstrapOptions;
}): Promise<PromptServiceSecrets> {
  const { region, nodeType, opts } = args;
  // Capture each loaded/generated value — bootstrap's own compose calls need
  // them in the env (via buildComposeEnv) to bring the prompt-service overlay
  // up, mirroring the op-compose wrapper. (#90)
  let promptsDbPassword: string | undefined;
  let promptServiceApiKey: string | undefined;
  let promptServiceAdminApiKeys: string | undefined;
  if (nodeType === 'region-with-prompts') {
    promptsDbPassword = await loadSecret({
      region,
      account: 'prompts-db-password',
      label: 'prompt-service Postgres password',
      validate: (v) =>
        URL_SAFE_PASSWORD_RE.test(v) ? undefined : 'must be base64url chars only (no + / =)',
      generate: generatePostgresPassword,
    });

    promptServiceApiKey = await loadSecret({
      region,
      account: 'prompt-service-api-key',
      label: 'prompt-service HMAC API key',
      // Same URL-safe alphabet as other HMAC keys; embedded in the
      // `<region>:<key>` API_KEYS list and in Authorization headers.
      validate: (v) =>
        URL_SAFE_PASSWORD_RE.test(v) ? undefined : 'must be base64url chars only (no + / =)',
      generate: generateHmacApiKey,
    });

    promptServiceAdminApiKeys = await loadSecret({
      region,
      account: 'prompt-service-admin-api-key',
      label: 'prompt-service admin API key',
      validate: (v) =>
        URL_SAFE_PASSWORD_RE.test(v) ? undefined : 'must be base64url chars only (no + / =)',
      generate: generateHmacApiKey,
    });
  } else {
    // nodeType === 'region': paste-only path. No `generate`, so loadSecret
    // falls through to the operator-paste prompt.
    promptServiceApiKey = await loadSecret({
      region,
      account: 'prompt-service-api-key',
      label: 'prompt-service HMAC API key (issued by the prompts team)',
      placeholder: 'paste the region-specific HMAC key',
      validate: (v) =>
        URL_SAFE_PASSWORD_RE.test(v) ? undefined : 'must be base64url chars only (no + / =)',
    });
  }

  // Remote prompt-service URL — only resolved when NOT colocating.
  // For region-with-prompts the overlay hardcodes http://opuspopuli-prompts:3210
  // on the relevant services; no shell env needed.
  const promptServiceUrl =
    nodeType === 'region-with-prompts'
      ? // eslint-disable-next-line sonarjs/no-clear-text-protocols -- in-network (docker) prompt-service URL is legitimately plaintext http; no TLS on the internal bridge
        'http://opuspopuli-prompts:3210'
      : (opts.promptServiceUrl ?? 'https://prompts.opuspopuli.org');
  if (!SAFE_URL_RE.test(promptServiceUrl)) {
    p.cancel(
      `--prompt-service-url ${JSON.stringify(promptServiceUrl)} contains characters outside the allowed URL set`,
    );
    process.exit(1);
  }
  return {
    url: promptServiceUrl,
    ...(promptsDbPassword !== undefined ? { promptsDbPassword } : {}),
    // PROMPT_SERVICE_API_KEY is the raw key; PROMPT_SERVICE_API_KEYS is the
    // `<region>:<key>` list prompt-service validates against — same derivation
    // the op-compose wrapper does.
    ...(promptServiceApiKey !== undefined
      ? { promptServiceApiKey, promptServiceApiKeys: `${region}:${promptServiceApiKey}` }
      : {}),
    ...(promptServiceAdminApiKeys !== undefined ? { promptServiceAdminApiKeys } : {}),
  };
}

// SUPABASE_URL gets baked into gotrue's API_EXTERNAL_URL and into every
// magic-link callback gotrue emails to users. localhost is only correct
// in --local-only mode; for a Tunnel-exposed production node, emailing
// links pointing at http://localhost:8000 silently breaks signups.
//
// Resolution order:
//   --local-only mode → default http://localhost:8000 (no prompt)
//   non-local-only   → require --supabase-url OR prompt for the
//                       public-facing URL.
async function resolveSupabaseUrl(opts: BootstrapOptions): Promise<string> {
  let supabaseUrl: string;
  if (opts.supabaseUrl) {
    supabaseUrl = opts.supabaseUrl;
  } else if (opts.localOnly) {
    supabaseUrl = 'http://localhost:8000';
  } else {
    supabaseUrl = unwrap(
      await p.text({
        message: 'Public-facing Supabase URL (what browsers + microservices use to reach kong)?',
        // Kong is reached on the auth host init declared: auth-<region>.
        placeholder: `https://auth-${opts.region ?? '<region>'}.<your domain>`,
        validate: (v) => {
          if (!v) return 'required';
          return SAFE_URL_RE.test(v)
            ? undefined
            : 'contains characters outside the allowed URL set';
        },
      }),
    );
  }
  if (!SAFE_URL_RE.test(supabaseUrl)) {
    p.cancel(
      `--supabase-url ${JSON.stringify(supabaseUrl)} contains characters outside the allowed URL set`,
    );
    process.exit(1);
  }
  return supabaseUrl;
}

// Phase 5 aggregate: run all secret-collection sub-phases in order.
async function collectSecretsPhase(args: {
  region: string;
  nodeType: NodeType;
  opts: BootstrapOptions;
}): Promise<CollectedSecrets> {
  const core = await collectCoreSecrets({ region: args.region, opts: args.opts });
  const { url: promptServiceUrl, ...promptSecrets } = await collectPromptServiceSecrets(args);
  const supabaseUrl = await resolveSupabaseUrl(args.opts);
  return { ...core, ...promptSecrets, promptServiceUrl, supabaseUrl };
}

// ---- Phase 6: LaunchAgent ----
// Note: model config (LLM_MODEL / EMBEDDINGS_OLLAMA_MODEL / NODE_ENV) is deliberately
// NOT exported here. Those are non-secret substitution vars that live in the
// node's `.env` (see runEnvFilePhase) — a launchctl setenv value would shadow
// `.env` at compose interpolation time (shell env > .env), defeating the
// single-source-of-truth. Only Keychain secrets flow through the LaunchAgent.
async function runLaunchAgentPhase(args: {
  opts: BootstrapOptions;
  secrets: CollectedSecrets;
}): Promise<void> {
  const { opts, secrets } = args;
  if (opts.skipLaunchAgent) return;

  const laSpin = p.spinner();
  laSpin.start('Writing pgsodium key file + LaunchAgent plist…');
  const la = await setupLaunchAgent({
    pgsodiumKey: secrets.pgsodiumKey,
    ...(secrets.tunnelToken !== undefined ? { tunnelToken: secrets.tunnelToken } : {}),
    postgresPassword: secrets.postgresPassword,
    jwtSecret: secrets.jwtSecret,
    supabaseAnonKey: secrets.supabaseAnonKey,
    supabaseServiceRoleKey: secrets.supabaseServiceRoleKey,
    dashboardPassword: secrets.dashboardPassword,
    gatewayHmacSecret: secrets.gatewayHmacSecret,
    grafanaAdminPassword: secrets.grafanaAdminPassword,
    supabaseUrl: secrets.supabaseUrl,
  });
  if (!la.ok) {
    laSpin.stop(pc.red(`✗ LaunchAgent step ${la.step} failed.`));
    p.cancel(la.reason ?? 'LaunchAgent setup failed.');
    process.exit(1);
  }
  laSpin.stop(
    pc.green(
      `✓ LaunchAgent loaded (${la.paths.plistFile})${opts.localOnly ? ' — local-only mode, no TUNNEL_TOKEN set' : ''}.`,
    ),
  );
}

// ---- Phase 6b: install op-compose wrapper ----
//
// launchctl setenv doesn't reach pre-existing shells or sshd children, so
// operator-driven `docker compose` invocations would hard-fail on the
// `${VAR:?…}` enforcement in the template even though the values sit safely
// in Keychain. The wrapper reads Keychain on every invocation and exports
// the values only into the docker compose subprocess's env.
async function installWrapperPhase(args: {
  repoPath: string;
  region: string;
  promptServiceUrl: string;
}): Promise<void> {
  const { repoPath, region, promptServiceUrl } = args;
  const wrapperSpin = p.spinner();
  wrapperSpin.start('Installing bin/op-compose wrapper…');
  const wrapper = await installOpComposeWrapper({ repoDir: repoPath, region, promptServiceUrl });
  if (!wrapper.ok) {
    wrapperSpin.stop(pc.red('✗ op-compose wrapper install failed.'));
    p.cancel(wrapper.reason ?? 'op-compose wrapper install failed.');
    process.exit(1);
  }
  wrapperSpin.stop(pc.green(`✓ Installed ${wrapper.path} (mode 0755).`));
}

// ---- Phase 7: ghcr.io login ----
async function loginGhcrPhase(): Promise<void> {
  const ghcrSpin = p.spinner();
  ghcrSpin.start('Authenticating Docker to ghcr.io…');
  const ghcr = await loginToGhcr();
  if (!ghcr.ok) {
    ghcrSpin.stop(pc.red('✗ ghcr.io login failed.'));
    p.cancel(ghcr.reason ?? 'ghcr.io login failed.');
    process.exit(1);
  }
  ghcrSpin.stop(pc.green('✓ Logged in to ghcr.io.'));
}

/**
 * The models bootstrap pulls into Ollama, in pull order. The LLM is always
 * pulled. The embedding model is pulled ONLY when the services will use the
 * Ollama daemon for embeddings (`EMBEDDINGS_PROVIDER=ollama`, now the
 * default); under `xenova` embeddings run in-process and it is never loaded,
 * so pulling it would waste a download. When present, the embedding pulls
 * first — at 957 MB it is still well under the LLM's multi-gigabyte download,
 * so it gives a "✓ pulled" well before the spinner is dominated. Pure helper.
 */
export function modelsToPull(args: {
  provider: EmbeddingsProvider;
  analysisModel: string;
  embeddingModel: string;
  /** Ingestion lane (opuspopuli roadmap §6.4). Absent = the lane runs on
   *  `analysisModel`, so there is nothing extra to pull. */
  ingestionModel?: string;
}): string[] {
  const { provider, analysisModel, embeddingModel, ingestionModel } = args;
  const models = provider === 'ollama' ? [embeddingModel, analysisModel] : [analysisModel];

  // Deduped: pointing the ingestion lane at the model already being pulled is
  // a legitimate configuration, and pulling it twice would double a
  // multi-gigabyte download and warm the same weights twice.
  if (ingestionModel) models.push(ingestionModel);
  return [...new Set(models)];
}

// ---- Phase 8: Ollama ----
async function runOllamaPhase(args: {
  opts: BootstrapOptions;
  embeddingModel: string;
  analysisModel: string;
  ingestionModel?: string;
  embeddingsProvider: EmbeddingsProvider;
}): Promise<void> {
  const { opts, embeddingModel, analysisModel, ingestionModel, embeddingsProvider } =
    args;
  if (opts.skipOllama) return;

  const olSpin = p.spinner();
  olSpin.start(`Pulling + warming Ollama models… (${estimatedPullTime(analysisModel)})`);
  let olHealth = await checkOllamaHealth();
  if (!olHealth.reachable) {
    // S5 review fix: try to start the service before bailing. The
    // operator's pretty much always going to want this anyway, and
    // `brew services start` is no-op-safe.
    olSpin.message('Ollama not reachable — running `brew services start ollama`…');
    const start = await startOllamaService();
    if (!start.ok) {
      olSpin.stop(pc.red('✗ Couldn\'t start Ollama service.'));
      p.cancel(
        `${start.reason ?? 'unknown'} — start it manually with \`brew services start ollama\` and re-run with --skip-brew --skip-launch-agent.`,
      );
      process.exit(1);
    }
    // Brew services start returns immediately; the daemon needs a few
    // seconds before /api/tags responds. Quick wait + re-probe.
    await new Promise((res) => setTimeout(res, 3000));
    olHealth = await checkOllamaHealth();
    if (!olHealth.reachable) {
      olSpin.stop(
        pc.yellow('⚠ Ollama service started but daemon not yet answering on :11434.'),
      );
      p.cancel(
        'Give it another few seconds, then re-run with --skip-brew --skip-launch-agent.',
      );
      process.exit(1);
    }
  }
  const toPull = modelsToPull({
    provider: embeddingsProvider,
    analysisModel,
    embeddingModel,
    ...(ingestionModel ? { ingestionModel } : {}),
  });
  const modelReport = await setupModels(toPull, (model, status) => {
    olSpin.message(`${status}: ${model}`);
  });
  olSpin.stop(
    modelReport.failed.length === 0
      ? pc.green(
          `✓ ${modelReport.pulled.length} pulled, ${modelReport.alreadyPresent.length} present, ${modelReport.warmed.length} warmed`,
        )
      : pc.yellow(`⚠ ${modelReport.failed.length} model pull(s) failed`),
  );
  if (embeddingsProvider !== 'ollama') {
    p.note(
      `${pc.dim('·')} Skipped pulling the embedding model — EMBEDDINGS_PROVIDER=${embeddingsProvider} computes embeddings in-process (no Ollama model needed).`,
      'Embeddings',
    );
  }
  const probe = await probeHostDockerInternal();
  if (!probe.ok) {
    p.note(`${pc.yellow('⚠')} ${probe.reason}`, 'Docker host networking');
  }
}

// ---- Phase 8a: host memory probe ----
//
// The backend refuses to load a model the host has no room for, and asks a
// host-side probe how much room there is (opuspopuli#1435). The installer
// ships in the node repo so the probe matches the compose it serves.

/** The operator-facing message for a failed probe install. Pure. */
export function hostMemoryProbeFailure(outcome: ProbeScriptOutcome): string | null {
  if (outcome.ok) return null;
  if (outcome.missing) return outcome.reason;
  return `${outcome.script} failed: ${outcome.reason}`;
}

async function runHostMemoryProbePhase(repoPath: string): Promise<void> {
  const spin = p.spinner();
  spin.start('Installing the host memory probe…');
  const outcome = await installHostMemoryProbe({ repoPath, nodePath: process.execPath });
  const failure = hostMemoryProbeFailure(outcome);
  if (failure !== null) {
    spin.stop(pc.red('✗ Host memory probe install failed.'));
    p.cancel(failure);
    process.exit(1);
  }
  spin.stop(pc.green('✓ Host memory probe running (org.opuspopuli.host-memory-probe).'));
}

// Read, never set: Ollama's configuration belongs to the operator. The gate
// needs the value Ollama really runs with, so a bad one stops bootstrap rather
// than being papered over with a default.
async function resolveHostMaxLoadedModels(): Promise<number> {
  const res = await detectOllamaMaxLoadedModels();
  if (!res.ok) {
    p.cancel(res.reason);
    process.exit(1);
  }
  p.log.info(`OLLAMA_MAX_LOADED_MODELS=${res.value} (${res.source}) → LLM_HOST_MAX_LOADED_MODELS`);
  return res.value;
}

// ---- Phase 8c: write the single-source `.env` (model config) ----
//
// docker compose auto-loads `.env` from the compose file's directory, so the
// resolved model config lands there as the single source of truth — every
// service (and every future partial recreate) interpolates `${LLM_MODEL:-…}`
// to the SAME value regardless of shell/launchd env. Only non-secret config
// is written; secrets stay in Keychain (op-compose hydrates them).
//
// Runs even under --skip-stack so the operator's later `./bin/op-compose up`
// reads it. `overwrite: true` because bootstrap IS an explicit model
// (re)selection — the operator either passed --llm-model or picked one
// interactively, so their choice is authoritative over a stale block. Operator
// lines OUTSIDE the managed block are always preserved.
async function runEnvFilePhase(args: {
  repoPath: string;
  /** The host Ollama's effective OLLAMA_MAX_LOADED_MODELS. */
  hostMaxLoadedModels: number;
  analysisModel: string;
  /** Ingestion-lane model, when the operator asked for one (§6.4). */
  ingestionModel?: string;
  embeddingModel: string;
  embeddingsProvider: EmbeddingsProvider;
  localOnly: boolean;
  supabaseUrl: string;
  backup: BackupConfig;
  /** Undefined leaves GRAFANA_BIND_ADDR unset, so the compose default
   *  (127.0.0.1) keeps the dashboard loopback-only. */
  grafanaBindAddr?: string;
}): Promise<void> {
  const {
    repoPath,
    hostMaxLoadedModels,
    analysisModel,
    ingestionModel,
    embeddingModel,
    embeddingsProvider,
    localOnly,
    supabaseUrl,
    backup,
    grafanaBindAddr,
  } = args;
  const envSpin = p.spinner();
  envSpin.start('Writing model config to the node .env…');
  const res = await writeManagedEnv(
    repoPath,
    {
      analysisModel,
      // Only when the operator asked for it: an absent key means the
      // ingestion lane runs on LLM_MODEL, which is what the backend already
      // falls back to. Emitting an empty value would be a behaviour change
      // dressed as a default.
      ...(ingestionModel ? { ingestionModel } : {}),
      embeddingModel,
      embeddingsProvider,
      // NODE_ENV=development only for local-dev nodes; production nodes leave
      // it unset (the compose default / container images decide).
      ...(localOnly ? { nodeEnv: 'development' } : {}),
      // SUPABASE_URL lives in the managed block (not an op-compose export) so
      // docker compose reads the node's real public URL from .env durably (#43).
      supabaseUrl,
      // Backup config in the managed block (#111). Only emit the location when
      // backups are enabled; schedule/retention are harmless if the overlay is
      // absent, but we keep them together for a coherent block.
      ...(backup.enabled && backup.backupsDirHost
        ? {
            backupsDirHost: backup.backupsDirHost,
            retentionDays: backup.retentionDays,
            backupSchedule: backup.schedule,
          }
        : {}),
      // Only emitted when the operator opted into tailnet exposure; absent
      // leaves the compose default (127.0.0.1) in force.
      ...(grafanaBindAddr ? { grafanaBindAddr } : {}),
      // Always written, and overwritten: it must track Ollama's real value.
      hostMaxLoadedModels: String(hostMaxLoadedModels),
    },
    { overwrite: true },
  );
  if (!res.ok) {
    envSpin.stop(pc.red('✗ Failed to write the node .env.'));
    p.cancel(res.reason ?? 'writing .env failed.');
    process.exit(1);
  }
  envSpin.stop(
    res.unchanged
      ? pc.green(`✓ Model config already current in ${res.path}.`)
      : pc.green(`✓ Wrote model config to ${res.path} (LLM_MODEL=${analysisModel}).`),
  );
}

// Hydrate every `${VAR:?…}`-enforced env var on the compose subprocess.
// launchctl setenv doesn't reach pre-existing shells or sshd children, so
// bootstrap's own compose calls would otherwise hard-fail even though every
// value sits in process scope from the loadSecret pass. Pure builder — kept
// separate so the env-hydration rule stays unit-testable.
export function buildComposeEnv(args: {
  secrets: CollectedSecrets;
}): NodeJS.ProcessEnv {
  const { secrets } = args;
  return {
    PGSODIUM_ROOT_KEY: secrets.pgsodiumKey,
    POSTGRES_PASSWORD: secrets.postgresPassword,
    JWT_SECRET: secrets.jwtSecret,
    SUPABASE_ANON_KEY: secrets.supabaseAnonKey,
    SUPABASE_SERVICE_ROLE_KEY: secrets.supabaseServiceRoleKey,
    DASHBOARD_PASSWORD: secrets.dashboardPassword,
    // Real per-node gateway HMAC secret + the derived API_KEYS map. These
    // override the template's well-known `${GATEWAY_HMAC_SECRET:-…}` /
    // `${API_KEYS:-…}` compose defaults so a Tunnel-exposed node never signs
    // with the shared placeholder. The api-gateway's key MUST equal
    // GATEWAY_HMAC_SECRET, which renderApiKeys guarantees.
    GATEWAY_HMAC_SECRET: secrets.gatewayHmacSecret,
    API_KEYS: renderApiKeys(secrets.gatewayHmacSecret),
    GRAFANA_ADMIN_PASSWORD: secrets.grafanaAdminPassword,
    SUPABASE_URL: secrets.supabaseUrl,
    AUTH_JWT_SECRET: process.env['AUTH_JWT_SECRET'] ?? secrets.jwtSecret,
    ...(secrets.tunnelToken !== undefined ? { TUNNEL_TOKEN: secrets.tunnelToken } : {}),
    // prompt-service wiring — mirrors the op-compose wrapper so bootstrap's OWN
    // compose calls can process the region-with-prompts overlay instead of
    // aborting on `${PROMPTS_DB_PASSWORD:?}`. PROMPT_SERVICE_URL is always set
    // (in-network for colocated, remote otherwise); the rest are present only
    // when the node runs or calls a prompt-service. (#90)
    PROMPT_SERVICE_URL: secrets.promptServiceUrl,
    ...(secrets.promptsDbPassword !== undefined
      ? { PROMPTS_DB_PASSWORD: secrets.promptsDbPassword }
      : {}),
    ...(secrets.promptServiceApiKey !== undefined
      ? { PROMPT_SERVICE_API_KEY: secrets.promptServiceApiKey }
      : {}),
    ...(secrets.promptServiceApiKeys !== undefined
      ? { PROMPT_SERVICE_API_KEYS: secrets.promptServiceApiKeys }
      : {}),
    ...(secrets.promptServiceAdminApiKeys !== undefined
      ? { PROMPT_SERVICE_ADMIN_API_KEYS: secrets.promptServiceAdminApiKeys }
      : {}),
    // Model config (LLM_MODEL / EMBEDDINGS_OLLAMA_MODEL / NODE_ENV) is intentionally
    // NOT injected here — it lives in the node's `.env` (runEnvFilePhase),
    // which docker compose auto-loads. Injecting it into the subprocess env
    // would shadow `.env` (shell env > .env) and reintroduce the drift the
    // single-source `.env` exists to eliminate.
  };
}

// ---- Public-profile secret guard (#27) ----
// A node exposed via the Cloudflare Tunnel (the `public` compose profile,
// activated for every non-`--local-only` bootstrap) MUST NOT sign
// gateway→microservice requests with the template's well-known
// GATEWAY_HMAC_SECRET / API_KEYS default — every checkout of the template
// carries that identical string. buildComposeEnv always injects a real
// per-node value, so in normal bootstrap this guard never trips; it is a
// fail-closed backstop against a future refactor that lets the placeholder
// (or an unset value) reach a Tunnel-exposed compose `up`.
//
// `--local-only` bootstraps do NOT activate the public profile, so the
// defaults are acceptable there and MUST NOT be blocked.
export type PublicProfileSecretVerdict =
  | { ok: true }
  | { ok: false; reason: string };

// Pure decision — unit-tested independently of the interactive compose flow.
// `env` is the resolved compose env buildComposeEnv produced.
export function checkPublicProfileSecrets(
  env: NodeJS.ProcessEnv,
): PublicProfileSecretVerdict {
  const gateway = env['GATEWAY_HMAC_SECRET'];
  const apiKeys = env['API_KEYS'];
  const bad = (v: string | undefined): boolean =>
    v === undefined || v.length === 0 || v.includes(WELL_KNOWN_GATEWAY_HMAC_SECRET);
  if (bad(gateway) || bad(apiKeys)) {
    return {
      ok: false,
      reason:
        'Refusing to expose this node via the Cloudflare Tunnel (public profile) with the ' +
        'well-known GATEWAY_HMAC_SECRET / API_KEYS default. Every copy of the template ships ' +
        'the same placeholder value — a Tunnel-exposed gateway signed with it is trivially ' +
        'forgeable. Re-run `create-op-node bootstrap` so it generates a real per-node secret ' +
        '(or use `--local-only` to run without the public profile).',
    };
  }
  return { ok: true };
}

// Enforce the guard, aborting bootstrap with an operator-friendly message
// when the public profile would carry the well-known default. No-op when
// the public profile isn't in play (--local-only).
function enforcePublicProfileSecrets(args: {
  localOnly: boolean;
  env: NodeJS.ProcessEnv;
}): void {
  if (args.localOnly) return;
  const verdict = checkPublicProfileSecrets(args.env);
  if (!verdict.ok) {
    p.cancel(verdict.reason);
    process.exit(1);
  }
}

// ---- Phase 8b: fail-closed image-signature gate ----
// Before pulling, confirm each opuspopuli-published image carries a valid
// cosign signature from the release workflow (keyless, Rekor-logged). This is
// FAIL-CLOSED: a missing cosign binary, an un-enumerable compose config, or any
// failed verification aborts the bootstrap — unless the operator opts out with
// --skip-signature-check. Third-party base images (postgres, kong, ollama, …)
// aren't signed by us, so they're excluded. Images are verified by their
// compose ref (tag); cosign resolves the tag to a digest.
//
// This gate verifies the *images* we publish, not the compose file itself — a
// compromised compose that points services off `ghcr.io/opuspopuli/*` resolves
// to zero verifiable images (handled loudly by the `no-images` case).

export type SignatureGatePlan =
  | { kind: 'skip' }
  | { kind: 'enumerate-failed' }
  | { kind: 'no-images' }
  | { kind: 'verify'; images: string[] };

// Pure decision for the signature gate — separated so the branch logic
// (bypass / can't-enumerate / nothing-to-verify / verify-these) is unit-tested
// independently of the interactive cosign loop. `allImages` is the resolved
// compose image list, or null when enumeration failed.
export function planSignatureGate(
  allImages: string[] | null,
  opts: Pick<BootstrapOptions, 'skipSignatureCheck'>,
): SignatureGatePlan {
  if (opts.skipSignatureCheck) return { kind: 'skip' };
  if (allImages === null) return { kind: 'enumerate-failed' };
  const images = filterVerifiableImages(allImages);
  if (images.length === 0) return { kind: 'no-images' };
  return { kind: 'verify', images };
}

async function verifyImageSignaturesPhase(
  composeOpts: ComposeOptions,
  opts: BootstrapOptions,
): Promise<void> {
  // Only enumerate when we're actually going to verify (skip avoids the call).
  const allImages = opts.skipSignatureCheck ? null : await composeConfigImages(composeOpts);
  const plan = planSignatureGate(allImages, opts);

  if (plan.kind === 'skip') {
    p.note(
      pc.yellow(
        '⚠ Skipping cosign signature verification (--skip-signature-check). ' +
          'Images will be pulled unverified — you are trusting the registry contents.',
      ),
      'Supply chain',
    );
    return;
  }
  if (plan.kind === 'enumerate-failed') {
    p.cancel(
      '`docker compose config --images` failed, so signatures can\'t be verified. ' +
        'Fix the compose config (or re-run with --skip-signature-check to bypass).',
    );
    process.exit(1);
  }
  if (plan.kind === 'no-images') {
    // Loud on purpose: prod compose should carry opuspopuli images, so an empty
    // set is either a custom compose or a tampered one pointing elsewhere.
    p.note(
      pc.yellow(
        '⚠ No `ghcr.io/opuspopuli/*` images in the resolved compose set, so there is ' +
          'nothing to verify. If you did not expect this, inspect your compose files — ' +
          'this gate verifies the images we publish, not the compose file itself.',
      ),
      'Supply chain',
    );
    return;
  }

  // plan.kind === 'verify'. cosign reads docker's ghcr credentials (populated by
  // the earlier ghcr.io login phase) to fetch each signature.
  const spin = p.spinner();
  spin.start('Verifying image signatures with cosign…');
  for (const image of plan.images) {
    spin.message(`cosign verify ${image}`);
    const verdict = await cosignVerifyImage({
      image,
      ...(opts.certificateIdentityRegexp
        ? { certificateIdentityRegexp: opts.certificateIdentityRegexp }
        : {}),
    });
    if (!verdict.ok) {
      spin.stop(pc.red(`✗ Signature verification failed for ${image}.`));
      const detail = verdict.skipped
        ? `${verdict.reason}\n` +
          'cosign is required for the fail-closed signature gate — install it ' +
          '(`brew install cosign`, or re-run without --skip-brew) or bypass with --skip-signature-check.'
        : verdict.reason;
      p.cancel(detail);
      process.exit(1);
    }
  }
  spin.stop(
    pc.green(
      `✓ ${plan.images.length} image signature${plan.images.length === 1 ? '' : 's'} verified.`,
    ),
  );
}

// ---- Phase 9 + 10: docker compose pull + up, then health-check loop ----
async function runStackPhase(args: {
  opts: BootstrapOptions;
  repoPath: string;
  region: string;
  composeFile: string[];
  secrets: CollectedSecrets;
}): Promise<void> {
  const { opts, repoPath, region, composeFile, secrets } = args;

  if (opts.skipStack) {
    const profileFlag = opts.localOnly ? '' : '--profile public ';
    p.outro(
      pc.cyan(
        `Stack-up skipped. Run \`./bin/op-compose -f ${composeFile.join(' -f ')} ${profileFlag}pull && ./bin/op-compose -f ${composeFile.join(' -f ')} ${profileFlag}up -d\` from ${repoPath} when ready. (op-compose hydrates Keychain secrets per-invocation; use it instead of raw \`docker compose\`.)`,
      ),
    );
    return;
  }

  const composeFiles = resolveComposeFiles(repoPath, composeFile);
  const composeEnv = buildComposeEnv({ secrets });
  // In production mode, activate the `public` compose profile so cloudflared
  // starts. In --local-only mode pass no profiles — the template gates
  // cloudflared behind `public`, so an empty profiles array keeps it down.
  const composeOpts = {
    files: composeFiles,
    cwd: repoPath,
    ...(opts.envFile ? { envFile: opts.envFile } : {}),
    profiles: opts.localOnly ? LOCAL_PROFILES : PUBLIC_PROFILES,
    env: composeEnv,
  };

  // Fail-closed: never bring up the public (Tunnel-exposed) profile with the
  // template's well-known GATEWAY_HMAC_SECRET / API_KEYS default. (#27)
  enforcePublicProfileSecrets({ localOnly: Boolean(opts.localOnly), env: composeEnv });

  // In --local-only mode, evict any cloudflared container left over from a
  // prior public bootstrap on this Studio. Without this, `compose ps` would
  // still list cloudflared and the health-check loop would demand it reach
  // healthy with no TUNNEL_TOKEN — hanging until timeout. (review S3)
  if (opts.localOnly) {
    const evict = p.spinner();
    evict.start('Evicting any cloudflared from a prior public bootstrap…');
    const rm = await composeRemoveService(
      { ...composeOpts, profiles: PUBLIC_PROFILES },
      'cloudflared',
    );
    evict.stop(
      rm.ok
        ? pc.green('✓ cloudflared not present (or removed).')
        : pc.yellow(`⚠ cloudflared eviction reported: ${rm.reason ?? 'unknown'} — continuing.`),
    );
  }

  await verifyImageSignaturesPhase(composeOpts, opts);

  const pullSpin = p.spinner();
  pullSpin.start('Pulling images from ghcr.io… (~5–15 min first run, < 1 min cached)');
  const pull = await composePull(composeOpts);
  if (!pull.ok) {
    pullSpin.stop(pc.red('✗ compose pull failed.'));
    p.cancel(pull.reason ?? 'compose pull failed.');
    process.exit(1);
  }
  pullSpin.stop(pc.green('✓ Images pulled.'));

  const upSpin = p.spinner();
  upSpin.start('Starting the stack…');
  const up = await composeUp(composeOpts);
  if (!up.ok) {
    upSpin.stop(pc.red('✗ compose up failed.'));
    p.cancel(up.reason ?? 'compose up failed.');
    process.exit(1);
  }
  upSpin.stop(pc.green('✓ Containers started — waiting for healthy…'));

  // ---- Phase 10: health-check loop ----
  const healthSpin = p.spinner();
  healthSpin.start('Polling for healthy containers… (every 5s, up to 5 min)');
  const outcome = await waitForHealthy(composeOpts, {
    onPoll: (snaps) => {
      const healthy = snaps.filter((s) => s.health === 'healthy').length;
      const running = snaps.filter((s) => s.state === 'running').length;
      healthSpin.message(`${healthy}/${running} healthy`);
    },
  });
  healthSpin.stop(healthOutcomeHeadline(outcome));
  finishHealthOutcome(outcome, { region, opts, composeFiles });
}

// Spinner headline for the terminal state of the health loop.
function healthOutcomeHeadline(
  outcome: Awaited<ReturnType<typeof waitForHealthy>>,
): string {
  switch (outcome.kind) {
    case 'healthy':
      return pc.green(`✓ All ${outcome.snapshots.length} containers healthy.`);
    case 'unhealthy':
      return pc.red(`✗ ${outcome.problem}`);
    case 'timeout':
      return pc.yellow('⚠ Timed out waiting for all containers to report healthy.');
    default:
      return assertNever(outcome) as never;
  }
}

// Print the outro / diagnostics and exit for the terminal health state.
function finishHealthOutcome(
  outcome: Awaited<ReturnType<typeof waitForHealthy>>,
  args: { region: string; opts: BootstrapOptions; composeFiles: string[] },
): void {
  const { region, opts, composeFiles } = args;
  switch (outcome.kind) {
    case 'healthy':
      if (opts.localOnly) {
        p.outro(
          pc.cyan(
            [
              `Region ${region} is up locally (no public Cloudflare Tunnel — cloudflared stays down).`,
              `Access from your laptop over Tailscale at this Studio's tailnet IP.`,
              `When you're ready to expose publicly, re-run \`bootstrap\` without --local-only.`,
            ].join('\n'),
          ),
        );
      } else {
        p.outro(
          pc.cyan(
            `Region ${region} is up. Next: verify off-LAN with \`npx create-op-node verify --domain <your-domain>\`.`,
          ),
        );
      }
      return;
    case 'unhealthy':
      // Surface the full snapshot table for diagnosis — N10 review fix.
      p.note(
        outcome.snapshots
          .map((s) => `  ${kvHealth(s.health)} ${s.name} (${s.state})`)
          .join('\n'),
        'Container state',
      );
      p.cancel(
        `Inspect with \`docker compose -f ${composeFiles.join(' -f ')} logs\`. Fix and re-run.`,
      );
      process.exit(1);
    // eslint-disable-next-line no-fallthrough
    case 'timeout':
      p.note(
        outcome.snapshots
          .map((s) => `  ${kvHealth(s.health)} ${s.name} (${s.state})`)
          .join('\n'),
        'Container state at timeout',
      );
      // B1 review fix: don't print the success outro. The stack hasn't
      // settled and `verify` would mislead — instruct the operator to
      // re-poll and exit non-zero.
      p.cancel(
        `Re-run \`create-op-node bootstrap --skip-brew --skip-launch-agent --skip-ollama\` to skip the already-done phases and poll again once containers settle.`,
      );
      process.exit(1);
    // eslint-disable-next-line no-fallthrough
    default:
      // Exhaustiveness check — adding a new HealthOutcome variant without
      // updating this switch fails the type check.
      assertNever(outcome);
      return;
  }
}

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------

/**
 * Resolve the compose-file paths the wizard will pass to docker. Absolute
 * paths pass through; relative paths are resolved against `repoPath`. Pure
 * helper for unit testing — keeps the path-resolution rule in one place.
 */
export function resolveComposeFiles(
  repoPath: string,
  composeFile: string[] | undefined,
): string[] {
  const inputs = composeFile ?? ['docker-compose-prod.yml'];
  return inputs.map((f) => (f.startsWith('/') ? f : join(repoPath, f)));
}

/**
 * Commander `argParser` for the repeatable `--compose-file` option (shared by
 * `bootstrap` and `reset`).
 *
 * Without a reducer, commander stores a value-taking option as the LAST string
 * passed — NOT an array. So `--compose-file a --compose-file b` yields the bare
 * string `"b"`, and even a single `--compose-file a` yields `"a"`. Both then
 * hit `resolveComposeFiles`'s `.map`, which throws
 * `inputs.map is not a function`. (#82)
 *
 * This accumulates each occurrence into an array. `previous` is `undefined` on
 * the first invocation (the option carries no default), so it's seeded with an
 * empty array; downstream code keeps its `?? default` fallback for the
 * flag-absent case.
 */
export function collectComposeFile(value: string, previous: string[] | undefined): string[] {
  return [...(previous ?? []), value];
}

/**
 * Resolve the Ollama model identifiers from operator flags + defaults.
 * Pure helper — mirrors `resolveComposeFiles` so the flag-resolution rule
 * lives in one place and stays unit-testable.
 *
 * Returned in the order Ollama pulls + warms them: `[embedding, llm]`.
 * The embedding model is typically tiny (~500 MB), so emitting it first
 * gives the operator a visible "✓ pulled" milestone before the LLM's
 * potentially-tens-of-gigabytes download dominates the spinner. (S3)
 */
export function resolveModels(opts: {
  analysisModel?: string;
  embeddingModel?: string;
}): readonly [embedding: string, llm: string] {
  return [
    opts.embeddingModel ?? DEFAULT_EMBEDDING_MODEL,
    opts.analysisModel ?? DEFAULT_LLM_MODEL,
  ] as const;
}

/** Curated LLM choices shown in the interactive picker. Qwen-only because
 *  the Opus Populi platform serves Spanish-speaking civic users and Qwen
 *  has the strongest Spanish (and broader multilingual) capability of the
 *  open-weight models in this tier. Other Ollama models are still
 *  reachable via the "Other…" sentinel. Sized per
 *  docs/docker-resources.md in the opuspopuli-node template.
 *  Order = display order. */
export const LLM_MODEL_CHOICES = [
  {
    value: 'qwen3.6:35b-a3b',
    label: 'qwen3.6:35b-a3b',
    hint: '35B MoE, ~3B active — fast on Apple Silicon. ~24 GB footprint. Pre-selected on 64 GB+ nodes. Best Spanish + multilingual quality. Pull ~24 GB, 30–60 min.',
  },
  {
    value: 'qwen3:14b',
    label: 'qwen3:14b',
    hint: '14B, ~9 GB footprint. Pre-selected on 32–64 GB nodes. Solid Spanish, faster than the 35B MoE. Pull ~9 GB, 10–20 min.',
  },
  {
    value: 'qwen2.5:7b',
    label: 'qwen2.5:7b',
    hint: '7B, ~5 GB footprint. Pre-selected on 16–32 GB nodes; also the -y / scripted default. Pull ~5 GB, 3–5 min.',
  },
  {
    value: 'qwen2.5:3b',
    label: 'qwen2.5:3b',
    hint: '3B, ~2–3 GB footprint. Pre-selected on ≤ 16 GB nodes (Mac Mini). Lightest option. Pull ~2 GB, 2–3 min.',
  },
] as const;

const OTHER_SENTINEL = '__OTHER__';

/**
 * Pick the LLM that fits the operator's unified-memory budget. Ollama uses
 * roughly the model's parameter count in GB (in q4 quantization), plus a
 * context-window buffer. The Studio also needs RAM for macOS + Docker +
 * the data services. Thresholds below leave 30–40 GB headroom for that.
 *
 * Returns null when `ramGB` is null (sysctl unavailable) so the caller
 * falls back to the platform-default recommendation. (Pure helper —
 * exported for unit tests.)
 */
export function recommendLlmModel(ramGB: number | null): string | null {
  if (ramGB === null) return null;
  // Tier on TOTAL model footprint, not param count: the LLM shares unified
  // memory with ~22 Docker containers + Postgres, so each tier leaves headroom
  // for the rest of the stack. Boundaries match the #98 sizing table.
  if (ramGB >= 64) return 'qwen3.6:35b-a3b';
  if (ramGB >= 32) return 'qwen3:14b';
  if (ramGB >= 16) return 'qwen2.5:7b';
  return 'qwen2.5:3b';
}

/**
 * Prompt the operator to pick an LLM model. Skipped when `--yes` is set
 * (returns the conservative default) or when `--llm-model` was passed
 * (caller short-circuits before this is reached).
 *
 * Pre-selects based on the node's detected unified memory — 64 GB+ gets the
 * qwen3.6:35b-a3b MoE, 32–64 GB gets qwen3:14b, 16–32 GB gets qwen2.5:7b,
 * ≤ 16 GB gets qwen2.5:3b. When detection fails (non-macOS, sysctl missing),
 * defaults to DEFAULT_LLM_MODEL (the conservative scripted default).
 *
 * "Other..." branches to a text input validated against the same
 * MODEL_NAME_RE the LaunchAgent uses for setenv injection safety.
 */
async function selectLlmModel(opts: { yes?: boolean }): Promise<string> {
  if (opts.yes) return DEFAULT_LLM_MODEL;

  const ramGB = await detectUnifiedMemoryGB();
  const recommended = recommendLlmModel(ramGB) ?? DEFAULT_LLM_MODEL;
  const ramNote = ramGB !== null
    ? `Detected ${ramGB} GB unified memory — pre-selecting ${recommended}.`
    : `Couldn't detect Studio memory — defaulting to ${recommended} (override if your config differs).`;

  p.note(ramNote, 'Hardware');

  const choice = unwrap(
    await p.select({
      message: 'Choose the LLM model to pull + run',
      initialValue: recommended,
      options: [
        ...LLM_MODEL_CHOICES.map((c) => ({ value: c.value, label: c.label, hint: c.hint })),
        {
          value: OTHER_SENTINEL,
          label: 'Other…',
          hint: 'Specify any Ollama model name (e.g. mistral-small:24b)',
        },
      ],
    }),
  );

  if (choice !== OTHER_SENTINEL) return choice;

  return unwrap(
    await p.text({
      message: 'Ollama model name',
      placeholder: 'e.g. mistral-small:24b',
      validate: (v) =>
        /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(v ?? '')
          ? undefined
          : 'Letters, digits, `.`, `:`, `_`, `-`, `/` only; must start with alphanumeric',
    }),
  );
}

/** Rough wall-clock estimate for pulling an Ollama model, based on the
 *  size suffix in the tag. Used to populate the Ollama-pull spinner so
 *  the operator knows whether to wait or step away. Estimates assume a
 *  ~100 Mbps connection; faster networks finish proportionally sooner.
 *
 *  Sparse-MoE shapes (`8x22b`) are matched before the plain `Nb` parse
 *  because their size suffix in the tag refers to per-expert size, not
 *  the total model footprint. */
export function estimatedPullTime(model: string): string {
  // Bounded digit runs (real Ollama tags never exceed 3-digit expert counts
  // / 4-digit sizes) so the search can't backtrack super-linearly on a long
  // input.
  if (/\d{1,3}x\d{1,3}b/i.test(model)) return '~60+ min for frontier MoE';
  const match = /(\d{1,4})b\b/i.exec(model);
  if (!match) return 'time depends on model size';
  const size = Number.parseInt(match[1]!, 10);
  if (size <= 13) return '~3–5 min for ≤ 13B-class';
  if (size <= 35) return '~15–30 min for ~32B-class';
  if (size <= 80) return '~30–60 min for 70B-class';
  return '~60+ min for frontier-class';
}

function kvBool(b: boolean): string {
  return b ? pc.green('on') : pc.yellow('off');
}

function kvFileVault(v: boolean | 'unknown'): string {
  if (v === 'unknown') return pc.dim('unknown');
  return v ? pc.green('on') : pc.dim('off');
}

function kvHealth(h: 'healthy' | 'unhealthy' | 'starting' | 'none'): string {
  switch (h) {
    case 'healthy':
      return pc.green('✓');
    case 'unhealthy':
      return pc.red('✗');
    case 'starting':
      return pc.yellow('…');
    case 'none':
      return pc.dim('-');
  }
}

function repoPathFromLocate(out: LocateOutcome): string | null {
  if (out.kind === 'found' || out.kind === 'cloned') return out.path;
  return null;
}

function handleLocateError(out: LocateOutcome, owner: string, name: string): void {
  switch (out.kind) {
    case 'explicit-not-a-node-repo':
      p.cancel(
        `${out.path} doesn't look like a node repo (missing one of docker-compose-prod.yml / supabase/init/pgsodium_getkey_env.sh). Point --repo-dir at the right place.`,
      );
      return;
    case 'gh-not-installed':
      p.cancel('`gh` not installed — install via `brew install gh` and re-run.');
      return;
    case 'clone-failed':
      p.cancel(
        `Couldn't clone ${owner}/${name}: ${out.reason}. Check repo exists + you have access.`,
      );
      return;
    case 'clone-disallowed':
      p.cancel(
        'No checked-out node repo found and --no-clone (or similar) was set. Provide --repo-dir.',
      );
      return;
    case 'found':
    case 'cloned':
      // Success cases — handleLocateError shouldn't be called for them, but
      // listing here makes the switch exhaustive so the `never` check below
      // catches any new variant added to LocateOutcome.
      return;
    default: {
      // Compile-time exhaustiveness — if LocateOutcome gains a new variant
      // and isn't handled above, TypeScript fails this assignment.
      assertNever(out);
      return;
    }
  }
}

/**
 * Verify `gh` is signed in. If not, surface the one-line command to fix and
 * wait for the operator. Doesn't auto-run `gh auth login` since it opens a
 * browser flow and we don't want to fight it. Surfaces `gh auth status`'s
 * stderr so a wrong-account / missing-scope situation isn't silent.
 */
async function ensureGhAuth(): Promise<void> {
  const status = await safeExeca('gh', ['auth', 'status']);
  if (status === null) {
    p.cancel('`gh` not on PATH. Install via `brew install gh` and re-run.');
    process.exit(1);
  }
  if (status.exitCode === 0) return;

  const detail = (status.stderr || status.stdout).trim();
  p.note(
    [
      '`gh` is not signed in (or signed in to a different account / missing scope).',
      detail ? '' : undefined,
      detail ? pc.dim(detail) : undefined,
      '',
      'In another shell:',
      '',
      pc.cyan('gh auth login --web'),
      '',
      pc.dim('Then come back and press Enter.'),
    ]
      .filter((l): l is string => typeof l === 'string')
      .join('\n'),
    'Manual step',
  );
  unwrap(await p.confirm({ message: 'gh signed in?', initialValue: true }));
}

/**
 * Tailscale needs an interactive browser signin. We surface the command +
 * wait for confirmation rather than spawning it ourselves — operators run
 * different node setups (start at login vs. on-demand) and we don't want
 * to second-guess. Tailscale is optional; the rest of the bootstrap
 * continues without it (out-of-band SSH is just less convenient).
 */
async function promptTailscaleSignin(): Promise<void> {
  const status = await safeExeca('tailscale', ['status']);
  if (status !== null && status.exitCode === 0) return;

  p.note(
    [
      'Tailscale needs to be signed in (or you can skip — Tailscale is',
      'optional; it provides out-of-band SSH from your laptop. The rest',
      'of the bootstrap continues without it).',
      '',
      'In another shell:',
      '',
      pc.cyan('tailscale up'),
      '',
      pc.dim('Accept the device on your tailnet, then come back and press Enter.'),
    ].join('\n'),
    'Manual step',
  );
  unwrap(await p.confirm({ message: 'Tailscale signed in (or skipped)?', initialValue: true }));
}

interface LoadSecretInput {
  region: string;
  account: SecretAccount;
  /** Friendly name for prompts and notes. */
  label: string;
  /** Placeholder hint shown in the paste prompt. Ignored when `generate` is set. */
  placeholder?: string;
  /** Format check applied to both Keychain reads (so a stale-bad value is
   *  treated as missing) and operator paste input. */
  validate: (v: string) => string | undefined;
  /** When set, on Keychain miss / validate-fail, generate a fresh value
   *  instead of prompting. Used by `--local-only` for the pgsodium key —
   *  no `init` needed.
   *
   *  CRITICAL: when `generate` is set we MUST be able to persist the
   *  generated value to Keychain. Otherwise the next bootstrap re-run
   *  generates a different fresh key and silently destroys any data
   *  encrypted under the previous key. So save failure in the generate
   *  path is a hard exit, not a warning. (review B1) */
  generate?: () => string;
}

/**
 * Materialize a secret. Three paths, in order:
 *
 *   1. Keychain hit + valid → return it.
 *   2. Else if `generate` is set → generate fresh, MUST persist (hard fail
 *      if save fails), return. The Keychain item is the durable record;
 *      losing it later means losing whatever it encrypted.
 *   3. Else → prompt operator to paste, validate, persist with a warning
 *      on save failure (the operator can paste again next time).
 *
 * If `validate` rejects an existing Keychain item, we surface the swap
 * explicitly before regenerating/reprompting — destructive overwrites
 * shouldn't be invisible. (review S1)
 */
async function loadSecret(input: LoadSecretInput): Promise<string> {
  const coords = { region: input.region, account: input.account };
  const spin = p.spinner();
  spin.start(`Reading ${input.label} from Keychain…`);
  const existing = await readSecret(coords);
  if (existing && input.validate(existing) === undefined) {
    spin.stop(pc.green(`✓ ${input.label} read from Keychain.`));
    return existing;
  }

  // Differentiate "missing" from "present-but-bad-format" — the latter is a
  // destructive replacement so we say so out loud.
  spin.stop(
    existing
      ? pc.yellow(`⚠ ${input.label} in Keychain failed format validation — will replace.`)
      : pc.dim(`· ${input.label} not in Keychain.`),
  );

  if (input.generate) {
    const fresh = input.generate();
    const save = await saveSecret(coords, fresh);
    if (!save.written) {
      // Hard fail (review B1) — we generated a fresh value but couldn't
      // persist it. If we continued, the next bootstrap re-run would
      // generate a DIFFERENT fresh value and destroy whatever this one
      // encrypted. Better to bail loudly and let the operator fix the
      // underlying Keychain issue.
      p.cancel(
        `Generated a fresh ${input.label} but couldn't persist it to Keychain: ${save.reason ?? 'unknown'}. ` +
          `Continuing would risk silent key rotation on the next re-run. ` +
          `Resolve the Keychain access (re-grant via Keychain Access.app or check the security CLI) and re-run.`,
      );
      process.exit(1);
    }
    p.note(`${pc.green('✓')} Generated fresh ${input.label} and stored in Keychain.`, 'Keychain');
    return fresh;
  }

  const pasted = unwrap(
    await p.password({
      message: `Paste the ${input.label} for region ${input.region}:`,
      validate: (v) => input.validate(v ?? ''),
    }),
  );
  const save = await saveSecret(coords, pasted);
  if (!save.written) {
    // Paste path: warning is fine since the operator can paste again on the
    // next run. The value isn't lost — it's still wherever they pasted from.
    p.note(
      `${pc.yellow('⚠')} Couldn't persist to Keychain: ${save.reason ?? 'unknown'}. You'll need to paste it again next run.`,
      'Keychain',
    );
  } else {
    p.note(`${pc.green('✓')} Stored ${input.label} in Keychain for re-runs.`, 'Keychain');
  }
  return pasted;
}
