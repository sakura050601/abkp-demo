const DEFAULT_INTERVAL_MS = 15 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 4000;
const DEFAULT_RETRY_DELAYS_MS = Object.freeze([500, 1500]);
export const DATABASE_HEALTH_REQUIRED_TABLES = Object.freeze([
    Object.freeze({ table: 'auth_sessions', column: 'token_hash' }),
    Object.freeze({ table: 'project_states', column: 'project_id' })
]);

function timestamp(clock) {
    const value = clock();
    return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function categoryFor(error) {
    const code = typeof error?.code === 'string' ? error.code : '';
    const status = Number(error?.status);
    if (code === 'PGRST205' || code === '42P01') return 'schema_unavailable';
    if (code === '42501' || status === 401 || status === 403) return 'access_denied';
    if (code === 'AbortError' || code === 'ETIMEDOUT' || error?.name === 'AbortError') return 'timeout';
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'dns_failure';
    if (code === 'ECONNREFUSED' || code === 'ECONNRESET') return 'connection_failure';
    return 'database_unavailable';
}

export function databaseFailureCategory(error) {
    for (let current = error, depth = 0; current && depth < 4; current = current.cause, depth += 1) {
        const code = typeof current.code === 'string' ? current.code : '';
        if (/^PGRST\d{3}$/.test(code) || /^[0-9A-Z]{5}$/.test(code)) return categoryFor(current);
        if (['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'AbortError'].includes(code)
            || current.name === 'AbortError' || current.name === 'TimeoutError') return categoryFor(current);
    }
    return null;
}

/**
 * A non-invasive Supabase readiness probe. The HEAD request validates access to
 * the required auth_sessions table and returns no row body. It is deliberately
 * separate from process liveness so a paused database cannot restart ECS tasks.
 */
export function createDatabaseHealth({
    db,
    demo = false,
    clock = () => new Date(),
    monotonicNow = () => performance.now(),
    sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
    intervalMs = DEFAULT_INTERVAL_MS,
    cacheMs = 15000,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
    requiredTables = DATABASE_HEALTH_REQUIRED_TABLES,
    onEvent = () => {}
} = {}) {
    const state = {
        available: Boolean(demo),
        lastAttemptAt: null,
        lastSuccessAt: demo ? timestamp(clock) : null,
        lastResponseMs: null,
        lastFailureAt: null,
        lastFailureCategory: null,
        consecutiveFailures: 0,
        recoveredAt: null
    };
    let inFlight = null;
    let cachedUntil = 0;
    let timer = null;

    const snapshot = () => ({ ...state });
    const emit = event => {
        try { onEvent(Object.freeze({ ...event })); } catch { /* monitoring must not affect requests */ }
    };

    async function probe() {
        if (!db) throw Object.assign(new Error(), { code: 'DB_CLIENT_UNAVAILABLE' });
        for (const { table, column } of requiredTables) {
            const result = await db.from(table)
                .select(column, { head: true })
                .limit(0)
                .abortSignal(AbortSignal.timeout(timeoutMs));
            if (result?.error) throw Object.assign(new Error(), {
                code: result.error.code,
                status: result.status
            });
            if (!Number.isInteger(result?.status) || result.status < 200 || result.status >= 300) {
                throw Object.assign(new Error(), { code: 'DB_UNEXPECTED_STATUS', status: result?.status });
            }
        }
    }

    async function runCheck() {
        const wasAvailable = state.available;
        state.lastAttemptAt = timestamp(clock);
        let responseMs = 0;
        let lastCategory = 'database_unavailable';
        const attempts = retryDelaysMs.length + 1;
        for (let attempt = 1; attempt <= attempts; attempt += 1) {
            const started = monotonicNow();
            try {
                await probe();
                responseMs = Math.max(0, Math.round(monotonicNow() - started));
                const checkedAt = timestamp(clock);
                state.available = true;
                state.lastSuccessAt = checkedAt;
                state.lastResponseMs = responseMs;
                state.consecutiveFailures = 0;
                if (!wasAvailable) state.recoveredAt = checkedAt;
                cachedUntil = Date.parse(checkedAt) + cacheMs;
                emit({ type: wasAvailable ? 'success' : 'recovered', checkedAt, responseMs, attempts,
                    consecutiveFailures: 0, recoveredAt: state.recoveredAt });
                return snapshot();
            } catch (error) {
                responseMs = Math.max(0, Math.round(monotonicNow() - started));
                lastCategory = categoryFor(error);
                if (attempt <= retryDelaysMs.length) await sleep(retryDelaysMs[attempt - 1]);
            }
        }
        const checkedAt = timestamp(clock);
        state.available = false;
        state.lastFailureAt = checkedAt;
        state.lastFailureCategory = lastCategory;
        state.lastResponseMs = responseMs;
        state.consecutiveFailures += 1;
        cachedUntil = Date.parse(checkedAt) + cacheMs;
        emit({ type: 'failure', checkedAt, responseMs, attempts, consecutiveFailures: state.consecutiveFailures,
            lastSuccessAt: state.lastSuccessAt, category: lastCategory });
        return snapshot();
    }

    function check({ force = false } = {}) {
        if (demo) return Promise.resolve(snapshot());
        if (inFlight) return inFlight;
        if (!force && Date.parse(timestamp(clock)) < cachedUntil) return Promise.resolve(snapshot());
        inFlight = runCheck().finally(() => { inFlight = null; });
        return inFlight;
    }

    function start() {
        if (demo || timer) return;
        void check({ force: true });
        timer = setInterval(() => { void check({ force: true }); }, intervalMs);
        timer.unref?.();
    }

    function stop() {
        if (timer) clearInterval(timer);
        timer = null;
    }

    return Object.freeze({ check, start, stop, snapshot });
}

export const DATABASE_HEALTH_INTERVAL_MS = DEFAULT_INTERVAL_MS;

export function installDatabaseHealthRoutes(app, databaseHealth) {
    app.get('/api/health/live', (_, res) => res.json({ ok: true }));
    app.get('/api/health/ready', async (_, res) => {
        const status = await databaseHealth.check();
        if (!status.available) return res.status(503).json({ ok: false, ready: false, error: 'database_unavailable' });
        return res.json({ ok: true, ready: true });
    });
}
