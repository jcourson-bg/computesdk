/**
 * Cloudflare sandbox benchmarks:
 * - TTI: time from sandbox.create() until first runCode completes (cold gateway + sandbox)
 * - R2: time mountBucket + time to cat a file on the mounted path (optional)
 *
 * Prerequisites:
 * - CLOUDFLARE_SANDBOX_URL + CLOUDFLARE_SANDBOX_SECRET
 * - Gateway Worker secrets: R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY (or AWS_*)
 * - R2_ACCOUNT_ID for endpoint https://ACCOUNT.r2.cloudflarestorage.com
 */

import { Bench } from 'tinybench';
import { createCompute } from '@computesdk/provider';
import { cloudflare } from '@computesdk/cloudflare';
import { r2 } from '@computesdk/r2';

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return NaN;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function statsMs(samples: number[]): { min: number; max: number; mean: number; p50: number; p95: number } {
  if (samples.length === 0) {
    return { min: NaN, max: NaN, mean: NaN, p50: NaN, p95: NaN };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = samples.reduce((a, b) => a + b, 0);
  return {
    min: sorted[0]!,
    max: sorted[sorted.length - 1]!,
    mean: sum / samples.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
  };
}

async function main() {
  const sandboxUrl = process.env.CLOUDFLARE_SANDBOX_URL;
  const sandboxSecret = process.env.CLOUDFLARE_SANDBOX_SECRET;

  if (!sandboxUrl || !sandboxSecret) {
    console.error(
      'Set CLOUDFLARE_SANDBOX_URL and CLOUDFLARE_SANDBOX_SECRET (from npx @computesdk/cloudflare setup).'
    );
    process.exit(1);
  }

  const accountId = process.env.R2_ACCOUNT_ID;
  const r2Bucket = process.env.R2_BENCHMARK_BUCKET;
  const mountPath = process.env.R2_MOUNT_PATH || '/mnt/r2bench';
  const iterations = Math.max(1, parseInt(process.env.BENCHMARK_ITERATIONS || '3', 10) || 3);

  const endpoint =
    accountId ? `https://${accountId}.r2.cloudflarestorage.com` : undefined;

  const mountOpts: {
    endpoint?: string;
    prefix?: string;
    readOnly?: boolean;
    localBucket?: boolean;
  } = {};
  if (endpoint) mountOpts.endpoint = endpoint;
  if (process.env.R2_MOUNT_PREFIX) mountOpts.prefix = process.env.R2_MOUNT_PREFIX;

  const compute = createCompute({
    defaultProvider: cloudflare({
      sandboxUrl,
      sandboxSecret,
      timeout: 600_000,
    }),
  });

  const objectKey = process.env.R2_BENCHMARK_KEY || 'benchmark/hello.txt';
  const inSandboxFile = `${mountPath.replace(/\/$/, '')}/${objectKey.replace(/^\//, '')}`;

  if (
    r2Bucket &&
    process.env.R2_ACCESS_KEY_ID &&
    process.env.R2_SECRET_ACCESS_KEY &&
    accountId
  ) {
    const storage = r2({
      accessKeyId: process.env.R2_ACCESS_KEY_ID,
      secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
      accountId,
    });
    await storage.upload(r2Bucket, objectKey, `benchmark-${Date.now()}\n`, {
      contentType: 'text/plain',
    });
    console.log(`Seeded R2 object (for cat test): ${r2Bucket} / ${objectKey}\n`);
  }

  const ttiSamples: number[] = [];
  const mountMsSamples: number[] = [];
  const readMsSamples: number[] = [];

  const bench = new Bench({ time: 0, iterations });

  bench.add('tti_create_first_runCode', async () => {
    const t0 = performance.now();
    const sandbox = await compute.sandbox.create();
    try {
      await sandbox.runCode('print("tti")', 'python');
      ttiSamples.push(performance.now() - t0);
    } finally {
      await sandbox.destroy();
    }
  });

  if (r2Bucket) {
    if (!endpoint) {
      console.error('R2_BENCHMARK_BUCKET set but R2_ACCOUNT_ID missing (needed for mount endpoint).');
      process.exit(1);
    }

    bench.add('r2_mount_and_cat', async () => {
      const sandbox = await compute.sandbox.create();
      try {
        if (typeof sandbox.mountBucket !== 'function') {
          throw new Error('sandbox.mountBucket is not available on this provider.');
        }
        const tMount0 = performance.now();
        await sandbox.mountBucket(r2Bucket, mountPath, mountOpts);
        mountMsSamples.push(performance.now() - tMount0);

        const tRead0 = performance.now();
        const quoted = inSandboxFile.replace(/'/g, `'\\''`);
        const res = await sandbox.runCommand(`cat '${quoted}'`);
        if (res.exitCode !== 0) {
          throw new Error(`cat failed (${res.exitCode}): ${res.stderr}`);
        }
        readMsSamples.push(performance.now() - tRead0);
      } finally {
        await sandbox.destroy();
      }
    });
  }

  await bench.run();

  console.log('\n--- tinybench ---');
  console.table(bench.table());

  console.log('\n--- TTI: create → first runCode (ms) ---');
  console.table(statsMs(ttiSamples));

  if (r2Bucket) {
    console.log('\n--- R2 mountBucket (ms) ---');
    console.table(statsMs(mountMsSamples));
    console.log('--- cat mounted file (ms) ---');
    console.table(statsMs(readMsSamples));
  }

  console.log('\nNotes:');
  console.log('- Each iteration uses a new sandbox (cold path).');
  console.log('- Set R2_* vars to run the mount+cat task and optionally seed an object.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
