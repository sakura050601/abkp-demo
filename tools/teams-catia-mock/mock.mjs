import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.dirname(fileURLToPath(import.meta.url));
const schema = JSON.parse(await readFile(path.join(root, 'request.schema.json'), 'utf8'));

function fail(message) { throw new TypeError(message); }

// Small dependency-free validator for the specific schema keywords used above.
// The checked-in JSON Schema remains the normative contract.
export function validateRequest(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('request must be an object');
  for (const key of schema.required) if (!(key in value)) fail(`missing required field: ${key}`);
  for (const key of Object.keys(value)) if (!(key in schema.properties)) fail(`unexpected field: ${key}`);
  for (const [key, rule] of Object.entries(schema.properties)) {
    const v = value[key];
    if (rule.type === 'string') {
      if (typeof v !== 'string' || (rule.minLength && v.length < rule.minLength) || (rule.maxLength && v.length > rule.maxLength) || (rule.pattern && !new RegExp(rule.pattern).test(v)) || (rule.enum && !rule.enum.includes(v))) fail(`invalid ${key}`);
    } else if (rule.type === 'number') {
      if (typeof v !== 'number' || !Number.isFinite(v) || (rule.exclusiveMinimum !== undefined && v <= rule.exclusiveMinimum) || (rule.minimum !== undefined && v < rule.minimum) || (rule.maximum !== undefined && v > rule.maximum)) fail(`invalid ${key}`);
    } else if (key === 'dimensions' || key === 'tolerances') {
      if (!v || typeof v !== 'object' || Array.isArray(v)) fail(`invalid ${key}`);
      const keys = Object.keys(v);
      if (keys.length < (rule.minProperties ?? 0) || keys.length > (rule.maxProperties ?? Infinity)) fail(`invalid ${key}`);
      for (const [name, number] of Object.entries(v)) {
        if (!/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(name) || typeof number !== 'number' || !Number.isFinite(number) || (key === 'dimensions' ? number <= 0 || number > 1_000_000 : number < 0 || number > 1000)) fail(`invalid ${key}.${name}`);
      }
    } else if (rule.type === 'array') {
      if (!Array.isArray(v) || v.length > rule.maxItems || (rule.uniqueItems && new Set(v).size !== v.length)) fail(`invalid ${key}`);
      for (const item of v) if (typeof item !== 'string' || item.length < 1 || item.length > (key === 'constraints' ? 300 : 120) || (key === 'referenceKnowledgeIds' && !/^[A-Za-z0-9._:-]{1,120}$/.test(item))) fail(`invalid ${key} item`);
    } else if (key === 'resultReference') {
      if (v !== null && (typeof v !== 'string' || !/^mock-result:\/\/[a-z0-9-]+\/[a-z0-9-]+$/.test(v))) fail('invalid resultReference');
    }
  }
  return structuredClone(value);
}

export class MockCommunication {
  #requests = new Map();

  submit(input) {
    const request = validateRequest(input);
    const existing = this.#requests.get(request.requestId);
    if (existing) {
      if (JSON.stringify(existing.request) !== JSON.stringify(request)) fail('requestId reused with different content');
      return structuredClone(existing);
    }
    if (request.approvalStatus !== 'pending_approval' || request.executionStatus !== 'awaiting_approval' || request.resultReference !== null) fail('new request must be pending approval and not executed');
    const envelope = { request: { ...request }, events: [{ type: 'submitted', by: request.requestedBy }] };
    this.#requests.set(request.requestId, envelope);
    return structuredClone(envelope);
  }

  approve(requestId, approver) {
    const item = this.#get(requestId);
    if (!/^fictional-approver-[a-z0-9-]+$/.test(approver)) fail('invalid synthetic approver');
    if (item.request.approvalStatus !== 'pending_approval') fail('request is not pending approval');
    item.request.approvalStatus = 'approved';
    item.request.executionStatus = 'queued';
    item.events.push({ type: 'approved', by: approver });
    return structuredClone(item);
  }

  reject(requestId, approver) {
    const item = this.#get(requestId);
    if (!/^fictional-approver-[a-z0-9-]+$/.test(approver)) fail('invalid synthetic approver');
    if (item.request.approvalStatus !== 'pending_approval') fail('request is not pending approval');
    item.request.approvalStatus = 'rejected';
    item.request.executionStatus = 'cancelled';
    item.events.push({ type: 'rejected', by: approver });
    return structuredClone(item);
  }

  complete(requestId, resultReference) {
    const item = this.#get(requestId);
    if (item.request.approvalStatus !== 'approved' || item.request.executionStatus !== 'queued') fail('only approved queued requests can complete');
    if (typeof resultReference !== 'string' || !/^mock-result:\/\/[a-z0-9-]+\/[a-z0-9-]+$/.test(resultReference)) fail('invalid mock result reference');
    item.request.executionStatus = 'succeeded';
    item.request.resultReference = resultReference;
    item.events.push({ type: 'completed', by: 'synthetic-catia-adapter' });
    return structuredClone(item);
  }

  get(requestId) { return structuredClone(this.#get(requestId)); }
  #get(requestId) { const item = this.#requests.get(requestId); if (!item) fail('unknown request'); return item; }
}
