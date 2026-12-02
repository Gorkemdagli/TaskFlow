import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { verifyClientRelease } from './verify-client-release.mjs';
import * as release from './verify-client-release.mjs';

const origin = 'https://example.test';
const expectedCsp = "default-src 'self'; object-src 'none'";
const files = new Map([
  ['/', Buffer.from('<!doctype html><script src="/assets/app%20bundle.js"></script>')],
  ['/assets/app%20bundle.js', Buffer.from('console.log("hello");')],
  ['/assets/crypto.wasm', Buffer.from([0, 97, 115, 109, 0, 255, 128])],
]);

async function fixture(t) {
  const distDir = await mkdtemp(join(tmpdir(), 'client-release-test-'));
  t.after(() => rm(distDir, { recursive: true, force: true }));
  await mkdir(join(distDir, 'assets'));
  await writeFile(join(distDir, 'index.html'), files.get('/'));
  await writeFile(join(distDir, 'assets', 'app bundle.js'), files.get('/assets/app%20bundle.js'));
  await writeFile(join(distDir, 'assets', 'crypto.wasm'), files.get('/assets/crypto.wasm'));
  return distDir;
}

function matchingFetch(calls, overrides = {}) {
  return async (input, init) => {
    const url = new URL(input);
    calls.push({ url, init });
    const bytes = files.get(url.pathname);
    assert.ok(bytes, `unexpected request ${url.pathname}`);
    const response = overrides[url.pathname] ?? {};
    return new Response(response.body ?? bytes, {
      status: response.status ?? 200,
      headers: response.headers ?? (url.pathname === '/' ? { 'content-security-policy': expectedCsp } : {}),
    });
  };
}

test('checks HTML, nested encoded paths and binary assets with strict GET requests', async (t) => {
  const distDir = await fixture(t);
  const calls = [];
  await verifyClientRelease({ origin, distDir, expectedCsp, fetchImpl: matchingFetch(calls) });
  assert.deepEqual(calls.map(({ url }) => url.pathname).sort(), [...files.keys()].sort());
  for (const { url, init } of calls) {
    assert.equal(url.origin, origin);
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    assert.equal(new Headers(init.headers).get('accept-encoding'), 'identity');
  }
});

test('rejects byte differences and non-200 or redirected responses', async (t) => {
  const distDir = await fixture(t);
  const cases = [
    { '/': { body: Buffer.from('different HTML') } },
    { '/assets/crypto.wasm': { body: Buffer.from([0, 97, 115, 109, 0, 255, 129]) } },
    { '/assets/app%20bundle.js': { status: 404 } },
    { '/assets/app%20bundle.js': { status: 302, headers: { location: '/other' } } },
  ];
  for (const overrides of cases) {
    await assert.rejects(verifyClientRelease({ origin, distDir, expectedCsp, fetchImpl: matchingFetch([], overrides) }));
  }
});

test('rejects absent or different HTML CSP', async (t) => {
  const distDir = await fixture(t);
  for (const headers of [{}, { 'content-security-policy': "default-src 'unsafe-inline'" }]) {
    await assert.rejects(verifyClientRelease({
      origin, distDir, expectedCsp, fetchImpl: matchingFetch([], { '/': { headers } }),
    }));
  }
});

test('rejects origins that are not a bare HTTPS origin', async (t) => {
  const distDir = await fixture(t);
  for (const invalidOrigin of [
    'http://example.test', 'https://example.test/path', 'https://example.test/?x=1',
    'https://example.test/#fragment', 'https://user:password@example.test',
    'https://@example.test', 'https://:@example.test',
  ]) {
    let fetched = false;
    await assert.rejects(verifyClientRelease({
      origin: invalidOrigin, distDir, expectedCsp, fetchImpl: async () => { fetched = true; },
    }));
    assert.equal(fetched, false, `invalid origin ${invalidOrigin} must not be fetched`);
  }
});

test('rejects missing build or index and empty expected CSP', async (t) => {
  const distDir = await fixture(t);
  const fetchImpl = matchingFetch([]);
  await assert.rejects(verifyClientRelease({ origin, distDir: join(distDir, 'missing'), expectedCsp, fetchImpl }));
  await rm(join(distDir, 'index.html'));
  await assert.rejects(verifyClientRelease({ origin, distDir, expectedCsp, fetchImpl }));
  await writeFile(join(distDir, 'index.html'), files.get('/'));
  for (const invalidCsp of ['', '   ']) {
    await assert.rejects(verifyClientRelease({ origin, distDir, expectedCsp: invalidCsp, fetchImpl }));
  }
});

test('rejects symlinks that escape the trusted build directory', async (t) => {
  const distDir = await fixture(t);
  const outsideDir = await mkdtemp(join(tmpdir(), 'client-release-outside-'));
  t.after(() => rm(outsideDir, { recursive: true, force: true }));
  const outsideFile = join(outsideDir, 'secret.txt');
  await writeFile(outsideFile, 'outside');
  try {
    await symlink(outsideDir, join(distDir, 'assets', 'external'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'ENOTSUP') {
      t.skip(`symlinks unavailable: ${error.code}`);
      return;
    }
    throw error;
  }
  const fetchKnownFiles = matchingFetch([]);
  const fetchImpl = async (input, init) => {
    if (new URL(input).pathname === '/assets/external/secret.txt') return new Response('outside');
    return fetchKnownFiles(input, init);
  };
  await assert.rejects(verifyClientRelease({ origin, distDir, expectedCsp, fetchImpl }), /symbolic links/i);
});

const policy = {
  repo: 'example/taskflow',
  signerWorkflow: 'example/taskflow/.github/workflows/release.yml',
  sourceDigest: 'a'.repeat(40),
};

async function signedFixture(t) {
  const distDir = await fixture(t);
  const trustDir = await mkdtemp(join(tmpdir(), 'client-release-trust-'));
  t.after(() => rm(trustDir, { recursive: true, force: true }));
  const bundle = join(trustDir, 'bundle.jsonl');
  const trustedRoot = join(trustDir, 'trusted-root.jsonl');
  await writeFile(bundle, 'bundle');
  await writeFile(trustedRoot, 'root');
  return { distDir, origin, expectedCsp, ...policy, bundle, trustedRoot };
}

test('creates a deterministic manifest binding the origin, CSP and every asset digest', async (t) => {
  const distDir = await fixture(t);
  const options = { distDir, origin: 'https://EXAMPLE.test:443/', expectedCsp: ` ${expectedCsp} ` };
  const first = await release.createClientReleaseManifest(options);
  assert.ok(Buffer.isBuffer(first));
  assert.equal(first.at(-1), 10);
  assert.deepEqual(first, await release.createClientReleaseManifest(options));
  const manifest = JSON.parse(first.toString('utf8'));
  assert.deepEqual(manifest, {
    version: 1,
    origin,
    csp: expectedCsp,
    files: [...files].map(([path, bytes]) => ({
      path,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    })),
  });
  assert.notDeepEqual(first, await release.createClientReleaseManifest({ ...options, origin: 'https://other.test' }));
  assert.notDeepEqual(first, await release.createClientReleaseManifest({ ...options, expectedCsp: "default-src 'none'" }));
  await writeFile(join(distDir, 'assets', 'crypto.wasm'), 'changed');
  assert.notDeepEqual(first, await release.createClientReleaseManifest(options));
});

test('rejects incomplete attestation policy before contacting the site', async (t) => {
  const options = await signedFixture(t);
  for (const [key, value] of [
    ['repo', ''], ['signerWorkflow', ''], ['sourceDigest', 'abc'], ['bundle', ''], ['trustedRoot', ''],
  ]) {
    const calls = [];
    let verified = false;
    await assert.rejects(release.verifySignedClientRelease({
      ...options, [key]: value, request: matchingFetch(calls),
      runAttestation: async () => { verified = true; },
    }));
    assert.equal(calls.length, 0, key);
    assert.equal(verified, false, key);
  }
});

test('rejects failed attestation before contacting the site and removes its temporary manifest', async (t) => {
  const options = await signedFixture(t);
  for (const failure of [new Error('attestation rejected'), Object.assign(new Error('gh missing'), { code: 'ENOENT' })]) {
    const calls = [];
    let subject;
    await assert.rejects(release.verifySignedClientRelease({
      ...options,
      request: matchingFetch(calls),
      runAttestation: async (args) => {
        [subject] = args;
        assert.ok((await stat(subject)).isFile());
        throw failure;
      },
    }));
    assert.equal(calls.length, 0);
    await assert.rejects(stat(subject), { code: 'ENOENT' });
  }
});

test('verifies the signed manifest before fetching and uses its original asset digests', async (t) => {
  const options = await signedFixture(t);
  const calls = [];
  let subject;
  const expectedManifest = await release.createClientReleaseManifest(options);
  await release.verifySignedClientRelease({
    ...options,
    request: matchingFetch(calls),
    runAttestation: async (args) => {
      assert.equal(calls.length, 0);
      [subject] = args;
      assert.deepEqual(await readFile(subject), expectedManifest);
      assert.deepEqual(args.slice(1), [
        '--repo', options.repo,
        '--signer-workflow', options.signerWorkflow,
        '--source-digest', options.sourceDigest,
        '--predicate-type', 'https://slsa.dev/provenance/v1',
        '--bundle', options.bundle,
        '--custom-trusted-root', options.trustedRoot,
      ]);
      await writeFile(join(options.distDir, 'assets', 'crypto.wasm'), 'changed after attestation');
    },
  });
  assert.deepEqual(calls.map(({ url }) => url.pathname).sort(), [...files.keys()].sort());
  await assert.rejects(stat(subject), { code: 'ENOENT' });
});

test('rejects HTTPS content or CSP that differs from an attested manifest', async (t) => {
  const options = await signedFixture(t);
  for (const overrides of [
    { '/assets/crypto.wasm': { body: 'tampered' } },
    { '/': { headers: { 'content-security-policy': "default-src 'none'" } } },
  ]) {
    let subject;
    await assert.rejects(release.verifySignedClientRelease({
      ...options,
      request: matchingFetch([], overrides),
      runAttestation: async (args) => { [subject] = args; },
    }));
    await assert.rejects(stat(subject), { code: 'ENOENT' });
  }
});
