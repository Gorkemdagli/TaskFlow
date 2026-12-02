import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { execFile as execFileCallback } from 'node:child_process';
import { lstat, mkdtemp, open, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const REQUEST_TIMEOUT_MS = 15_000;
const execFile = promisify(execFileCallback);
const PROVENANCE_V1 = 'https://slsa.dev/provenance/v1';

function normalizeOrigin(value) {
  if (typeof value !== 'string' || !/^https:\/\/[^/?#\\@\x00-\x20\x7f]+\/?$/i.test(value)) {
    throw new Error('origin must be a bare HTTPS origin');
  }

  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('origin must be a bare HTTPS origin');
  }

  if (
    url.protocol !== 'https:' ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    url.username ||
    url.password ||
    url.origin === 'null'
  ) {
    throw new Error('origin must be a bare HTTPS origin');
  }

  return url.origin;
}

async function listBuildFiles(distDir) {
  const root = resolve(distDir);
  const rootStat = await lstat(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`${root}: build path must be a real directory`);
  }

  const files = [];

  async function visit(directory, segments) {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));

    for (const entry of entries) {
      const filePath = join(directory, entry.name);
      const stats = await lstat(filePath);
      if (stats.isSymbolicLink()) {
        throw new Error(`${filePath}: symbolic links are not allowed in the build`);
      }

      const fileSegments = [...segments, entry.name];
      if (stats.isDirectory()) {
        await visit(filePath, fileSegments);
      } else if (stats.isFile()) {
        files.push({ filePath, segments: fileSegments });
      } else {
        throw new Error(`${filePath}: only regular files and directories are allowed in the build`);
      }
    }
  }

  await visit(root, []);
  if (!files.some(({ segments }) => segments.length === 1 && segments[0] === 'index.html')) {
    throw new Error(`${join(root, 'index.html')}: build must contain a regular index.html`);
  }

  return files;
}

async function readBuildFile(filePath) {
  let handle;
  try {
    const noFollow = fsConstants.O_NOFOLLOW ?? 0;
    handle = await open(filePath, fsConstants.O_RDONLY | noFollow);
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new Error(`${filePath}: only regular files are allowed in the build`);
    }
    return await handle.readFile();
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(`${filePath}:`)) throw error;
    throw new Error(`${filePath}: could not read trusted build file`, { cause: error });
  } finally {
    await handle?.close();
  }
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function assetPath(segments) {
  if (segments.length === 1 && segments[0] === 'index.html') return '/';
  return `/${segments.map((segment) => encodeURIComponent(segment)).join('/')}`;
}

function comparePaths(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

async function collectClientRelease({ origin, distDir, expectedCsp }) {
  const normalizedOrigin = normalizeOrigin(origin);
  const csp = typeof expectedCsp === 'string' ? expectedCsp.trim() : '';
  if (!csp) throw new Error('expectedCsp must not be empty');

  const files = await listBuildFiles(distDir);
  const entries = [];
  for (const { filePath, segments } of files) {
    const pathname = assetPath(segments);
    const bytes = await readBuildFile(filePath);
    entries.push({ filePath, pathname, sha256: digest(bytes) });
  }
  entries.sort((left, right) => comparePaths(left.pathname, right.pathname));
  return { origin: normalizedOrigin, csp, entries };
}

function manifestBytes({ origin, csp, entries }) {
  return Buffer.from(`${JSON.stringify({
    version: 1,
    origin,
    csp,
    files: entries.map(({ pathname, sha256 }) => ({ path: pathname, sha256 })),
  })}\n`);
}

async function verifyReleaseEntries({ origin, csp, entries, request }) {
  if (typeof request !== 'function') throw new Error('request must be a function');

  for (const { filePath, pathname, sha256 } of entries) {
    const { response, bytes } = await fetchAsset(request, origin, pathname, filePath);
    if (sha256 !== digest(bytes)) {
      throw new Error(`${filePath}: HTTPS response bytes do not match the build`);
    }

    if (pathname === '/' && response.headers.get('content-security-policy') !== csp) {
      throw new Error(`${filePath}: Content-Security-Policy does not match the expected value`);
    }
  }
}

async function fetchAsset(fetchImpl, origin, pathname, localPath) {
  let response;
  try {
    response = await fetchImpl(new URL(pathname, `${origin}/`), {
      method: 'GET',
      headers: { 'accept-encoding': 'identity' },
      redirect: 'error',
      credentials: 'omit',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(`${localPath}: HTTPS request failed`, { cause: error });
  }

  if (response.status !== 200) {
    throw new Error(`${localPath}: expected HTTP 200, received ${response.status}`);
  }

  try {
    return { response, bytes: Buffer.from(await response.arrayBuffer()) };
  } catch (error) {
    throw new Error(`${localPath}: could not read HTTPS response body`, { cause: error });
  }
}

export async function verifyClientRelease({ origin, distDir, expectedCsp, fetchImpl = globalThis.fetch }) {
  if (typeof fetchImpl !== 'function') throw new Error('fetchImpl must be a function');
  const release = await collectClientRelease({ origin, distDir, expectedCsp });
  await verifyReleaseEntries({ ...release, request: fetchImpl });
  return { checked: release.entries.length };
}

export async function createClientReleaseManifest({ distDir, origin, expectedCsp }) {
  const release = await collectClientRelease({ origin, distDir, expectedCsp });
  return manifestBytes(release);
}

function validateAttestationPolicy({ repo, signerWorkflow, sourceDigest, bundle, trustedRoot }) {
  if (typeof repo !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error('repo must be an explicit owner/repository');
  }
  if (typeof signerWorkflow !== 'string' || !signerWorkflow.trim() || /[\x00-\x1f\x7f]/.test(signerWorkflow)) {
    throw new Error('signerWorkflow must be explicit');
  }
  if (typeof sourceDigest !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sourceDigest)) {
    throw new Error('sourceDigest must be a full Git commit SHA');
  }
  for (const [name, value] of [['bundle', bundle], ['trustedRoot', trustedRoot]]) {
    if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} must be an explicit local path`);
  }
}

async function runGhAttestation(args) {
  await execFile('gh', ['attestation', 'verify', ...args], { windowsHide: true });
}

export async function verifySignedClientRelease({
  distDir,
  origin,
  expectedCsp,
  repo,
  signerWorkflow,
  sourceDigest,
  bundle,
  trustedRoot,
  request = globalThis.fetch,
  runAttestation = runGhAttestation,
}) {
  validateAttestationPolicy({ repo, signerWorkflow, sourceDigest, bundle, trustedRoot });
  if (typeof runAttestation !== 'function') throw new Error('runAttestation must be a function');

  const release = await collectClientRelease({ origin, distDir, expectedCsp });
  const bytes = manifestBytes(release);
  const tempDir = await mkdtemp(join(tmpdir(), 'taskflow-client-release-'));
  const subject = join(tempDir, 'client-release-manifest.json');
  try {
    await writeFile(subject, bytes, { mode: 0o600, flag: 'wx' });
    await runAttestation([
      subject,
      '--repo', repo,
      '--signer-workflow', signerWorkflow,
      '--source-digest', sourceDigest,
      '--predicate-type', PROVENANCE_V1,
      '--bundle', bundle,
      '--custom-trusted-root', trustedRoot,
    ]);
    await verifyReleaseEntries({ ...release, request });
    return { checked: release.entries.length };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function runCli() {
  const args = process.argv.slice(2);
  if (args[0] === 'manifest') {
    const [, distDir, origin, expectedCspPath, ...extraArgs] = args;
    if (!distDir || !origin || !expectedCspPath || extraArgs.length) {
      throw new Error('Usage: node scripts/verify-client-release.mjs manifest <dist-dir> <https-origin> <expected-csp-file>');
    }
    const expectedCsp = await readFile(expectedCspPath, 'utf8');
    process.stdout.write(await createClientReleaseManifest({ distDir, origin, expectedCsp }));
    return;
  }

  if (args[0] === 'signed') {
    const [, distDir, origin, expectedCspPath, repo, signerWorkflow, sourceDigest, bundle, trustedRoot, ...extraArgs] = args;
    if (!distDir || !origin || !expectedCspPath || !repo || !signerWorkflow || !sourceDigest || !bundle || !trustedRoot || extraArgs.length) {
      throw new Error('Usage: node scripts/verify-client-release.mjs signed <dist-dir> <https-origin> <expected-csp-file> <owner/repo> <signer-workflow> <source-sha> <bundle-file> <trusted-root-file>');
    }
    const expectedCsp = await readFile(expectedCspPath, 'utf8');
    const result = await verifySignedClientRelease({
      distDir, origin, expectedCsp, repo, signerWorkflow, sourceDigest, bundle, trustedRoot,
    });
    console.log(`signed client release verified (${result.checked} files)`);
    return;
  }

  const [origin, distDir, expectedCspPath, ...extraArgs] = args;
  if (!origin || !distDir || !expectedCspPath || extraArgs.length > 0) {
    throw new Error('Usage: node scripts/verify-client-release.mjs <https-origin> <dist-dir> <expected-csp-file>');
  }
  const expectedCsp = await readFile(expectedCspPath, 'utf8');
  const result = await verifyClientRelease({ origin, distDir, expectedCsp });
  console.log(`client release verified (${result.checked} files)`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
