import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml');
const root = resolve(import.meta.dirname, '..');
const signedCompose = 'compose.coolify.signed-web.yaml';
const workflowPath = '.github/workflows/coolify-signed-web.yml';
const digest = 'a'.repeat(64);

function composeEnv(value) {
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    ProgramFiles: process.env.ProgramFiles,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    COMPOSE_DISABLE_ENV_FILE: '1',
    DOCKER_CONFIG: resolve(tmpdir(), 'taskflow-test-nonexistent-docker-config'),
    APP_DATABASE_URL: 'postgresql://example.invalid/taskflow',
    MAINTENANCE_DATABASE_URL: 'postgresql://example.invalid/taskflow',
    REDIS_URL: 'redis://example.invalid',
    JWT_ACCESS_SECRET: 'test-access',
    JWT_REFRESH_SECRET: 'test-refresh',
    TASKFLOW_ORIGIN: 'https://example.invalid',
  };
  if (value !== undefined) env.TASKFLOW_WEB_IMAGE_SHA256 = value;
  return env;
}

function config(file, value) {
  return JSON.parse(execFileSync('docker', ['compose', '-f', file, 'config', '--format', 'json'], {
    cwd: root, env: composeEnv(value), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }));
}

test('opt-in Compose includes the base and signed web overlay', async () => {
  const document = yaml.load(await readFile(resolve(root, signedCompose), 'utf8'));
  assert.deepEqual(document.include, [{
    path: ['./compose.coolify.yaml', './deploy/compose.coolify.signed-web.overlay.yaml'],
  }]);
});

test('signed Compose requires a digest and preserves the base service configuration', () => {
  for (const value of [undefined, '']) {
    const result = spawnSync('docker', ['compose', '-f', signedCompose, 'config', '--format', 'json'], {
      cwd: root, env: composeEnv(value), encoding: 'utf8',
    });
    assert.equal(result.error, undefined);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /TASKFLOW_WEB_IMAGE_SHA256/);
  }
  const base = config('compose.coolify.yaml');
  const signed = config(signedCompose, digest);
  assert.deepEqual(signed.services.api, base.services.api);
  assert.equal(signed.services.web.image, `ghcr.io/gorkemdagli/task-app-web@sha256:${digest}`);
  assert.equal(signed.services.web.build, undefined);
  assert.deepEqual(signed.services.web.depends_on, base.services.web.depends_on);
  assert.deepEqual(signed.services.web.healthcheck, base.services.web.healthcheck);
});

test('manual workflow publishes one web image and attests its digest and extracted manifest', async () => {
  const workflow = yaml.load(await readFile(resolve(root, workflowPath), 'utf8'));
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  const steps = Object.values(workflow.jobs).flatMap((job) => job.steps ?? []);
  const buildSteps = steps.filter((step) => /^docker\/build-push-action@/.test(step.uses ?? '') && step.with?.push === true);
  assert.equal(buildSteps.length, 1);
  const build = buildSteps[0];
  assert.equal(build.id, 'build');
  assert.equal(build.with.file, 'deploy/Dockerfile');
  assert.equal(build.with.target, 'web');
  const attest = steps.filter((step) => /^actions\/attest(?:-build-provenance)?@/.test(step.uses ?? ''));
  assert.equal(attest.length, 1);
  assert.ok(attest[0].with?.['subject-checksums']);
  const commands = steps.map((step) => step.run ?? '').join('\n');
  assert.match(commands, /steps\.build\.outputs\.digest/);
  assert.match(commands, /docker\s+create\b/);
  assert.match(commands, /docker\s+cp\b/);
  assert.match(commands, /client-release-manifest\.json/);
  assert.match(commands, /sha256sum/);
  assert.doesNotMatch(commands, /deploy[_ -]?hook/i);
});
