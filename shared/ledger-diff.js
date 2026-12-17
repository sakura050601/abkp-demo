import { canonicalJson, recordSha256 } from './ledger-version-contract.js';

const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function indexRecords(records) {
  if (!Array.isArray(records) || records.length < 1) throw new Error('Diff requires a validated non-empty directive list.');
  const indexed = new Map();
  for (const record of records) {
    if (!record || typeof record.id !== 'string' || !record.id || indexed.has(record.id)) throw new Error('Diff input has a missing or duplicate directive ID.');
    indexed.set(record.id, record);
  }
  return indexed;
}

function wrapped(record, key) {
  return own(record, key) ? { present: true, value: record[key] } : { present: false };
}

export function diffDirectives({ projectId, fromProjectId = projectId, toProjectId = projectId, fromVersionId, toVersionId, fromDirectives, toDirectives }) {
  if (!projectId || fromProjectId !== toProjectId || projectId !== fromProjectId) throw new Error('Diff versions must belong to the same project.');
  if (typeof fromVersionId !== 'string' || typeof toVersionId !== 'string') throw new Error('Diff requires both version IDs.');
  const before = indexRecords(fromDirectives), after = indexRecords(toDirectives);
  const added = [], removed = [], modified = [], unchanged = [];
  for (const id of [...new Set([...before.keys(), ...after.keys()])].sort(compare)) {
    const a = before.get(id), b = after.get(id);
    if (!a) { added.push(b); continue; }
    if (!b) { removed.push(a); continue; }
    const attributes = [];
    for (const name of [...new Set([...Object.keys(a), ...Object.keys(b)].filter(key => key !== 'id' && key !== 'text'))].sort(compare)) {
      const oldValue = wrapped(a, name), newValue = wrapped(b, name);
      if (canonicalJson(oldValue) !== canonicalJson(newValue)) attributes.push({ name, before: oldValue, after: newValue });
    }
    const textChanged = !own(a, 'text') !== !own(b, 'text') || canonicalJson(wrapped(a, 'text')) !== canonicalJson(wrapped(b, 'text'));
    if (!textChanged && attributes.length === 0) unchanged.push({ id, contentSha256: recordSha256(a) });
    else {
      const change = { id };
      if (textChanged) change.text = { before: a.text, after: b.text };
      if (attributes.length) change.attributes = attributes;
      modified.push(change);
    }
  }
  return { schemaVersion: 2, fromVersionId, toVersionId, counts: { added: added.length, removed: removed.length, modified: modified.length, unchanged: unchanged.length }, added, removed, modified, unchanged };
}
