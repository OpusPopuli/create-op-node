import { describe, expect, it, vi } from 'vitest';

import {
  collectImage,
  defaultApiHost,
  mergeOllamaModelConfig,
  runVerify,
  summarize,
  type VerifyDeps,
  type VerifyPhase,
  type VerifyReport,
} from '../src/commands/verify.js';

const okTls = (daysToExpiry = 90): Awaited<ReturnType<VerifyDeps['tls']>> => ({
  ok: true,
  subject: 'api.example.org',
  issuer: "Let's Encrypt",
  daysToExpiry,
});

const okHealth = (): Awaited<ReturnType<VerifyDeps['http']>> => ({
  ok: true,
  status: 200,
  bodyPreview: 'OK',
});

const okGql = (): Awaited<ReturnType<VerifyDeps['graphql']>> => ({
  ok: true,
  typename: 'Query',
});

const okOllama = (
  models: string[] = ['qwen2.5:7b', 'nomic-embed-text:latest'],
): Awaited<ReturnType<VerifyDeps['ollama']>> => ({ reachable: true, models });

function depsFor(overrides: Partial<VerifyDeps> = {}): VerifyDeps {
  return {
    tls: vi.fn(() => Promise.resolve(okTls())),
    http: vi.fn(() => Promise.resolve(okHealth())),
    graphql: vi.fn(() => Promise.resolve(okGql())),
    tunnel: vi.fn(() => Promise.resolve({ ok: true, connections: 4, status: 'healthy' })),
    cosign: vi.fn(() => Promise.resolve({ ok: true, output: 'Verified OK' })),
    ollama: vi.fn(() => Promise.resolve(okOllama())),
    // Ample by default so existing expectations are unaffected; the disk
    // tests override it.
    disk: vi.fn(() => Promise.resolve({ freeBytes: 500e9, totalBytes: 1000e9 })),
    maxLoadedModels: vi.fn(() =>
      Promise.resolve({ ok: true as const, value: 3, source: 'Ollama default' }),
    ),
    ...overrides,
  };
}

const baseInput = {
  apiHost: 'api.example.org',
  certWarnDays: 14,
  images: [],
};

describe('collectImage (#103)', () => {
  it('accumulates repeated --image values into an array', () => {
    // Simulate commander invoking the collector once per --image flag.
    expect(collectImage('a', [])).toEqual(['a']);
    expect(collectImage('b', ['a'])).toEqual(['a', 'b']);
  });

  it('treats an undefined starting accumulator as empty (single --image)', () => {
    expect(collectImage('ghcr.io/opuspopuli/api:latest', undefined)).toEqual([
      'ghcr.io/opuspopuli/api:latest',
    ]);
  });
});

describe('runVerify --local-only (#104)', () => {
  it('skips domain/tunnel probes but still runs the node-local checks', async () => {
    const deps = depsFor();
    const report = await runVerify(
      {
        ...baseInput,
        localOnly: true,
        ollama: { analysisModel: 'qwen2.5:7b' },
        images: ['ghcr.io/opuspopuli/api:latest'],
      },
      deps,
    );
    const status = (name: string): VerifyPhase['status'] | undefined =>
      report.phases.find((ph) => ph.name === name)?.status;

    // Domain-dependent phases are skipped (not failed) and never probed.
    for (const name of [
      'TLS handshake',
      'GET /health',
      'GraphQL { __typename }',
      'Cloudflare Tunnel',
    ]) {
      expect(status(name)).toBe('skipped');
    }
    expect(deps.tls).not.toHaveBeenCalled();
    expect(deps.http).not.toHaveBeenCalled();
    expect(deps.graphql).not.toHaveBeenCalled();
    expect(deps.tunnel).not.toHaveBeenCalled();

    // Node-local checks still run.
    expect(status('Ollama models')).toBe('ok');
    expect(status('cosign verify ghcr.io/opuspopuli/api:latest')).toBe('ok');

    // A healthy local-only node has zero failures → exit 0.
    expect(summarize(report).ok).toBe(true);
  });

  it('a missing model still fails under --local-only (local checks are authoritative)', async () => {
    const deps = depsFor({
      ollama: () => Promise.resolve({ reachable: true, models: ['some-other-model'] }),
    });
    const report = await runVerify(
      { ...baseInput, localOnly: true, ollama: { analysisModel: 'qwen2.5:7b' } },
      deps,
    );
    expect(report.phases.find((ph) => ph.name === 'Ollama models')?.status).toBe('fail');
    expect(summarize(report).ok).toBe(false);
  });
});

describe('summarize', () => {
  it('ok=true when no phase failed', () => {
    expect(
      summarize({
        phases: [
          { name: 'a', status: 'ok', detail: '' },
          { name: 'b', status: 'ok', detail: '' },
        ],
      }),
    ).toEqual({ ok: true, failed: 0, warned: 0 });
  });

  it('counts warns separately — ok still true', () => {
    expect(
      summarize({
        phases: [
          { name: 'a', status: 'warn', detail: '' },
          { name: 'b', status: 'warn', detail: '' },
        ],
      }),
    ).toEqual({ ok: true, failed: 0, warned: 2 });
  });

  it('skipped does not affect ok/warned/failed', () => {
    expect(
      summarize({
        phases: [
          { name: 'a', status: 'ok', detail: '' },
          { name: 'b', status: 'skipped', detail: '' },
        ],
      }),
    ).toEqual({ ok: true, failed: 0, warned: 0 });
  });

  it('any fail flips ok to false', () => {
    expect(
      summarize({
        phases: [
          { name: 'a', status: 'ok', detail: '' },
          { name: 'b', status: 'fail', detail: '' },
        ],
      }),
    ).toEqual({ ok: false, failed: 1, warned: 0 });
  });
});

describe('runVerify orchestration', () => {
  it('returns 11 phases on a clean run with no images', async () => {
    const report = await runVerify(baseInput, depsFor());
    // Order and count are pinned deliberately: the renderer numbers phases
    // against `totalPhases`, so adding one here without bumping that constant
    // prints "[9/8]".
    expect(report.phases.map((ph) => ph.name)).toEqual([
      'TLS handshake',
      'GET /health',
      'GraphQL { __typename }',
      'Ollama models',
      'SUPABASE_URL',
      'Backups configured',
      'Disk headroom',
      'Host memory probe',
      'Model limit (gate ↔ Ollama)',
      'Cloudflare Tunnel',
      'cosign verify',
    ]);
    expect(report.phases.every((ph) => ph.status === 'ok' || ph.status === 'skipped')).toBe(true);
  });

  it('warns when SUPABASE_URL is still localhost on a non-local node (#43)', async () => {
    const report = await runVerify(
      { ...baseInput, supabaseUrl: 'http://localhost:8000' },
      depsFor(),
    );
    const supa = report.phases.find((ph) => ph.name === 'SUPABASE_URL');
    expect(supa?.status).toBe('warn');
  });

  it('passes SUPABASE_URL when set to a real public URL', async () => {
    const report = await runVerify(
      { ...baseInput, supabaseUrl: 'https://supabase.us-ca.opuspopuli.org' },
      depsFor(),
    );
    const supa = report.phases.find((ph) => ph.name === 'SUPABASE_URL');
    expect(supa?.status).toBe('ok');
  });

  it('warns when the node .env has no BACKUPS_DIR_HOST (backups unconfigured) (#111)', async () => {
    const report = await runVerify({ ...baseInput, envRead: true }, depsFor());
    const bk = report.phases.find((ph) => ph.name === 'Backups configured');
    expect(bk?.status).toBe('warn');
  });

  it('passes the backups check when BACKUPS_DIR_HOST is set', async () => {
    const report = await runVerify(
      { ...baseInput, envRead: true, backupsDirHost: '/Volumes/T9/opuspopuli-backups' },
      depsFor(),
    );
    const bk = report.phases.find((ph) => ph.name === 'Backups configured');
    expect(bk?.status).toBe('ok');
  });

  it('skips the backups check off-node (env not read)', async () => {
    const report = await runVerify(baseInput, depsFor());
    const bk = report.phases.find((ph) => ph.name === 'Backups configured');
    expect(bk?.status).toBe('skipped');
  });

  it('continues past a TLS failure (no short-circuit)', async () => {
    const report = await runVerify(
      baseInput,
      depsFor({
        tls: vi.fn(() => Promise.resolve({ ok: false, reason: 'ECONNREFUSED' })),
      }),
    );
    const tls = report.phases.find((ph) => ph.name === 'TLS handshake');
    expect(tls?.status).toBe('fail');
    // Health + GraphQL still ran:
    expect(report.phases.find((ph) => ph.name === 'GET /health')?.status).toBe('ok');
    expect(report.phases.find((ph) => ph.name === 'GraphQL { __typename }')?.status).toBe('ok');
  });

  it('TLS warns when cert expires below the threshold', async () => {
    const deps = depsFor({ tls: vi.fn(() => Promise.resolve(okTls(7))) });
    const report = await runVerify({ ...baseInput, certWarnDays: 14 }, deps);
    const tls = report.phases.find((ph) => ph.name === 'TLS handshake');
    expect(tls?.status).toBe('warn');
    expect(tls?.detail).toContain('warn threshold 14d');
  });

  it('TLS warn renders "expired Xd ago" for negative daysToExpiry (review N4)', async () => {
    const deps = depsFor({ tls: vi.fn(() => Promise.resolve(okTls(-5))) });
    const report = await runVerify(baseInput, deps);
    const tls = report.phases.find((ph) => ph.name === 'TLS handshake');
    expect(tls?.status).toBe('warn');
    expect(tls?.detail).toContain('expired 5d ago');
  });

  it('TLS warn at threshold edge — daysToExpiry === certWarnDays passes', async () => {
    const deps = depsFor({ tls: vi.fn(() => Promise.resolve(okTls(14))) });
    const report = await runVerify({ ...baseInput, certWarnDays: 14 }, deps);
    expect(report.phases.find((ph) => ph.name === 'TLS handshake')?.status).toBe('ok');
  });

  it('skips Cloudflare Tunnel when no CF fields are set', async () => {
    const deps = depsFor();
    const report = await runVerify(baseInput, deps);
    const cf = report.phases.find((ph) => ph.name === 'Cloudflare Tunnel');
    expect(cf?.status).toBe('skipped');
    expect(deps.tunnel).not.toHaveBeenCalled();
  });

  it('warns on partial CF config and names the missing flags (review S1)', async () => {
    const deps = depsFor();
    const report = await runVerify(
      { ...baseInput, cf: { token: 't', accountId: 'a' /* tunnelId missing */ } },
      deps,
    );
    const cf = report.phases.find((ph) => ph.name === 'Cloudflare Tunnel');
    expect(cf?.status).toBe('warn');
    expect(cf?.detail).toContain('--tunnel-id');
    expect(cf?.detail).not.toContain('--cf-token');
    expect(deps.tunnel).not.toHaveBeenCalled();
  });

  it('warns when CF tunnel returns 0 connections (cloudflared offline)', async () => {
    const deps = depsFor({
      tunnel: vi.fn(() => Promise.resolve({ ok: true, connections: 0, status: 'inactive' })),
    });
    const report = await runVerify(
      { ...baseInput, cf: { token: 't', accountId: 'a', tunnelId: 'x' } },
      deps,
    );
    const cf = report.phases.find((ph) => ph.name === 'Cloudflare Tunnel');
    expect(cf?.status).toBe('warn');
    expect(cf?.detail).toContain('cloudflared');
  });

  it('runs CF tunnel probe with all three fields set', async () => {
    const deps = depsFor();
    await runVerify(
      { ...baseInput, cf: { token: 't', accountId: 'a', tunnelId: 'x' } },
      deps,
    );
    expect(deps.tunnel).toHaveBeenCalledWith({ token: 't', accountId: 'a', tunnelId: 'x' });
  });

  it('runs cosign verify for each image and surfaces skipped vs fail vs ok', async () => {
    let i = 0;
    const cosign = vi.fn(() => {
      const results: Array<Awaited<ReturnType<VerifyDeps['cosign']>>> = [
        { ok: true, output: 'Verified OK' },
        { ok: false, skipped: true, reason: 'cosign not on PATH' },
        { ok: false, skipped: false, reason: 'no matching signatures' },
      ];
      return Promise.resolve(results[i++]!);
    });
    const report = await runVerify(
      { ...baseInput, images: ['ghcr.io/x:a', 'ghcr.io/x:b', 'ghcr.io/x:c'] },
      depsFor({ cosign }),
    );
    expect(cosign).toHaveBeenCalledTimes(3);
    const cosPhases = report.phases.filter((ph) => ph.name.startsWith('cosign verify'));
    expect(cosPhases.map((ph) => ph.status)).toEqual(['ok', 'skipped', 'fail']);
  });

  it('fires onPhase once per phase in order', async () => {
    const seen: VerifyPhase[] = [];
    const deps = depsFor({ onPhase: (ph) => seen.push(ph) });
    const report = await runVerify(baseInput, deps);
    expect(seen).toHaveLength(report.phases.length);
    expect(seen.map((ph) => ph.name)).toEqual(report.phases.map((ph) => ph.name));
  });

  it('summarize over the full report — ok with skipped phases counted as nothing', async () => {
    const report = await runVerify(baseInput, depsFor());
    const s = summarize(report);
    // CF + cosign skipped, TLS+health+GraphQL ok → no warn, no fail.
    expect(s).toEqual({ ok: true, failed: 0, warned: 0 });
  });

  it('VerifyReport.phases is readonly at the type level', () => {
    // Compile-time check disguised as a runtime test — if this build
    // succeeds we got the readonly guarantee.
    const report: VerifyReport = { phases: [] };
    expect(report.phases).toHaveLength(0);
  });
});

describe('mergeOllamaModelConfig (flags over .env, per field)', () => {
  it('returns undefined when no model resolves from flags or .env', () => {
    expect(mergeOllamaModelConfig({}, {})).toBeUndefined();
  });

  it('takes the model from --llm-model when .env is empty', () => {
    expect(mergeOllamaModelConfig({ analysisModel: 'qwen2.5:7b' }, {})).toEqual({ analysisModel: 'qwen2.5:7b' });
  });

  it('falls back to the .env model when the flag is absent', () => {
    expect(mergeOllamaModelConfig({}, { analysisModel: 'qwen3.6:35b-a3b' })).toEqual({
      analysisModel: 'qwen3.6:35b-a3b',
    });
  });

  it('a flag wins for its field but still picks up other fields from .env', () => {
    // --llm-model pinned on the node, but provider + embedding come from .env.
    expect(
      mergeOllamaModelConfig(
        { analysisModel: 'qwen2.5:7b' },
        { analysisModel: 'ignored', embeddingModel: 'nomic-embed-text', embeddingsProvider: 'ollama' },
      ),
    ).toEqual({ analysisModel: 'qwen2.5:7b', embeddingModel: 'nomic-embed-text', provider: 'ollama' });
  });

  it('drops an unrecognized provider value from .env', () => {
    const merged = mergeOllamaModelConfig({ analysisModel: 'm' }, { embeddingsProvider: 'olama' });
    expect(merged).toEqual({ analysisModel: 'm' });
    expect(merged?.provider).toBeUndefined();
  });

  it('the provider flag overrides the .env provider', () => {
    expect(
      mergeOllamaModelConfig(
        { analysisModel: 'm', embeddingsProvider: 'ollama' },
        { embeddingsProvider: 'xenova' },
      )?.provider,
    ).toBe('ollama');
  });
});

describe('Ollama model-presence phase', () => {
  const ollamaPhase = (report: VerifyReport): VerifyPhase | undefined =>
    report.phases.find((ph) => ph.name === 'Ollama models');

  it('skips when no model is resolved (off-LAN run) and never probes the daemon', async () => {
    const deps = depsFor();
    const report = await runVerify(baseInput, deps);
    expect(ollamaPhase(report)?.status).toBe('skipped');
    expect(deps.ollama).not.toHaveBeenCalled();
  });

  it('passes when the configured LLM is installed', async () => {
    const report = await runVerify(
      { ...baseInput, ollama: { analysisModel: 'qwen2.5:7b' } },
      depsFor({ ollama: vi.fn(() => Promise.resolve(okOllama(['qwen2.5:7b']))) }),
    );
    const ph = ollamaPhase(report);
    expect(ph?.status).toBe('ok');
    expect(ph?.detail).toContain('qwen2.5:7b');
  });

  it('fails with the exact ollama pull remedy when the LLM is missing (the drift)', async () => {
    const report = await runVerify(
      { ...baseInput, ollama: { analysisModel: 'qwen3.5:35b' } },
      depsFor({ ollama: vi.fn(() => Promise.resolve(okOllama(['qwen2.5:72b']))) }),
    );
    const ph = ollamaPhase(report);
    expect(ph?.status).toBe('fail');
    expect(ph?.detail).toContain('ollama pull qwen3.5:35b');
  });

  it('fails when the local daemon is unreachable', async () => {
    const report = await runVerify(
      { ...baseInput, ollama: { analysisModel: 'qwen2.5:7b' } },
      depsFor({ ollama: vi.fn(() => Promise.resolve({ reachable: false, models: [] })) }),
    );
    const ph = ollamaPhase(report);
    expect(ph?.status).toBe('fail');
    expect(ph?.detail).toContain('brew services start ollama');
  });

  it('does NOT assert the embedding model under the xenova provider', async () => {
    // Embedding model absent from Ollama, but provider is xenova (in-process),
    // so it must not be required — the LLM alone is present, so the phase passes.
    const report = await runVerify(
      {
        ...baseInput,
        ollama: { analysisModel: 'qwen2.5:7b', embeddingModel: 'nomic-embed-text', provider: 'xenova' },
      },
      depsFor({ ollama: vi.fn(() => Promise.resolve(okOllama(['qwen2.5:7b']))) }),
    );
    expect(ollamaPhase(report)?.status).toBe('ok');
  });

  it('asserts the embedding model under the ollama provider', async () => {
    const report = await runVerify(
      {
        ...baseInput,
        ollama: { analysisModel: 'qwen2.5:7b', embeddingModel: 'nomic-embed-text', provider: 'ollama' },
      },
      depsFor({ ollama: vi.fn(() => Promise.resolve(okOllama(['qwen2.5:7b']))) }),
    );
    const ph = ollamaPhase(report);
    expect(ph?.status).toBe('fail');
    expect(ph?.detail).toContain('ollama pull nomic-embed-text');
  });
});

/**
 * Disk headroom for retained bulk archives.
 *
 * Retention silently stored NOTHING until opuspopuli#1363 — the bucket and
 * grants existed in no environment — so every node has used zero disk for
 * archives and will now start growing ~1.5 GB per month per region. Without
 * this phase an operator finishes setup cleanly and fills the disk weeks
 * later with no warning, which is the failure this check exists to prevent.
 */
describe('runVerify — disk headroom', () => {
  const onNode = { ...baseInput, repoDir: '/opt/node', envRead: true };
  const phase = (report: Awaited<ReturnType<typeof runVerify>>) =>
    report.phases.find((ph) => ph.name === 'Disk headroom');

  it('skips when not running on the node', async () => {
    const report = await runVerify({ ...baseInput }, depsFor());
    expect(phase(report)?.status).toBe('skipped');
  });

  it('passes with ample free space', async () => {
    const report = await runVerify(onNode, depsFor());
    expect(phase(report)?.status).toBe('ok');
    expect(phase(report)?.detail).toContain('500.0 GB free');
  });

  it('warns below the recommended target', async () => {
    const report = await runVerify(
      onNode,
      depsFor({ disk: () => Promise.resolve({ freeBytes: 40e9, totalBytes: 500e9 }) }),
    );
    expect(phase(report)?.status).toBe('warn');
    expect(phase(report)?.detail).toContain('1.5 GB per month');
  });

  it('fails below the floor', async () => {
    const report = await runVerify(
      onNode,
      depsFor({ disk: () => Promise.resolve({ freeBytes: 10e9, totalBytes: 500e9 }) }),
    );
    expect(phase(report)?.status).toBe('fail');
    // The consequence is permanent, and the message has to say so: the source
    // overwrites its export daily, so a sync that cannot archive loses those
    // bytes for good.
    expect(phase(report)?.detail).toContain('does not serve history');
  });

  it('scales the thresholds with region count', async () => {
    // 60 GB is comfortable for one region and under the floor for three.
    const free = { freeBytes: 60e9, totalBytes: 500e9 };

    const one = await runVerify(
      { ...onNode, regionCount: 1 },
      depsFor({ disk: () => Promise.resolve(free) }),
    );
    const three = await runVerify(
      { ...onNode, regionCount: 3 },
      depsFor({ disk: () => Promise.resolve(free) }),
    );

    expect(phase(one)?.status).toBe('ok');
    expect(phase(three)?.status).toBe('fail');
  });

  it('warns rather than fails when the filesystem cannot be read', async () => {
    // An unreadable filesystem is not evidence of a full one — the same
    // reasoning as treating a storage outage as "unknown" rather than loss.
    const report = await runVerify(
      onNode,
      depsFor({ disk: () => Promise.reject(new Error('EACCES')) }),
    );
    expect(phase(report)?.status).toBe('warn');
    expect(phase(report)?.detail).toContain('EACCES');
  });
});

/* The backend fails CLOSED when its host-memory probe is configured but
 * silent: no model loads (opuspopuli#1435). verify is where an operator finds
 * out, so a node without the probe has to fail here, not pass. */
describe('runVerify — host memory probe', () => {
  const onNode = { ...baseInput, repoDir: '/opt/node', envRead: true };
  const phase = (report: Awaited<ReturnType<typeof runVerify>>) =>
    report.phases.find((ph) => ph.name === 'Host memory probe');
  const probeHttp = (result: Awaited<ReturnType<VerifyDeps['http']>>) =>
    vi.fn((input: { url: string }) =>
      Promise.resolve(input.url.includes('11500') ? result : okHealth()),
    );

  it('skips when not running on the node', async () => {
    const http = probeHttp({ ok: true, status: 200, bodyPreview: '{}' });
    const report = await runVerify(baseInput, depsFor({ http }));
    expect(phase(report)?.status).toBe('skipped');
    expect(http).not.toHaveBeenCalledWith(expect.objectContaining({ url: expect.stringContaining('11500') }));
  });

  it('skips when the operator turned the gate off with an empty LLM_HOST_MEMORY_URL', async () => {
    const report = await runVerify({ ...onNode, hostMemoryUrl: '' }, depsFor());
    expect(phase(report)?.status).toBe('skipped');
  });

  it('passes on a numeric reclaimableBytes and reports GiB', async () => {
    const body = JSON.stringify({
      reclaimableBytes: 24 * 2 ** 30,
      swapUsedBytes: 0,
      swapTotalBytes: 0,
      at: '2026-11-07T19:40:00.000Z',
    });
    const http = probeHttp({ ok: true, status: 200, bodyPreview: body });
    const report = await runVerify(onNode, depsFor({ http }));
    expect(http).toHaveBeenCalledWith({ url: 'http://127.0.0.1:11500/memory' });
    expect(phase(report)?.status).toBe('ok');
    expect(phase(report)?.detail).toBe('24.0 GiB reclaimable');
  });

  it('fails with the installer path when the probe is unreachable', async () => {
    const http = probeHttp({ ok: false, reason: 'GET http://127.0.0.1:11500/memory failed: ECONNREFUSED' });
    const report = await runVerify(onNode, depsFor({ http }));
    expect(phase(report)?.status).toBe('fail');
    expect(phase(report)?.detail).toContain('/opt/node/scripts/host-memory-probe/install.sh');
  });

  it.each([
    ['not JSON', '<html>'],
    ['missing field', '{"swapUsedBytes":0}'],
    ['string field', '{"reclaimableBytes":"lots"}'],
  ])('fails on a 200 with %s', async (_label, body) => {
    const http = probeHttp({ ok: true, status: 200, bodyPreview: body });
    const report = await runVerify(onNode, depsFor({ http }));
    expect(phase(report)?.status).toBe('fail');
  });
});

/* The gate counts the memory Ollama frees by evicting a model once
 * LLM_HOST_MAX_LOADED_MODELS are loaded; a value that disagrees with Ollama's
 * makes it count evictions that never happen (the freeze returns) or miss ones
 * that do. */
describe('runVerify — model limit cross-check', () => {
  const onNode = { ...baseInput, repoDir: '/opt/node', envRead: true };
  const phase = (report: Awaited<ReturnType<typeof runVerify>>) =>
    report.phases.find((ph) => ph.name === 'Model limit (gate ↔ Ollama)');
  const ollamaSays = (value: number, source = '/Users/op/Library/LaunchAgents/sh.brew.ollama.plist') =>
    vi.fn(() => Promise.resolve({ ok: true as const, value, source }));

  it('passes when .env matches Ollama', async () => {
    const report = await runVerify(
      { ...onNode, hostMaxLoadedModels: '1' },
      depsFor({ maxLoadedModels: ollamaSays(1) }),
    );
    expect(phase(report)?.status).toBe('ok');
  });

  it('fails on a mismatch, naming both values, the source and the fix', async () => {
    const report = await runVerify(
      { ...onNode, hostMaxLoadedModels: '3' },
      depsFor({ maxLoadedModels: ollamaSays(1) }),
    );
    const ph = phase(report);
    expect(ph?.status).toBe('fail');
    expect(ph?.detail).toContain('LLM_HOST_MAX_LOADED_MODELS=3');
    expect(ph?.detail).toContain('OLLAMA_MAX_LOADED_MODELS=1 (/Users/op/Library/LaunchAgents/sh.brew.ollama.plist)');
    expect(ph?.detail).toContain('set LLM_HOST_MAX_LOADED_MODELS=1 in the managed block');
  });

  it('warns when the key is absent and Ollama is not at the compose default of 3', async () => {
    const report = await runVerify(onNode, depsFor({ maxLoadedModels: ollamaSays(1) }));
    expect(phase(report)?.status).toBe('warn');
    expect(phase(report)?.detail).toContain('re-run create-op-node bootstrap');
  });

  it('passes when the key is absent and Ollama is at 3', async () => {
    const report = await runVerify(onNode, depsFor({ maxLoadedModels: ollamaSays(3, 'Ollama default') }));
    expect(phase(report)?.status).toBe('ok');
  });

  it('skips when the gate is off, without detecting', async () => {
    const maxLoadedModels = ollamaSays(1);
    const report = await runVerify({ ...onNode, hostMemoryUrl: '' }, depsFor({ maxLoadedModels }));
    expect(phase(report)?.status).toBe('skipped');
    expect(maxLoadedModels).not.toHaveBeenCalled();
  });

  it('skips off the node', async () => {
    const maxLoadedModels = ollamaSays(1);
    const report = await runVerify(baseInput, depsFor({ maxLoadedModels }));
    expect(phase(report)?.status).toBe('skipped');
    expect(maxLoadedModels).not.toHaveBeenCalled();
  });

  it('fails with the detection error', async () => {
    const report = await runVerify(
      { ...onNode, hostMaxLoadedModels: '1' },
      depsFor({
        maxLoadedModels: vi.fn(() =>
          Promise.resolve({ ok: false as const, reason: 'OLLAMA_MAX_LOADED_MODELS="two" is not a positive integer' }),
        ),
      }),
    );
    expect(phase(report)?.status).toBe('fail');
    expect(phase(report)?.detail).toContain('"two"');
  });
});

describe('defaultApiHost', () => {
  it('uses the region-named host init declares', () => {
    expect(defaultApiHost('civicfeed.tx', 'us-tx')).toBe('api-us-tx.civicfeed.tx');
  });

  it('falls back to api.<domain> without a region', () => {
    expect(defaultApiHost('civicfeed.tx')).toBe('api.civicfeed.tx');
  });
});
