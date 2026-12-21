import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import express from 'express';
import { createDatabaseHealth, databaseFailureCategory, installDatabaseHealthRoutes, DATABASE_HEALTH_INTERVAL_MS } from '../server/database-health.js';

function fakeDb(respond) {
    const calls = [];
    return {
        calls,
        from(table) {
            assert.ok(['auth_sessions', 'project_states'].includes(table));
            const query = {
                select(column, options) {
                    calls.push({ table, column, options });
                    return query;
                },
                limit(value) {
                    calls.at(-1).limit = value;
                    return query;
                },
                abortSignal(signal) {
                    calls.at(-1).signal = signal;
                    return respond(calls.length, calls.at(-1));
                }
            };
            return query;
        }
    };
}

test('production readiness probe is bounded and read-only against auth_sessions and project_states', async () => {
    const db = fakeDb(async () => ({ status: 200 }));
    const health = createDatabaseHealth({ db });
    const state = await health.check({ force: true });
    assert.equal(state.available, true);
    assert.equal(db.calls.length, 2);
    assert.deepEqual(db.calls.map(call => ({ table: call.table, column: call.column, options: call.options, limit: call.limit })), [
        { table: 'auth_sessions', column: 'token_hash', options: { head: true }, limit: 0 },
        { table: 'project_states', column: 'project_id', options: { head: true }, limit: 0 }
    ]);
    assert.equal(db.calls[0].signal instanceof AbortSignal, true);
});

test('database check retries finitely with backoff, records recovery and never exposes provider detail', async () => {
    let now = Date.UTC(2026, 11, 22);
    let calls = 0;
    const delays = [];
    const events = [];
    const db = fakeDb(async () => {
        calls += 1;
        if (calls < 3) return { error: { code: 'ETIMEDOUT', message: 'sensitive provider detail' }, status: 0 };
        return { status: 200 };
    });
    const health = createDatabaseHealth({ db, clock: () => new Date(now++), monotonicNow: () => calls * 7,
        sleep: async delay => { delays.push(delay); }, retryDelaysMs: [20, 40], onEvent: event => events.push(event) });
    const state = await health.check({ force: true });
    assert.equal(calls, 4);
    assert.deepEqual(delays, [20, 40]);
    assert.equal(state.available, true);
    assert.equal(state.lastSuccessAt, new Date(now - 1).toISOString());
    assert.equal(state.recoveredAt, state.lastSuccessAt);
    assert.equal(state.lastFailureCategory, null);
    assert.equal(events.at(-1).type, 'recovered');
    assert.equal(JSON.stringify({ state, events }).includes('sensitive provider detail'), false);
});

test('database failure is bounded, categorized, and does not turn liveness into failure state', async () => {
    let calls = 0;
    const events = [];
    const db = fakeDb(async () => { calls += 1; return { error: { code: '42501', message: 'do not expose this' }, status: 403 }; });
    const health = createDatabaseHealth({ db, sleep: async () => {}, retryDelaysMs: [1, 2], onEvent: event => events.push(event) });
    const state = await health.check({ force: true });
    assert.equal(calls, 3);
    assert.equal(state.available, false);
    assert.equal(state.consecutiveFailures, 1);
    assert.equal(state.lastFailureCategory, 'access_denied');
    assert.ok(state.lastFailureAt);
    assert.equal(JSON.stringify({ state, events }).includes('do not expose this'), false);
});

test('concurrent probes are coalesced and recent results are cached', async () => {
    let now = Date.UTC(2026, 11, 22);
    let release;
    const db = fakeDb(() => new Promise(resolve => { release = resolve; }));
    const health = createDatabaseHealth({ db, clock: () => new Date(now), cacheMs: 1000,
        requiredTables: [{ table: 'auth_sessions', column: 'token_hash' }] });
    const first = health.check({ force: true });
    const second = health.check({ force: true });
    assert.equal(db.calls.length, 1);
    release({ status: 200 });
    assert.equal((await first).available, true);
    assert.equal((await second).available, true);
    assert.equal((await health.check()).available, true);
    assert.equal(db.calls.length, 1);
    now += 1001;
    const next = health.check();
    release({ status: 200 });
    await next;
    assert.equal(db.calls.length, 2);
});

test('periodic probe interval is exactly fifteen minutes and demo health does not query a database', async () => {
    const events = [];
    const health = createDatabaseHealth({ demo: true, db: null, onEvent: event => events.push(event) });
    assert.equal(DATABASE_HEALTH_INTERVAL_MS, 15 * 60 * 1000);
    assert.equal((await health.check({ force: true })).available, true);
    health.start();
    health.stop();
    assert.deepEqual(events, []);
});

test('database request errors are reduced to safe categories and unknown application errors stay unclassified', () => {
    assert.equal(databaseFailureCategory({ code: 'PGRST205', message: 'private schema detail' }), 'schema_unavailable');
    assert.equal(databaseFailureCategory({ cause: Object.assign(new Error('private network detail'), { code: 'ENOTFOUND' }) }), 'dns_failure');
    assert.equal(databaseFailureCategory(Object.assign(new Error('regular application error'), { code: 'APP_CUSTOM' })), null);
});

test('liveness remains 200 while readiness reports only generic 503 on database failure', async t => {
    const app = express();
    const health = { check: async () => ({ available: false, lastFailureCategory: 'access_denied', secret: 'never serialize' }) };
    installDatabaseHealthRoutes(app, health);
    const server = createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const base = `http://127.0.0.1:${server.address().port}`;
    const live = await fetch(`${base}/api/health/live`);
    assert.equal(live.status, 200);
    assert.deepEqual(await live.json(), { ok: true });
    const ready = await fetch(`${base}/api/health/ready`);
    assert.equal(ready.status, 503);
    const body = await ready.text();
    assert.deepEqual(JSON.parse(body), { ok: false, ready: false, error: 'database_unavailable' });
    assert.equal(body.includes('secret'), false);
    assert.equal(body.includes('access_denied'), false);
});
