import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { MockCommunication } from './mock.mjs';

const host = '127.0.0.1';
const port = Number(process.env.TEAMS_CATIA_MOCK_PORT ?? 4317);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('TEAMS_CATIA_MOCK_PORT must be an integer from 1024 to 65535');

const mock = new MockCommunication();
const idempotency = new Map();

function send(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(data), 'cache-control': 'no-store' });
  res.end(data);
}

function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

async function readJson(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 64 * 1024) throw Object.assign(new Error('body_too_large'), { status: 413 });
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('invalid_json'), { status: 400 }); }
}

function requireKey(req, res, pathname, body) {
  const key = req.headers['idempotency-key'];
  if (typeof key !== 'string' || !/^[A-Za-z0-9._:-]{8,100}$/.test(key)) {
    send(res, 400, { error: { code: 'idempotency_key_required', message: 'Provide a valid Idempotency-Key for every POST.' } });
    return false;
  }
  const scope = `${req.method}:${pathname}:${key}`;
  const digest = createHash('sha256').update(stable(body)).digest('hex');
  const prior = idempotency.get(scope);
  if (prior) {
    if (prior.digest !== digest) send(res, 409, { error: { code: 'idempotency_key_reused', message: 'This key was already used with a different request body.' } });
    else send(res, prior.status, { ...prior.body, idempotentReplay: true });
    return false;
  }
  req.idempotencyScope = scope;
  req.idempotencyDigest = digest;
  return true;
}

function storeReplay(req, status, body) {
  idempotency.set(req.idempotencyScope, { digest: req.idempotencyDigest, status, body });
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${host}:${port}`);
  const pathname = url.pathname;
  let match;
  try {
    if (req.method === 'GET' && pathname === '/health') return send(res, 200, { status: 'ok', mode: 'synthetic-local-mock', teamsAdapter: 'disabled', catiaAdapter: 'disabled' });
    if (req.method === 'POST') {
      const body = await readJson(req);
      if (!requireKey(req, res, pathname, body)) return;
      let status = 200;
      let result;
      if (pathname === '/requests') {
        result = mock.submit(body);
        status = 201;
      } else if ((match = pathname.match(/^\/requests\/([^/]+)\/approval$/))) {
        if (!body || !['approve', 'reject'].includes(body.decision) || typeof body.actorId !== 'string' || !/^fictional-approver-[a-z0-9-]+$/.test(body.actorId)) throw Object.assign(new Error('invalid_approval_body'), { status: 400 });
        result = body.decision === 'approve' ? mock.approve(match[1], body.actorId) : mock.reject(match[1], body.actorId);
      } else if ((match = pathname.match(/^\/requests\/([^/]+)\/dispatch-confirmation$/))) {
        if (!body || typeof body.confirm !== 'boolean' || typeof body.actorId !== 'string' || !/^fictional-dispatcher-[a-z0-9-]+$/.test(body.actorId)) throw Object.assign(new Error('invalid_dispatch_confirmation_body'), { status: 400 });
        result = mock.confirmDispatch(match[1], body.confirm, body.actorId);
        status = body.confirm === true ? 202 : 200;
      } else if ((match = pathname.match(/^\/jobs\/([^/]+)\/mock-result$/))) {
        if (!body || !['succeeded', 'failed'].includes(body.outcome)) throw Object.assign(new Error('invalid_mock_result_body'), { status: 400 });
        if (body.outcome === 'succeeded' && (typeof body.resultReference !== 'string' || !/^mock-result:\/\/[a-z0-9-]+\/[a-z0-9-]+$/.test(body.resultReference))) throw Object.assign(new Error('invalid_mock_result_body'), { status: 400 });
        if (body.outcome === 'failed' && (typeof body.errorCode !== 'string' || !/^[A-Z][A-Z0-9_]{2,39}$/.test(body.errorCode))) throw Object.assign(new Error('invalid_mock_result_body'), { status: 400 });
        result = mock.complete(match[1], body.outcome, body.resultReference ?? null, body.errorCode ?? null);
      } else {
        return send(res, 404, { error: { code: 'not_found', message: 'Route not found.' } });
      }
      storeReplay(req, status, result);
      return send(res, status, result);
    }
    if (req.method === 'GET' && (match = pathname.match(/^\/requests\/([^/]+)$/))) return send(res, 200, mock.get(match[1]));
    if (req.method === 'GET' && (match = pathname.match(/^\/jobs\/([^/]+)$/))) return send(res, 200, mock.getJob(match[1]));
    return send(res, 404, { error: { code: 'not_found', message: 'Route not found.' } });
  } catch (error) {
    const status = error.status ?? (error.message === 'unknown request' || error.message === 'unknown job' ? 404 : 409);
    const code = error.message.replaceAll('-', '_').replaceAll(' ', '_').slice(0, 80);
    return send(res, status, { error: { code, message: error.message } });
  }
});

server.listen(port, host, () => process.stdout.write(`Synthetic local mock listening on http://${host}:${port}; Teams/CATIA adapters disabled.\n`));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)));
