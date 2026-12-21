import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

test('AWS production can require an immutable v2 provider and fails closed when it is not configured', () => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        !/^(SUPABASE_|DEMO_|AUTH_|WEBAUTHN_|LEDGER_|DATA_DIR$|DEPLOYMENT_PROVIDER$|PORT$|NODE_ENV$)/.test(key)));
    Object.assign(env, {
        NODE_ENV: 'production', DEMO_MODE: 'false', DEPLOYMENT_PROVIDER: 'aws',
        SUPABASE_URL: 'http://127.0.0.1:1', SUPABASE_SERVICE_ROLE_KEY: 'local-test-placeholder',
        LEDGER_V2_REQUIRED: 'true'
    });
    const result = spawnSync(process.execPath, ['server/index.js'], { env, encoding: 'utf8', timeout: 5000 });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Production configuration requires the immutable v2 ledger provider/);
    assert.doesNotMatch(result.stderr, /local-test-placeholder/);
});

test('AWS production rejects a partial v2 configuration instead of guessing project access', () => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        !/^(SUPABASE_|DEMO_|AUTH_|WEBAUTHN_|LEDGER_|DATA_DIR$|DEPLOYMENT_PROVIDER$|PORT$|NODE_ENV$)/.test(key)));
    Object.assign(env, {
        NODE_ENV: 'production', DEMO_MODE: 'false', DEPLOYMENT_PROVIDER: 'aws',
        SUPABASE_URL: 'http://127.0.0.1:1', SUPABASE_SERVICE_ROLE_KEY: 'local-test-placeholder',
        LEDGER_V2_DATA_DIR: '/private/tmp/nonexistent-ledger-fixture'
    });
    const result = spawnSync(process.execPath, ['server/index.js'], { env, encoding: 'utf8', timeout: 5000 });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /both explicit data-directory and project-map settings/);
    assert.doesNotMatch(result.stderr, /local-test-placeholder/);
});
