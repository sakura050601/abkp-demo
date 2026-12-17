import { createHash } from 'node:crypto';
import { parseLedgerV2 } from './directives.js';

export const LEDGER_V2_SOURCE = Object.freeze({
  repository: 'abist-co-ltd/catia-agent-pipeline',
  path: 'resources/expert_directives.json',
});

export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export const sha256 = value => createHash('sha256').update(value).digest('hex');
export const contentSha256 = value => sha256(canonicalJson(value));
export const recordSha256 = record => contentSha256(record);
export const versionIdFor = (projectId, sequence, contentHash) => {
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(projectId) || !Number.isInteger(sequence) || sequence < 1 || sequence > 99999999 || !/^[a-f0-9]{64}$/.test(contentHash)) throw new Error('Invalid version identity inputs.');
  return `lv2_${sha256(projectId).slice(0, 12)}_${String(sequence).padStart(8, '0')}_${contentHash.slice(0, 16)}`;
};

const gitSha = value => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value || '');
const isoDate = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const idPattern = /^lv2_[a-f0-9]{12}_[0-9]{8}_[a-f0-9]{16}$/;
const safeKey = /^snapshots\/[A-Za-z0-9._-]+\/lv2_[a-f0-9]{12}_[0-9]{8}_[a-f0-9]{16}\.json$/;

export function catalogHashForV2(manifest) {
  const { catalogHash: ignored, ...withoutHash } = manifest;
  return sha256(canonicalJson(withoutHash));
}

export function validateManifestV2(manifest, { readSnapshot } = {}) {
  const fail = message => { throw new Error(`Invalid v2 ledger manifest: ${message}`); };
  if (!manifest || manifest.schemaVersion !== 2 || Object.keys(manifest).some(key => !['schemaVersion', 'catalogHash', 'source', 'projects'].includes(key))) fail('schemaVersion or top-level fields');
  const source = manifest.source;
  if (!source || Object.keys(source).length !== 6 || source.repository !== LEDGER_V2_SOURCE.repository || source.path !== LEDGER_V2_SOURCE.path || typeof source.ref !== 'string' || !source.ref.length || source.ref.length > 255 || !gitSha(source.commitSha) || !gitSha(source.blobSha) || !isoDate(source.fetchedAt)) fail('source metadata');
  if (!Array.isArray(manifest.projects) || manifest.projects.length < 1 || !/^[a-f0-9]{64}$/.test(manifest.catalogHash || '')) fail('projects or catalogHash');
  const projectIds = new Set(), versionIds = new Set();
  for (const project of manifest.projects) {
    if (!project || Object.keys(project).length !== 4 || !/^[A-Za-z0-9._-]{1,120}$/.test(project.projectId || '') || !/^[a-f0-9]{64}$/.test(project.mappingRevision || '') || projectIds.has(project.projectId) || !Array.isArray(project.versions) || project.versions.length < 1 || project.versions.length > 10000) fail('project fields');
    projectIds.add(project.projectId);
    let previousSequence = Infinity;
    const seenSequences = new Set();
    for (const version of project.versions) {
      const fields = ['id', 'sequence', 'capturedAt', 'sourceCommit', 'sourceBlobSha', 'contentSha256', 'sha256', 'directiveCount', 'bytes', 'snapshotKey'];
      if (!version || Object.keys(version).length !== fields.length || fields.some(key => !(key in version)) || !idPattern.test(version.id || '') || versionIds.has(version.id) || !Number.isInteger(version.sequence) || version.sequence < 1 || version.sequence > 99999999 || (previousSequence !== Infinity && version.sequence !== previousSequence - 1) || seenSequences.has(version.sequence) || !isoDate(version.capturedAt) || !gitSha(version.sourceCommit) || !gitSha(version.sourceBlobSha) || !/^[a-f0-9]{64}$/.test(version.contentSha256 || '') || !/^[a-f0-9]{64}$/.test(version.sha256 || '') || !Number.isInteger(version.directiveCount) || version.directiveCount < 1 || version.directiveCount > 10000 || !Number.isInteger(version.bytes) || version.bytes < 1 || !safeKey.test(version.snapshotKey || '')) fail('version fields/order');
      if (version.id !== versionIdFor(project.projectId, version.sequence, version.contentSha256) || version.snapshotKey !== `snapshots/${sha256(project.projectId).slice(0, 12)}/${version.id}.json`) fail('version identity');
      previousSequence = version.sequence; seenSequences.add(version.sequence); versionIds.add(version.id);
      if (readSnapshot) {
        const bytes = readSnapshot(version.snapshotKey);
        if (!(bytes instanceof Uint8Array) || bytes.byteLength !== version.bytes || sha256(bytes) !== version.sha256) fail(`snapshot integrity ${version.id}`);
        let ledger;
        try { ledger = parseLedgerV2(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { fail(`snapshot JSON/schema ${version.id}`); }
        if (ledger.directives.length !== version.directiveCount || contentSha256(ledger) !== version.contentSha256) fail(`snapshot content ${version.id}`);
      }
    }
    if (project.versions.at(-1).sequence !== 1 || project.versions.length !== project.versions[0].sequence) fail('version sequence history must be complete and continuous');
    if (project.latestVersionId !== project.versions[0].id) fail('latestVersionId');
  }
  if (catalogHashForV2(manifest) !== manifest.catalogHash) fail('catalogHash mismatch');
  return manifest;
}

export function projectDirectivesFromSource(ledger, mapping, sourceProjectIdField) {
  if (!(mapping instanceof Map) || mapping.size === 0) throw new Error('Approved project mapping is required; refusing v2 publication.');
  if (typeof sourceProjectIdField !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(sourceProjectIdField)) throw new Error('Approved source project ID field is required; refusing v2 publication.');
  const sourceProjectId = ledger?.[sourceProjectIdField];
  if (typeof sourceProjectId !== 'string' || !sourceProjectId.trim()) throw new Error('Missing source project_id; refusing v2 publication.');
  const internalProjectId = mapping.get(sourceProjectId);
  if (!internalProjectId || [...mapping.values()].filter(value => value === internalProjectId).length !== 1) throw new Error('Unknown or ambiguous project mapping; refusing v2 publication.');
  const projectLedger = parseLedgerV2(JSON.stringify({ directives: ledger.directives }));
  return { projectId: internalProjectId, ledger: projectLedger };
}
