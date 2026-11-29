import { Command, Option } from 'commander';
import * as p from '@clack/prompts';
import pc from 'picocolors';

import { probeCloudflareToken } from '../lib/cloudflare.js';
import { probeTfcToken } from '../lib/tfc.js';
import { detectKeychain, readSecret, saveSecret } from '../lib/keychain.js';
import { safeExeca } from '../lib/exec.js';
import { unwrap } from '../lib/prompts.js';
import {
  commitFile,
  createBranch,
  createRepoFromTemplate,
  getRepoDefaultBranch,
  openPullRequest,
  setRepoSecrets,
} from '../lib/github.js';
import { generatePgsodiumRootKey, renderProdTfvars } from '../lib/secrets.js';
import { findWorkspace } from '../lib/tfc.js';
import { waitForApply, realDeps as realWaitDeps } from '../lib/polling.js';

export interface InitOptions {
  domain?: string;
  region?: string;
  owner?: string;
  template?: string;
  project?: string;
  cfToken?: string;
  cfAccount?: string;
  cfZone?: string;
  tfToken?: string;
  tfOrg?: string;
  ghToken?: string;
  overwrite?: boolean;
  useExistingRepo?: boolean;
  skipWait?: boolean;
  localOnly?: boolean;
  yes?: boolean;
}

/** Pull the GitHub token from `gh auth token` if the CLI is signed in. Lets
 *  operators who use `gh` skip pasting their PAT. Returns null cleanly when
 *  `gh` isn't installed or isn't signed in. */
async function ghTokenFromCli(): Promise<string | null> {
  const r = await safeExeca('gh', ['auth', 'token']);
  if (r === null || r.exitCode !== 0) return null;
  const token = r.stdout.trim();
  return token.length > 0 ? token : null;
}

export const initCommand = new Command('init')
  .description(
    'Stand up the node repo + Cloudflare infrastructure for a new region. Run this on your laptop.',
  )
  .addOption(new Option('--domain <domain>', 'Your registered domain (e.g. example.org)'))
  .addOption(new Option('--region <slug>', 'Short label for your region (e.g. us-ca)'))
  .addOption(new Option('--owner <owner>', 'GitHub owner for the new node repo').default('OpusPopuli'))
  .addOption(
    new Option('--template <owner/repo>', 'Template repo to clone from').default(
      'OpusPopuli/opuspopuli-node',
    ),
  )
  .addOption(new Option('--project <name>', 'tfvars project prefix').default('opuspopuli'))
  .addOption(new Option('--cf-token <token>', 'Cloudflare Account API token').env('CF_TOKEN'))
  .addOption(new Option('--cf-account <id>', 'Cloudflare account ID').env('CF_ACCOUNT'))
  .addOption(new Option('--cf-zone <id>', 'Cloudflare zone ID for your domain').env('CF_ZONE'))
  .addOption(new Option('--tf-token <token>', 'Terraform Cloud user/team token').env('TF_API_TOKEN'))
  .addOption(new Option('--tf-org <org>', 'Terraform Cloud organization').env('TF_CLOUD_ORGANIZATION'))
  .addOption(new Option('--gh-token <token>', 'GitHub Personal Access Token (else gh CLI)').env('GH_TOKEN'))
  .addOption(
    new Option(
      '--overwrite',
      'Overwrite existing Keychain items (pgsodium key, Tunnel token) on a re-run',
    ).default(false),
  )
  .addOption(
    new Option(
      '--use-existing-repo',
      "Continue using a previously-created node repo (don't fail on 'already exists')",
    ).default(false),
  )
  .addOption(new Option('--skip-wait', "Don't poll for Terraform apply; exit after PR open").default(false))
  .addOption(
    new Option(
      '--local-only',
      'Skip the Cloudflare/TFC/PR/tunnel phases. Creates the region repo from template + stores a pgsodium key — enough for `bootstrap --local-only` to work.',
    ).default(false),
  )
  .addOption(new Option('-y, --yes', 'Skip the final confirmation').default(false))
  .action(async (opts: InitOptions) => {
    p.intro(pc.bgCyan(pc.black(' create-op-node init ')));
    printWelcomeNote(opts);

    const region = await resolveRegion(opts);
    const owner = opts.owner ?? 'OpusPopuli';
    const newRepoName = `opuspopuli-node-${region}`;
    const newRepoFull = `${owner}/${newRepoName}`;
    warnIgnoredLocalOnlyFlags(opts);

    // Collect domain + Cloudflare + TFC creds when running in production mode.
    // Returns null in --local-only — downstream branches on this once and the
    // typed presence carries through (no non-null assertions). (S1)
    const publicConfig = opts.localOnly ? null : await collectPublicConfig(opts);
    const ghToken = await resolveGhToken(opts);
    const keychain = await detectKeychain();
    printSecretStoreNote(keychain);

    await confirmPlan({ opts, region, owner, newRepoFull, publicConfig });

    const created = await createRegionRepo({ opts, ghToken, owner, newRepoName, newRepoFull, region });
    if (publicConfig) {
      await seedRepoSecrets({ ghToken, publicConfig, newRepoFull });
    }
    const pr = publicConfig
      ? await openInfraPr({ opts, ghToken, region, newRepoFull, publicConfig, created })
      : null;

    await persistPgsodiumKey({ keychain, opts, region });

    // Local-only flow ends here. Gating on publicConfig (not opts.localOnly)
    // lets TS narrow it to non-null for the TFC poll block below.
    if (!publicConfig) {
      printLocalOnlyOutro({ region, newRepoFull });
      return;
    }
    if (!pr) {
      throw new Error('init: PR creation step did not run despite publicConfig present');
    }

    const proceed = await pauseForMerge({ pr, opts });
    if (!proceed) return;

    const tunnelToken = await fetchTunnelToken({ publicConfig });
    await persistTunnelToken({ keychain, region, tunnelToken });
    printDoneOutro(region);
  });

// ----------------------------------------------------------------------------
// Init phases
// ----------------------------------------------------------------------------
// The command action delegates to these phase helpers so no single function
// exceeds the cognitive-complexity budget. Each is behavior-preserving — the
// interactive prompts, spinners, and process.exit calls are relocated
// verbatim, restructured only with early returns to flatten nesting.

function printWelcomeNote(opts: InitOptions): void {
  p.note(
    opts.localOnly
      ? [
          'Local-only setup — creates the region repo from template + a pgsodium key.',
          'No Cloudflare, no Terraform Cloud, no public exposure.',
          '',
          pc.dim('Phase 1: laptop side (now) — GitHub repo from template + Keychain.'),
          pc.dim('Phase 2: Studio side — `create-op-node bootstrap --local-only`.'),
          '',
          pc.dim('When you\'re ready to expose publicly, re-run `init` without --local-only.'),
        ].join('\n')
      : [
          'This walks you from a sealed Mac Studio + a Cloudflare account to a',
          'live federation node serving traffic at api-<region>.<your-domain>.',
          '',
          pc.dim('Phase 1: laptop side (now) — Cloudflare, GitHub, Terraform Cloud.'),
          pc.dim('Phase 2: Studio side — run `create-op-node bootstrap` on the Mac.'),
        ].join('\n'),
    'Welcome',
  );
}

/**
 * A region slug: lowercase letters, digits and inner hyphens, 2–32 chars. It
 * names hosts (`auth-<region>.<domain>`), so it must be a valid DNS label: no
 * dot (`us.ca` would nest a subdomain) and no hyphen at either end.
 */
export const REGION_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])$/;
const REGION_SLUG_HINT = 'lowercase letters, digits and inner hyphens; 2–32 chars (e.g. us-ca)';

// Region label (used as the Keychain service suffix, R2 prefix and host names).
async function resolveRegion(opts: InitOptions): Promise<string> {
  if (opts.region) {
    if (!REGION_SLUG.test(opts.region)) {
      p.cancel(`--region "${opts.region}": ${REGION_SLUG_HINT}.`);
      process.exit(1);
    }
    return opts.region;
  }
  return unwrap(
    await p.text({
      message: 'Short region label (used as the Keychain service suffix, R2 prefix and host names)?',
      placeholder: 'us-ca',
      validate: (v) => (REGION_SLUG.test(v ?? '') ? undefined : REGION_SLUG_HINT),
    }),
  );
}

// Warn if the operator passed flags that don't apply to --local-only. They'd
// otherwise be silently ignored and the operator would wonder why their
// token/domain/etc. seemed to do nothing. (S2/S3)
function warnIgnoredLocalOnlyFlags(opts: InitOptions): void {
  if (!opts.localOnly) return;
  const ignored = listIgnoredLocalOnlyFlags(opts);
  if (ignored.length === 0) return;
  p.note(
    pc.yellow(
      `⚠ The following ${ignored.length === 1 ? 'flag is' : 'flags are'} ignored with --local-only:\n` +
        `  ${ignored.join(', ')}\n` +
        pc.dim('These configure Cloudflare / TFC / PR-merge flow, which --local-only skips.'),
    ),
    'Notice',
  );
}

// ---- GitHub auth: flag > signed-in gh CLI > paste prompt ----
async function resolveGhToken(opts: InitOptions): Promise<string> {
  let ghToken = opts.ghToken;
  if (!ghToken) {
    const fromCli = await ghTokenFromCli();
    if (fromCli) {
      const useCli = unwrap(
        await p.confirm({
          message: 'Found a signed-in `gh` CLI — use its token?',
          initialValue: true,
        }),
      );
      if (useCli) ghToken = fromCli;
    }
  }
  if (!ghToken) {
    ghToken = await collectSecret(
      undefined,
      'GitHub Personal Access Token (repo scope)',
      'github',
    );
  }
  return ghToken;
}

function printSecretStoreNote(keychain: Awaited<ReturnType<typeof detectKeychain>>): void {
  const kcNote = keychain.available
    ? `✓ macOS Keychain available — pgsodium key + Tunnel token will be saved to your login keychain.\n` +
      pc.dim('Note: items don\'t sync to iCloud Keychain via the security CLI.\n') +
      pc.dim('On the Studio, bootstrap will read locally and prompt you to paste if missing.')
    : `⚠ ${keychain.reason ?? 'Keychain unavailable'}. Secrets will be printed for manual stash.`;
  p.note(kcNote, 'Secret store');
}

// ---- Plan summary + confirm ----
async function confirmPlan(args: {
  opts: InitOptions;
  region: string;
  owner: string;
  newRepoFull: string;
  publicConfig: PublicConfig | null;
}): Promise<void> {
  const { opts, region, owner, newRepoFull, publicConfig } = args;
  const orgWriteAccess = pc.dim(`required for ${owner}`);
  p.note(
    opts.localOnly
      ? [
          `Region label:        ${pc.cyan(region)}`,
          `New node repo:       ${pc.cyan(newRepoFull)}`,
          `Template:            ${pc.dim(opts.template ?? 'OpusPopuli/opuspopuli-node')}`,
          `GH org write access: ${orgWriteAccess}`,
          ``,
          `Will create the repo from template (private, no Cloudflare),`,
          `and store a fresh pgsodium key in Keychain. That's it — no PR,`,
          `no terraform, no tunnel token. Bootstrap on the Studio with`,
          `\`bootstrap --local-only --region ${region}\` next.`,
        ].join('\n')
      : [
          `Region label:        ${pc.cyan(region)}`,
          `Domain:              ${pc.cyan(publicConfig?.domain ?? '')}`,
          `New node repo:       ${pc.cyan(newRepoFull)}`,
          `Template:            ${pc.dim(opts.template ?? 'OpusPopuli/opuspopuli-node')}`,
          `TFC organization:    ${pc.cyan(publicConfig?.tfOrg ?? '')}`,
          `GH org write access: ${orgWriteAccess}`,
          ``,
          `Will create the repo, seed 5 secrets, write prod.tfvars on a branch,`,
          `open a PR, generate a fresh pgsodium key, and (after you merge) wait`,
          `for terraform apply to finish and retrieve the Tunnel token.`,
        ].join('\n'),
    'Plan',
  );

  if (opts.yes) return;
  const go = unwrap(await p.confirm({ message: 'Proceed?', initialValue: true }));
  if (!go) {
    p.cancel('Cancelled.');
    process.exit(0);
  }
}

// ---- Execute: create repo (idempotent on HTTP 422 already-exists) ----
async function createRegionRepo(args: {
  opts: InitOptions;
  ghToken: string;
  owner: string;
  newRepoName: string;
  newRepoFull: string;
  region: string;
}): Promise<{ fullName: string; defaultBranch: string }> {
  const { opts, ghToken, owner, newRepoName, newRepoFull, region } = args;
  const repoSpin = p.spinner();
  repoSpin.start(`Creating ${newRepoFull} from ${opts.template}…`);
  try {
    const created = await createRepoFromTemplate({
      token: ghToken,
      template: opts.template ?? 'OpusPopuli/opuspopuli-node',
      owner,
      name: newRepoName,
      description: `Opus Populi node deployment for ${region}`,
    });
    repoSpin.stop(pc.green(`✓ Created ${created.fullName}`));
    return { fullName: created.fullName, defaultBranch: created.defaultBranch };
  } catch (err) {
    // The most likely re-run failure mode: the repo already exists from a
    // previous partial run. The GitHub API responds with HTTP 422 for that
    // case — status code is the API contract, message text isn't. Don't
    // regex on the message; it can change.
    const status =
      typeof err === 'object' && err !== null && 'status' in err
        ? (err as { status: number }).status
        : 0;
    const message = (err as Error).message ?? 'unknown error';

    if (status !== 422) {
      repoSpin.stop(pc.red(`✗ Couldn't create repo: ${message}`));
      p.cancel('Fix the issue and re-run.');
      process.exit(1);
    }

    repoSpin.stop(pc.yellow(`⚠ ${newRepoFull} already exists.`));
    const reuse =
      opts.useExistingRepo ||
      unwrap(
        await p.confirm({
          message: `Continue with the existing ${newRepoFull}? (Re-seeds secrets + re-commits prod.tfvars on a fresh branch.)`,
          initialValue: true,
        }),
      );
    if (!reuse) {
      p.cancel(
        `Delete ${newRepoFull} on GitHub and re-run, or pass --use-existing-repo to skip this prompt.`,
      );
      process.exit(0);
    }
    // Synthesize the same shape `createRepoFromTemplate` returns so the rest
    // of the flow doesn't care which path got us here. Query the repo's ACTUAL
    // default branch (it may not be `main` — older operator habit, org default)
    // so the branch + PR steps target a branch that exists. (#41)
    const fetched = await getRepoDefaultBranch({ token: ghToken, repo: newRepoFull });
    if (fetched === null) {
      p.note(
        pc.yellow(
          `⚠ Couldn't read ${newRepoFull}'s default branch — assuming "main". ` +
            'If the branch/PR steps fail, check the repo\'s default branch on GitHub.',
        ),
        'Notice',
      );
    }
    return { fullName: newRepoFull, defaultBranch: fetched ?? 'main' };
  }
}

// ---- Execute: seed 5 repo secrets (production mode only) ----
async function seedRepoSecrets(args: {
  ghToken: string;
  publicConfig: PublicConfig;
  newRepoFull: string;
}): Promise<void> {
  const { ghToken, publicConfig, newRepoFull } = args;
  const secrets: Array<{ name: string; value: string }> = [
    { name: 'CLOUDFLARE_API_TOKEN', value: publicConfig.cfToken },
    { name: 'CLOUDFLARE_ACCOUNT_ID', value: publicConfig.cfAccount },
    { name: 'CLOUDFLARE_ZONE_ID', value: publicConfig.cfZone },
    { name: 'TF_API_TOKEN', value: publicConfig.tfToken },
    { name: 'TF_CLOUD_ORGANIZATION', value: publicConfig.tfOrg },
  ];
  const secSpin = p.spinner();
  secSpin.start(`Seeding ${secrets.length} repo secrets…`);
  const { seeded, failed } = await setRepoSecrets({ token: ghToken, repo: newRepoFull, secrets });
  if (failed) {
    secSpin.stop(pc.red(`✗ Failed to set ${failed.name}: ${failed.reason}`));
    const remaining = secrets.slice(seeded.length).map((x) => x.name);
    p.cancel(
      [
        seeded.length > 0
          ? `Already seeded on ${newRepoFull}: ${seeded.join(', ')}.`
          : `Nothing seeded yet on ${newRepoFull}.`,
        `Still pending: ${remaining.join(', ')}.`,
        '',
        `Make sure your --gh-token PAT has "Actions Secrets: write" (fine-grained) or \`repo\` scope (classic).`,
        `Re-run with --use-existing-repo to retry (GitHub will overwrite the already-set secrets idempotently).`,
      ].join('\n'),
    );
    process.exit(1);
  }
  secSpin.stop(pc.green(`✓ Seeded ${secrets.length} secrets on ${newRepoFull}`));
}

// ---- Execute: branch + tfvars + PR (production mode only) ----
// Branch name is timestamped (ISO compact, UTC) so re-runs don't collide
// with a leftover branch from a previous partial run.
async function openInfraPr(args: {
  opts: InitOptions;
  ghToken: string;
  region: string;
  newRepoFull: string;
  publicConfig: PublicConfig;
  created: { defaultBranch: string };
}): Promise<Awaited<ReturnType<typeof openPullRequest>>> {
  const { opts, ghToken, region, newRepoFull, publicConfig, created } = args;
  const branch = `init/region-${region}-${isoStampUtc(new Date())}`;
  const setupSpin = p.spinner();
  setupSpin.start(`Writing prod.tfvars on branch ${branch}…`);
  try {
    await createBranch({
      token: ghToken,
      repo: newRepoFull,
      branch,
      fromBranch: created.defaultBranch,
    });
    const tfvars = renderProdTfvars({
      project: opts.project ?? 'opuspopuli',
      domain: publicConfig.domain,
      region,
      occupiedRulesetPhases: publicConfig.occupiedRulesetPhases,
    });
    await commitFile({
      token: ghToken,
      repo: newRepoFull,
      branch,
      path: 'infra/cloudflare/environments/prod.tfvars',
      content: tfvars,
      message: `init: prod.tfvars for ${region}`,
    });
  } catch (err) {
    setupSpin.stop(pc.red(`✗ Couldn't write tfvars: ${(err as Error).message}`));
    p.cancel('The repo exists but the branch / commit failed. Open it on GitHub and inspect.');
    process.exit(1);
  }
  setupSpin.stop(pc.green('✓ Wrote prod.tfvars'));

  const prSpin = p.spinner();
  prSpin.start('Opening pull request…');
  try {
    const pr = await openPullRequest({
      token: ghToken,
      repo: newRepoFull,
      head: branch,
      base: created.defaultBranch,
      title: `init: bring up region ${region}`,
      body: [
        `Initial region deployment for **${region}** (${publicConfig.domain}).`,
        '',
        'Adds `infra/cloudflare/environments/prod.tfvars`. Merging this PR triggers',
        '`cloudflare-infra.yml` which runs `terraform apply` against the',
        `\`${publicConfig.tfOrg}\` Terraform Cloud organization, provisioning the Cloudflare`,
        'Tunnel, DNS records, R2 buckets, and Pages project.',
        '',
        `Generated by \`create-op-node init\`.`,
      ].join('\n'),
    });
    prSpin.stop(pc.green(`✓ Opened PR #${pr.number}`));
    return pr;
  } catch (err) {
    prSpin.stop(pc.red(`✗ Couldn't open PR: ${(err as Error).message}`));
    p.cancel('Branch + tfvars are committed; open the PR by hand on GitHub.');
    process.exit(1);
  }
}

// ---- pgsodium master key (read existing OR generate fresh) ----
//
// Three branches: Keychain hit + key present + no --overwrite → surface the
// existing key; Keychain hit + missing/--overwrite → generate + save; no
// Keychain → generate + print for manual stash.
async function persistPgsodiumKey(args: {
  keychain: Awaited<ReturnType<typeof detectKeychain>>;
  opts: InitOptions;
  region: string;
}): Promise<void> {
  const { keychain, opts, region } = args;
  const pgsodiumCoords = { region, account: 'pgsodium-root-key' as const };
  const keyLabel = `org.opuspopuli.${region}/pgsodium-root-key`;

  if (!keychain.available) {
    const fresh = generatePgsodiumRootKey();
    await printKeyForManualSave(fresh, keyLabel);
    return;
  }

  const existing = opts.overwrite ? null : await readSecret(pgsodiumCoords);
  if (existing && /^[a-f0-9]{64}$/.test(existing)) {
    p.note(
      `${pc.green('✓')} Re-using existing pgsodium master key from Keychain (${pc.cyan(keyLabel)}). Pass --overwrite to rotate.`,
      'Secret',
    );
    return;
  }

  const fresh = generatePgsodiumRootKey();
  const r = await saveSecret(pgsodiumCoords, fresh);
  if (r.written) {
    p.note(
      `${pc.green('✓')} pgsodium master key${r.updated ? ' rotated' : ' saved'} to Keychain as ${pc.cyan(keyLabel)}.`,
      'Secret',
    );
  } else {
    await printKeyForManualSave(fresh, keyLabel, r.reason);
  }
}

function printLocalOnlyOutro(args: { region: string; newRepoFull: string }): void {
  const { region, newRepoFull } = args;
  p.outro(
    pc.cyan(
      [
        `Region ${region} provisioned for local-only mode.`,
        `Repo: https://github.com/${newRepoFull}`,
        ``,
        `Next: on the Studio (fresh or otherwise — bootstrap installs`,
        `brew packages it needs), run:`,
        `  npx create-op-node bootstrap --region ${region} --local-only`,
        ``,
        `When you're ready to expose publicly, re-run BOTH \`init\` and`,
        `\`bootstrap\` without --local-only. Same region repo + pgsodium key`,
        `promote cleanly to the production-shaped deploy.`,
      ].join('\n'),
    ),
  );
}

// Pause for the operator to merge the infra PR. Returns false when the flow
// should stop here (--skip-wait, or the operator hasn't merged yet).
async function pauseForMerge(args: {
  pr: { htmlUrl: string };
  opts: InitOptions;
}): Promise<boolean> {
  const { pr, opts } = args;
  if (opts.skipWait) {
    p.outro(
      pc.cyan(
        `Review + merge ${pr.htmlUrl} when ready. Re-run with no --skip-wait or run \`npx create-op-node verify\` afterwards.`,
      ),
    );
    return false;
  }

  p.note(
    [
      `Open the PR: ${pc.cyan(pr.htmlUrl)}`,
      '',
      'Review the `terraform plan` comment, then merge to main.',
      'The workflow then runs `terraform apply` against Terraform Cloud.',
    ].join('\n'),
    'Next step: review + merge',
  );
  const merged = unwrap(await p.confirm({ message: 'PR merged?', initialValue: false }));
  if (!merged) {
    p.outro(
      pc.cyan(`No worries — re-run \`create-op-node init --skip-wait\` later to skip this step, or finish manually.`),
    );
    return false;
  }
  return true;
}

// ---- Poll TFC for apply completion + fetch the tunnel token ----
async function fetchTunnelToken(args: { publicConfig: PublicConfig }): Promise<string> {
  const { publicConfig } = args;
  const ws = await findWorkspace({
    token: publicConfig.tfToken,
    organization: publicConfig.tfOrg,
    tags: ['opuspopuli', 'cloudflare'],
  });
  if (!ws) {
    p.cancel(
      `Couldn't find a TFC workspace tagged opuspopuli + cloudflare in ${publicConfig.tfOrg}. ` +
        `Check the workflow's run log; the workspace is created on first apply.`,
    );
    process.exit(1);
  }

  const tunnelToken = await waitForApplyAndFetchTunnelToken({
    token: publicConfig.tfToken,
    organization: publicConfig.tfOrg,
    workspaceId: ws.id,
    runId: ws.currentRunId,
  });
  if (!tunnelToken) {
    p.cancel(
      `Terraform apply didn't produce a tunnel_token output. Check the run on TFC; if it succeeded, the output may be named differently — patch and re-run, or fetch via 'terraform output -raw tunnel_token'.`,
    );
    process.exit(1);
  }
  return tunnelToken;
}

async function persistTunnelToken(args: {
  keychain: Awaited<ReturnType<typeof detectKeychain>>;
  region: string;
  tunnelToken: string;
}): Promise<void> {
  const { keychain, region, tunnelToken } = args;
  const tunnelCoords = { region, account: 'tunnel-token' as const };
  const tunnelLabel = `org.opuspopuli.${region}/tunnel-token`;
  if (!keychain.available) {
    await printKeyForManualSave(tunnelToken, tunnelLabel);
    return;
  }
  const r = await saveSecret(tunnelCoords, tunnelToken);
  if (r.written) {
    p.note(
      `${pc.green('✓')} Tunnel token saved to Keychain as ${pc.cyan(tunnelLabel)}.`,
      'Secret',
    );
  } else {
    await printKeyForManualSave(tunnelToken, tunnelLabel, r.reason);
  }
}

function printDoneOutro(region: string): void {
  p.outro(
    pc.cyan(
      `Region ${region} is provisioned. Next: \`npx create-op-node bootstrap\` on the Mac Studio.`,
    ),
  );
}

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------

/** Source-specific minimums — every real-world token from these issuers is
 *  longer than the floor, so a short input is a typo or paste error. */
const MIN_TOKEN_LENGTH: Record<SecretKind, number> = {
  cloudflare: 40,
  tfc: 40,
  github: 40,
  generic: 20,
};

type SecretKind = 'cloudflare' | 'tfc' | 'github' | 'generic';

/** Pure description of which init phases will run given the operator's
 *  flags. Useful for testing the flag-routing logic without touching the
 *  action handler (which shells out to GH / Cloudflare / TFC). The action
 *  uses the same `opts.localOnly` directly; this is a docs + test seam. */
export function summarizePhases(opts: Pick<InitOptions, 'localOnly'>): {
  cloudflareProbe: boolean;
  tfcProbe: boolean;
  seedSecrets: boolean;
  branchAndPR: boolean;
  tunnelTokenWait: boolean;
} {
  const production = !opts.localOnly;
  return {
    cloudflareProbe: production,
    tfcProbe: production,
    seedSecrets: production,
    branchAndPR: production,
    tunnelTokenWait: production,
  };
}

/** Which production-only flags the operator passed but which won't be used
 *  in `--local-only` mode. Surfaced as a warning so the operator knows their
 *  --cf-token / --domain / etc. weren't silently swallowed. (review S2/S3) */
export function listIgnoredLocalOnlyFlags(opts: InitOptions): string[] {
  const ignored: string[] = [];
  if (opts.domain) ignored.push('--domain');
  if (opts.cfToken) ignored.push('--cf-token');
  if (opts.cfAccount) ignored.push('--cf-account');
  if (opts.cfZone) ignored.push('--cf-zone');
  if (opts.tfToken) ignored.push('--tf-token');
  if (opts.tfOrg) ignored.push('--tf-org');
  if (opts.skipWait) ignored.push('--skip-wait');
  return ignored;
}

/** All the inputs init needs when running the full production flow.
 *  Returned by `collectPublicConfig` (whose presence is gated on
 *  `!opts.localOnly`). Carrying this around as a tagged shape lets the
 *  downstream code use the fields without non-null assertions. */
export interface PublicConfig {
  domain: string;
  cfToken: string;
  cfAccount: string;
  cfZone: string;
  tfToken: string;
  tfOrg: string;
  /** Ruleset phases the zone already has a ruleset in (see probeCloudflareToken). */
  occupiedRulesetPhases: string[];
}

/** Prompt for + verify Cloudflare and Terraform Cloud creds. Exits the
 *  process on any verification failure. Only called in production mode;
 *  in --local-only mode the caller passes `null` straight through. */
async function collectPublicConfig(opts: InitOptions): Promise<PublicConfig> {
  const domain = opts.domain
    ? opts.domain
    : unwrap(
        await p.text({
          message: 'Domain registered in Cloudflare?',
          placeholder: 'example.org',
          validate: (v) => {
            if (!v) return 'Required';
            return v.includes('.') ? undefined : 'Missing a TLD?';
          },
        }),
      );

  // ---- Cloudflare token --------------------------------------------------
  const cfToken = await collectSecret(
    opts.cfToken,
    'Cloudflare Account API token (input hidden)',
    'cloudflare',
  );
  const cfAccount = await collectId(opts.cfAccount, 'Cloudflare account ID');
  const cfZone = await collectId(opts.cfZone, `Cloudflare zone ID for ${domain}`);

  const cfSpin = p.spinner();
  cfSpin.start('Verifying Cloudflare token + 7 scopes…');
  const cfProbe = await probeCloudflareToken({
    token: cfToken,
    accountId: cfAccount,
    zoneId: cfZone,
  });
  if (!cfProbe.ok) {
    cfSpin.stop(pc.red('✗ Cloudflare token check failed.'));
    for (const issue of cfProbe.issues) console.error(`  - ${issue}`);
    p.cancel('Fix the token in the Cloudflare dashboard, then re-run.');
    process.exit(1);
  }
  cfSpin.stop(pc.green('✓ Cloudflare token valid, 7 scopes present.'));
  if (cfProbe.occupiedRulesetPhases.length > 0) {
    p.log.warn(
      `This zone already has a ruleset in ${cfProbe.occupiedRulesetPhases.join(', ')}. ` +
        `prod.tfvars will leave the zone's rulesets alone (manage_zone_rulesets = false), ` +
        `and the plan will refuse the map-shapes host until you adopt that ruleset or ` +
        `have its owner guard this host — see the TODO in prod.tfvars.`,
    );
  }

  // ---- Terraform Cloud token ---------------------------------------------
  const tfToken = await collectSecret(
    opts.tfToken,
    'Terraform Cloud user/team API token',
    'tfc',
  );
  const tfOrg = opts.tfOrg
    ? opts.tfOrg
    : unwrap(
        await p.text({
          message: 'Terraform Cloud organization name?',
          placeholder: 'op-region-ca',
        }),
      );

  const tfSpin = p.spinner();
  tfSpin.start('Verifying Terraform Cloud token + organization…');
  const tfProbe = await probeTfcToken({ token: tfToken, organization: tfOrg });
  if (!tfProbe.ok) {
    tfSpin.stop(pc.red('✗ Terraform Cloud check failed.'));
    for (const issue of tfProbe.issues) console.error(`  - ${issue}`);
    p.cancel('Fix the token / org, then re-run.');
    process.exit(1);
  }
  const asUser = tfProbe.userName ? ` (as ${tfProbe.userName})` : '';
  tfSpin.stop(
    pc.green(
      `✓ TFC token valid${asUser}, org "${tfOrg}" reachable.`,
    ),
  );

  return {
    domain,
    cfToken,
    cfAccount,
    cfZone,
    tfToken,
    tfOrg,
    occupiedRulesetPhases: cfProbe.occupiedRulesetPhases,
  };
}

async function collectSecret(
  preset: string | undefined,
  message: string,
  kind: SecretKind = 'generic',
): Promise<string> {
  if (preset) return preset;
  const min = MIN_TOKEN_LENGTH[kind];
  const v = unwrap(
    await p.password({
      message,
      validate: (v) =>
        v && v.length >= min
          ? undefined
          : `That looks too short — expected at least ${min} characters for a ${kind} token`,
    }),
  );
  return v;
}

async function collectId(preset: string | undefined, message: string): Promise<string> {
  if (preset) return preset;
  const v = unwrap(
    await p.text({
      message,
      placeholder: '0000000000000000000000000000000',
      validate: (v) =>
        /^[a-f0-9]{32}$/.test(v ?? '') ? undefined : 'Expected 32 hex characters',
    }),
  );
  return v;
}

async function printKeyForManualSave(
  value: string,
  label: string,
  reason?: string,
): Promise<void> {
  p.note(
    [
      reason ? `${pc.red('✗')} ${reason}` : '',
      `Save this value to your secret store as ${pc.cyan(label)}:`,
      '',
      pc.yellow(value),
      '',
      pc.dim('It will not be shown again.'),
      pc.dim('On the Studio, bootstrap will prompt you to paste it back.'),
    ]
      .filter((line) => line.length > 0)
      .join('\n'),
    'Manual save',
  );
  unwrap(
    await p.confirm({
      message: 'Value stashed?',
      initialValue: true,
    }),
  );
}

/** Compact ISO timestamp suitable for a git branch name: 20260618-184530Z.
 *  UTC so re-runs across timezones sort coherently. */
function isoStampUtc(d: Date): string {
  const pad = (n: number, w = 2) => n.toString().padStart(w, '0');
  return (
    `${d.getUTCFullYear()}` +
    `${pad(d.getUTCMonth() + 1)}` +
    `${pad(d.getUTCDate())}` +
    `-` +
    `${pad(d.getUTCHours())}` +
    `${pad(d.getUTCMinutes())}` +
    `${pad(d.getUTCSeconds())}Z`
  );
}

interface WaitInput {
  token: string;
  organization: string;
  workspaceId: string;
  runId: string | null;
}

/** Thin command-side adapter for the polling lib — renders Clack spinner
 *  state from the lib's progress callback + maps the discriminated outcome
 *  to a single nullable result the command keeps using. */
async function waitForApplyAndFetchTunnelToken(input: WaitInput): Promise<string | null> {
  const spin = p.spinner();
  spin.start('Waiting for terraform apply to finish (polling every 10s)…');

  const outcome = await waitForApply(
    {
      token: input.token,
      organization: input.organization,
      workspaceId: input.workspaceId,
      runId: input.runId,
      workspaceTags: ['opuspopuli', 'cloudflare'],
      outputName: 'tunnel_token',
    },
    undefined,
    {
      ...realWaitDeps,
      // Surface a transient network hiccup instead of silently re-polling, so
      // a slow wait doesn't look like a hang.
      onProgress: (phase) => {
        if (phase === 'retry') spin.message('Transient network error — retrying next poll…');
      },
    },
  );

  switch (outcome.kind) {
    case 'success':
      spin.stop(pc.green('✓ Tunnel token retrieved.'));
      return outcome.value;
    case 'output-missing':
      spin.stop(pc.red('✗ Apply succeeded but tunnel_token output is missing.'));
      return null;
    case 'no-run-started':
      spin.stop(pc.red('✗ No run started in the workspace yet.'));
      return null;
    case 'run-failed':
      spin.stop(pc.red(`✗ Run finished with status "${outcome.status}".`));
      return null;
    case 'timeout':
      spin.stop(pc.red('✗ Timed out after 10 minutes.'));
      return null;
  }
}
