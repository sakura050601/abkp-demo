import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.dirname(fileURLToPath(import.meta.url));
const schema = JSON.parse(await readFile(path.join(root, 'request.schema.json'), 'utf8'));

function fail(message, status = 409) { throw Object.assign(new TypeError(message), { status }); }
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

// Local fixture validator for the schema keywords used in the request contract.
// The OpenAPI/JSON Schema documents remain the normative interface definition.
export function validateRequest(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('request must be an object', 400);
  for (const key of schema.required) if (!(key in value)) fail(`missing required field: ${key}`, 400);
  for (const key of Object.keys(value)) if (!(key in schema.properties)) fail(`unexpected field: ${key}`, 400);
  for (const [key, rule] of Object.entries(schema.properties)) {
    const v = value[key];
    if (rule.type === 'string') {
      if (typeof v !== 'string' || (rule.minLength && v.length < rule.minLength) || (rule.maxLength && v.length > rule.maxLength) || (rule.pattern && !new RegExp(rule.pattern).test(v)) || (rule.enum && !rule.enum.includes(v))) fail(`invalid ${key}`, 400);
    } else if (rule.type === 'number') {
      if (typeof v !== 'number' || !Number.isFinite(v) || (rule.exclusiveMinimum !== undefined && v <= rule.exclusiveMinimum) || (rule.minimum !== undefined && v < rule.minimum) || (rule.maximum !== undefined && v > rule.maximum)) fail(`invalid ${key}`, 400);
    } else if (key === 'dimensions' || key === 'tolerances') {
      if (!v || typeof v !== 'object' || Array.isArray(v)) fail(`invalid ${key}`, 400);
      const keys = Object.keys(v);
      if (keys.length < (rule.minProperties ?? 0) || keys.length > (rule.maxProperties ?? Infinity)) fail(`invalid ${key}`, 400);
      for (const [name, number] of Object.entries(v)) {
        if (!/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(name) || typeof number !== 'number' || !Number.isFinite(number) || (key === 'dimensions' ? number <= 0 || number > 1_000_000 : number < 0 || number > 1000)) fail(`invalid ${key}.${name}`, 400);
      }
    } else if (rule.type === 'array') {
      if (!Array.isArray(v) || v.length > rule.maxItems || (rule.uniqueItems && new Set(v).size !== v.length)) fail(`invalid ${key}`, 400);
      for (const item of v) if (typeof item !== 'string' || item.length < 1 || item.length > (key === 'constraints' ? 300 : 120) || (key === 'referenceKnowledgeIds' && !/^[A-Za-z0-9._:-]{1,120}$/.test(item))) fail(`invalid ${key} item`, 400);
    } else if (key === 'resultReference') {
      if (v !== null && (typeof v !== 'string' || !/^mock-result:\/\/[a-z0-9-]+\/[a-z0-9-]+$/.test(v))) fail('invalid resultReference', 400);
    }
  }
  return structuredClone(value);
}

export class MockCommunication {
  #requests = new Map();
  #jobs = new Map();
  #submissionBodies = new Map();

  #event(type, by) { return { type, by, at: new Date().toISOString() }; }

  submit(input) {
    const request = validateRequest(input);
    const existing = this.#requests.get(request.requestId);
    if (existing) {
      if (this.#submissionBodies.get(request.requestId) !== canonical(request)) fail('requestId reused with different content');
      return structuredClone(existing);
    }
    if (request.approvalStatus !== 'pending_approval' || request.dispatchConfirmationStatus !== 'not_requested' || request.executionStatus !== 'awaiting_approval' || request.resultReference !== null) fail('new request must be pending approval and not executed');
    const envelope = { request: { ...request }, events: [this.#event('submitted', request.requestedBy)], job: null };
    this.#requests.set(request.requestId, envelope);
    this.#submissionBodies.set(request.requestId, canonical(request));
    return structuredClone(envelope);
  }

  approve(requestId, approver) {
    const item = this.#get(requestId);
    if (!/^fictional-approver-[a-z0-9-]+$/.test(approver)) fail('invalid synthetic approver');
    if (item.request.approvalStatus !== 'pending_approval') fail('request is not pending approval');
    item.request.approvalStatus = 'approved';
    item.request.dispatchConfirmationStatus = 'awaiting_confirmation';
    item.request.executionStatus = 'awaiting_dispatch_confirmation';
    item.events.push(this.#event('approved-awaiting-dispatch-confirmation', approver));
    return structuredClone(item);
  }

  reject(requestId, approver) {
    const item = this.#get(requestId);
    if (!/^fictional-approver-[a-z0-9-]+$/.test(approver)) fail('invalid synthetic approver');
    if (item.request.approvalStatus !== 'pending_approval') fail('request is not pending approval');
    item.request.approvalStatus = 'rejected';
    item.request.executionStatus = 'cancelled';
    item.events.push(this.#event('rejected', approver));
    return structuredClone(item);
  }

  confirmDispatch(requestId, confirm, dispatcher) {
    const item = this.#get(requestId);
    if (typeof confirm !== 'boolean') fail('confirm must be boolean');
    if (!/^fictional-dispatcher-[a-z0-9-]+$/.test(dispatcher)) fail('invalid synthetic dispatcher');
    if (item.request.approvalStatus !== 'approved' || item.request.dispatchConfirmationStatus !== 'awaiting_confirmation') fail('request is not awaiting dispatch confirmation');
    if (!confirm) {
      item.request.dispatchConfirmationStatus = 'declined';
      item.request.executionStatus = 'cancelled';
      item.events.push(this.#event('dispatch-declined', dispatcher));
      return structuredClone(item);
    }
    item.request.dispatchConfirmationStatus = 'confirmed';
    item.request.executionStatus = 'queued';
    const job = { jobId: `job-${requestId.slice(4)}`, requestId, status: 'queued', createdAt: new Date().toISOString(), result: null };
    this.#jobs.set(job.jobId, job);
    item.job = job;
    item.events.push(this.#event('dispatch-confirmed-local-mock-queue-only', dispatcher));
    return structuredClone(item);
  }

  complete(jobId, outcome, resultReference = null, errorCode = null) {
    const job = this.#jobs.get(jobId);
    if (!job) fail('unknown job');
    if (job.status !== 'queued') fail('only queued mock jobs can complete');
    if (!['succeeded', 'failed'].includes(outcome)) fail('outcome must be succeeded or failed');
    if (outcome === 'succeeded' && (typeof resultReference !== 'string' || !/^mock-result:\/\/[a-z0-9-]+\/[a-z0-9-]+$/.test(resultReference))) fail('successful mock result requires a valid resultReference');
    if (outcome === 'failed' && (typeof errorCode !== 'string' || !/^[A-Z][A-Z0-9_]{2,39}$/.test(errorCode))) fail('failed mock job requires a synthetic errorCode');
    job.status = outcome;
    job.result = outcome === 'succeeded' ? { resultReference, mediaType: 'application/octet-stream', fictional: true } : { errorCode };
    const item = this.#get(job.requestId);
    item.request.executionStatus = outcome;
    item.request.resultReference = resultReference;
    item.job = job;
    item.events.push(this.#event(`mock-job-${outcome}`, 'synthetic-catia-adapter'));
    return structuredClone(item);
  }

  getJob(jobId) {
    const job = this.#jobs.get(jobId);
    if (!job) fail('unknown job');
    return structuredClone(job);
  }

  get(requestId) { return structuredClone(this.#get(requestId)); }
  #get(requestId) { const item = this.#requests.get(requestId); if (!item) fail('unknown request'); return item; }
}
