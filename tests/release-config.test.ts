import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { assertCredentialRollout } from '../server/services/credential-rollout';
const require = createRequire(import.meta.url);
const { applyReleaseSigning } = require('../plugins/with-release-signing');

test('prebuild removes release debug fallback, retains debug and is idempotent', () => {
  const input = 'debug { signingConfig signingConfigs.debug } release { signingConfig signingConfigs.debug }';
  const output = applyReleaseSigning(input);
  assert.match(output, /debug \{ signingConfig signingConfigs.debug/);
  assert.match(output, /release \{ signingConfig null/);
  assert.match(output, /gradle.taskGraph.whenReady/);
  assert.match(output, /LFF_ANDROID_/);
  assert.equal(applyReleaseSigning(output), output);
  assert.throws(() => applyReleaseSigning('unexpected template'), /Review Android/);
});
test('hosted server refuses unacknowledged credential cutover', () => {
  const environments: Partial<NodeJS.ProcessEnv>[] = [{ NODE_ENV: 'production' }, { RENDER: 'true' }, { NODE_ENV: 'production', LFF_CREDENTIAL_CUTOVER: 'false' }];
  for (const env of environments) {
    assert.throws(() => assertCredentialRollout(env), /Credential cutover required/);
  }
  assert.doesNotThrow(() => assertCredentialRollout({ NODE_ENV: 'test' }));
  assert.doesNotThrow(() => assertCredentialRollout({ NODE_ENV: 'production', LFF_CREDENTIAL_CUTOVER: 'account-owned-v1' }));
});
test('iOS local and Codemagic offsets are incremented and persistent signing plugin enabled', () => {
  const app = JSON.parse(readFileSync('app.json', 'utf8')).expo;
  assert.equal(app.ios.buildNumber, '20');
  assert.ok(app.plugins.includes('./plugins/with-release-signing'));
  assert.match(readFileSync('codemagic.yaml', 'utf8'), /IOS_BUILD_NUMBER_BASE: "19"/);
});
