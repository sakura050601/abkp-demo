import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { createLedgerV2Api, createLocalLedgerV2Provider, createLocalLedgerPreviewApi, createLocalLedgerPreviewProvider } from '../server/ledger-catalog.js';
import { directiveKindLabel, parseLedger, parseLedgerV2 } from '../shared/directives.js';
import { apply, demoUsers } from '../shared/domain.js';

const hash = value => createHash('sha256').update(value).digest('hex');
const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]`
    : value && typeof value === 'object' ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
        : JSON.stringify(value);

test('v2 parser preserves a bounded unknown kind verbatim while v1 keeps its enum', () => {
    const record = { id: 'fixture-unknown', kind: 'fictional-unmapped-kind', text: '架空の未知 kind レコード。', scope: '架空の範囲', source: 'synthetic fixture', topics: [] };
    const parsed = parseLedgerV2(JSON.stringify({ directives: [record] }));
    assert.equal(parsed.directives[0].kind, record.kind);
    assert.equal(directiveKindLabel(record.kind), '未分類 (fictional-unmapped-kind)');
    assert.equal(directiveKindLabel('__proto__'), '未分類 (__proto__)', 'prototype property names remain raw unknown kinds');
    assert.throws(() => parseLedger(JSON.stringify({ directives: [record] })), /項目が無効/);
    const maximumKind = 'x'.repeat(120);
    assert.equal(parseLedgerV2(JSON.stringify({ directives: [{ ...record, kind: maximumKind }] })).directives[0].kind, maximumKind, 'the maximum kind length is preserved verbatim');
    assert.throws(() => parseLedgerV2(JSON.stringify({ directives: [{ ...record, kind: 'x'.repeat(121) }] })), /項目が無効/, 'unknown kinds have a bounded maximum without truncation');
});

async function writeV2Fixture(root, { projectId, sourceProjectId, directiveCount = 517 }) {
    const projectKey = hash(projectId).slice(0, 12);
    const versions = [];
    for (const sequence of [2, 1]) {
        const ledger = { directives: Array.from({ length: directiveCount }, (_, index) => ({
            id: `fixture-${String(index + 1).padStart(4, '0')}`, kind: index === 0 ? 'fictional-unmapped-kind' : 'fact',
            text: `架空の${sourceProjectId}・version-${sequence}・directive-${index + 1}`,
            scope: '架空の局所プレビュー範囲', source: 'synthetic fixture', topics: ['local-v2'],
            ...(index === 0 ? sequence === 1
                ? { status: 'superseded', superseded_by: 'fixture-0002', superseded_note: '架空の後継指示に置き換わった説明。' }
                : { status: 'active' }
                : {})
        })) };
        const contentSha256 = hash(canonical(ledger));
        const id = `lv2_${projectKey}_${String(sequence).padStart(8, '0')}_${contentSha256.slice(0, 16)}`;
        const snapshotKey = `snapshots/${projectKey}/${id}.json`;
        const bytes = Buffer.from(JSON.stringify(ledger));
        await mkdir(join(root, `snapshots/${projectKey}`), { recursive: true });
        await writeFile(join(root, snapshotKey), bytes);
        versions.push({ id, sequence, capturedAt: `2026-02-0${sequence}T00:00:00.000Z`, sourceCommit: 'b'.repeat(40), sourceBlobSha: 'c'.repeat(40), contentSha256, sha256: hash(bytes), directiveCount, bytes: bytes.length, snapshotKey });
    }
    return { projectId, mappingRevision: 'd'.repeat(64), latestVersionId: versions[0].id, versions };
}

async function writeLocalPreviewFixture(root, { unknownSource = false, historicalCount = 2, latestCount = 3, sourceA = 'source-a' } = {}) {
    await mkdir(root, { recursive: true });
    const historical = { directives: [
        { id: 'fictional-history-1', kind: 'fictional-kind', text: '合成の初期記録。', scope: '架空の範囲', source: 'fixture', topics: [], local_extension: { note: 'preserve me' } },
        ...Array.from({ length: Math.max(0, historicalCount - 1) }, (_, index) => ({ id: `fictional-history-${index + 2}`, kind: 'fact', text: `合成の初期記録 ${index + 2}。`, scope: '架空の範囲', source: 'fixture', topics: [] }))
    ] };
    const latest = { directives: [
        { id: 'fictional-latest-1', kind: 'fictional-kind-long', text: '合成の最新記録。', scope: '架空の範囲', source: 'fixture', topics: [], project_id: sourceA, local_extension: 'retained' },
        { id: 'fictional-latest-2', kind: 'require', text: '別の合成記録。', scope: '架空の範囲', source: 'fixture', topics: [], project_id: unknownSource ? 'source-unknown' : 'source-b' },
        { id: 'fictional-latest-3', kind: 'fact', text: '未分类的合成记录。', scope: '架空の範囲', source: 'fixture', topics: [] },
            ...Array.from({ length: Math.max(0, latestCount - 3) }, (_, index) => ({ id: `fictional-latest-${index + 4}`, kind: 'fact', text: `合成の最新追加記録 ${index + 4}。`, scope: '架空の範囲', source: 'fixture', topics: [], project_id: index % 2 ? sourceA : 'source-b' }))
    ] };
    const snapshots = [
        { filename: 'expert_directives_historical.json', captureKind: 'historical', capturedDate: null, ledger: historical },
        { filename: 'expert_directives_20260203_01.json', captureKind: 'dated', capturedDate: '2026-02-03', ledger: latest }
    ];
    const versions = [];
    for (const snapshot of snapshots) {
        const bytes = Buffer.from(JSON.stringify(snapshot.ledger));
        await writeFile(join(root, snapshot.filename), bytes);
        const sourceProjectIds = new Set(snapshot.ledger.directives.map(record => record.project_id).filter(value => typeof value === 'string' && value));
        const unclassifiedRecordCount = snapshot.ledger.directives.filter(record => typeof record.project_id !== 'string' || !record.project_id).length;
        const version = {
            versionId: `localpv_${hash(canonical(snapshot.ledger))}`,
            filename: snapshot.filename, captureKind: snapshot.captureKind, capturedAt: null, capturedDate: snapshot.capturedDate,
            source: { sourceBlobSha: createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') },
            rawSha256: hash(bytes), contentSha256: hash(canonical(snapshot.ledger)), recordCount: snapshot.ledger.directives.length,
            sourceProjectCount: sourceProjectIds.size, unclassifiedRecordCount,
            sourceFiles: [{ filename: snapshot.filename, rawSha256: hash(bytes), sourceBlobSha: createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') }]
        };
        versions.push(version);
    }
    const catalog = { schemaVersion: 1, format: 'abkp-local-preview-catalog', initializedAt: '2026-02-04T00:00:00.000Z',
        source: { repository: 'abist-co-ltd/catia-agent-pipeline', path: 'resources/expert_directives.json', ref: 'main', acquisitionMode: 'existing-local-snapshots' },
        latestVersionId: versions[1].versionId, versions };
    catalog.catalogHash = hash(canonical(catalog));
    const catalogDir = join(root, '.local-preview');
    await mkdir(catalogDir, { recursive: true });
    const catalogPath = join(catalogDir, 'catalog.json');
    await writeFile(catalogPath, JSON.stringify(catalog));
    return { catalogPath, snapshotsDirectory: root, versions };
}

test('local v2 provider requires explicit source mapping, permits approved sources to share an internal project, and isolates reads', async t => {
    assert.throws(() => createLocalLedgerV2Provider({ directory: '/synthetic/only', sourceToInternalProject: [] }), /mapping/i);
    assert.throws(() => createLocalLedgerV2Provider({ directory: '/synthetic/only', sourceToInternalProject: [
        { sourceProjectId: 'source-a', internalProjectId: 'internal-a' },
        { sourceProjectId: 'source-a', internalProjectId: 'internal-b' }
    ] }), /duplicate source/i);

    const directory = await mkdtemp(join(tmpdir(), 'ledger-v2-local-provider-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const projectA = await writeV2Fixture(directory, { projectId: 'internal-a', sourceProjectId: 'source-a' });
    const projectB = await writeV2Fixture(directory, { projectId: 'internal-b', sourceProjectId: 'source-c', directiveCount: 2 });
    const manifest = {
        schemaVersion: 2, catalogHash: '0'.repeat(64),
        source: { repository: 'abist-co-ltd/catia-agent-pipeline', path: 'resources/expert_directives.json', ref: 'synthetic-fixture', commitSha: 'b'.repeat(40), blobSha: 'c'.repeat(40), fetchedAt: '2026-02-03T00:00:00.000Z' },
        projects: [projectA, projectB]
    };
    const manifestWithoutHash = { ...manifest };
    delete manifestWithoutHash.catalogHash;
    manifest.catalogHash = hash(canonical(manifestWithoutHash));
    const indexBytes = Buffer.from(JSON.stringify(manifest));
    await writeFile(join(directory, 'index.json'), indexBytes);
    const mappings = [
        { sourceProjectId: 'source-a', internalProjectId: 'internal-a' },
        { sourceProjectId: 'source-b', internalProjectId: 'internal-a' },
        { sourceProjectId: 'source-c', internalProjectId: 'internal-b' }
    ];
    const provider = createLocalLedgerV2Provider({ directory, sourceToInternalProject: mappings });
    const api = createLedgerV2Api({ provider, now: () => '2026-02-04T00:00:00.000Z', id: (() => { let id = 0; return () => `workspace-local-${++id}`; })() });

    const listingA = await api.list('internal-a', { limit: 100 });
    assert.equal(listingA.latestVersionId, projectA.latestVersionId, 'latest original is from the explicitly mapped project');
    assert.equal(listingA.versions.length, 2);
    assert.deepEqual(listingA.authorizedSourceProjectIds, ['source-a', 'source-b']);
    const unclassifiedHistory = await api.get('internal-a', projectA.latestVersionId, { limit: 1 });
    assert.equal(unclassifiedHistory.directives[0].sourceProjectId, null, 'missing sidecar/source projection remains unclassified instead of guessing');
    assert.equal(unclassifiedHistory.directives[0].sourceProjectAttribution, 'unclassified');
    assert.deepEqual(await api.list('unmapped-project'), { schemaVersion: 2, latestVersionId: null, versions: [], nextCursor: null });
    assert.notEqual((await api.list('internal-b')).versions[0].id, listingA.versions[0].id, 'a request for another internal project gets only its own history');
    await assert.rejects(api.get('internal-b', projectA.latestVersionId), { status: 404 });

    const oldVersion = projectA.versions[1];
    const oldSnapshotBytes = await readFile(join(directory, oldVersion.snapshotKey));
    const received = [];
    let page = await api.get('internal-a', oldVersion.id, { limit: 200 });
    received.push(...page.directives);
    while (page.nextCursor) {
        page = await api.get('internal-a', oldVersion.id, { limit: 200, cursor: page.nextCursor });
        received.push(...page.directives);
    }
    assert.equal(received.length, 517, 'v2 pagination returns every synthetic historical record');
    assert.equal(new Set(received.map(record => record.id)).size, 517);
    assert.match(received[0].text, /version-1/);
    assert.equal(received[0].kind, 'fictional-unmapped-kind', 'detail API preserves the raw unknown kind');
    assert.deepEqual({ status: received[0].status, superseded_by: received[0].superseded_by, superseded_note: received[0].superseded_note }, { status: 'superseded', superseded_by: 'fixture-0002', superseded_note: '架空の後継指示に置き換わった説明。' });
    assert.throws(() => parseLedger(JSON.stringify({ directives: received })), /500/ , 'the v1 500-record limit remains in place');
    assert.throws(() => parseLedger(JSON.stringify({ directives: [received[0]] })), /項目が無効/, 'v1 record parsing stays strict and unchanged');
    assert.throws(() => parseLedgerV2(JSON.stringify({ directives: [{ ...received[0], project_id: 'source-a' }] })), /項目が無効/, 'source project IDs are removed by the partitioning step before v2 storage');
    assert.throws(() => parseLedgerV2(JSON.stringify({ directives: [{ ...received[0], superseded_note: 'x'.repeat(2001) }] })), /項目が無効/, 'optional source attributes remain bounded');
    const diff = await api.diff('internal-a', oldVersion.id, projectA.latestVersionId);
    assert.deepEqual(diff.modified[0].attributes.map(attribute => attribute.name), ['status', 'superseded_by', 'superseded_note']);

    const state = { raw: [], cards: [], cores: [{ id: 'approved-core', approvedAt: '2025-01-01T00:00:00.000Z' }], events: [{ id: 'approved-event', type: 'approved' }], ledgerBaseline: { versionId: 'legacy-v1' } };
    const preserved = structuredClone(state);
    const actor = { id: 'local-preview-user', role: 'designer' };
    const first = await api.createWorkspace({ projectId: 'internal-a', actor, state, sourceVersionId: oldVersion.id, confirm: true, idempotencyKey: 'local-confirm-version-1' });
    const second = await api.createWorkspace({ projectId: 'internal-a', actor, state, sourceVersionId: projectA.latestVersionId, confirm: true, idempotencyKey: 'local-confirm-version-2' });
    assert.notEqual(first.workspaceId, second.workspaceId, 'historical and latest source versions have separate workspaces');
    const workspace = await api.getWorkspace({ projectId: 'internal-a', state, sourceVersionId: oldVersion.id });
    assert.equal(workspace.entries[0].directive.superseded_note, '架空の後継指示に置き換わった説明。', 'workspace copies retain bounded source attributes');
    await api.saveWorkspaceCorrection({ projectId: 'internal-a', actor, state, workspaceId: workspace.id, directiveId: 'fixture-0001', correction: { text: '仅属于历史版本工作副本的架空修正。', scope: '架空范围', keywords: ['synthetic'], reason: '版本隔离测试' } });
    assert.equal((await api.getWorkspace({ projectId: 'internal-a', state, sourceVersionId: projectA.latestVersionId })).entries[0].pendingCorrection, undefined);
    assert.deepEqual({ raw: state.raw, cards: state.cards, cores: state.cores, events: state.events, ledgerBaseline: state.ledgerBaseline }, { raw: preserved.raw, cards: preserved.cards, cores: preserved.cores, events: preserved.events, ledgerBaseline: preserved.ledgerBaseline });
    assert.deepEqual(await readFile(join(directory, oldVersion.snapshotKey)), oldSnapshotBytes, 'a saved correction does not rewrite the local immutable snapshot');
});

test('local preview catalog adapter preserves complete records, safe historical labels, and explicit source isolation', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'ledger-local-preview-adapter-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const fixture = await writeLocalPreviewFixture(directory);
    const mapping = [
        { sourceProjectId: 'source-a', internalProjectId: 'internal-local' },
        { sourceProjectId: 'source-b', internalProjectId: 'internal-local' }
    ];
    const provider = createLocalLedgerPreviewProvider({ ...fixture, internalProjectId: 'internal-local', sourceToInternalProject: mapping });
    const api = createLocalLedgerPreviewApi({ provider });
    const listing = await api.list('internal-local', { limit: 1 });
    assert.equal(listing.ready, true);
    assert.equal(listing.versions[0].label, '初期データ（2件）');
    assert.equal(listing.versions[0].capturedAt, null);
    assert.ok(listing.nextCursor);
    const latestPage = await api.list('internal-local', { limit: 1, cursor: listing.nextCursor });
    assert.equal(latestPage.versions[0].label, '2026-02-03（3件）');
    assert.equal(latestPage.latestVersionId, fixture.versions[1].versionId);
    assert.deepEqual(latestPage.versions[0].sourceProjectIds, ['source-a', 'source-b']);

    const historical = await api.get('internal-local', fixture.versions[0].versionId, { limit: 1 });
    assert.equal(historical.directives.length, 1);
    assert.equal(historical.directives[0].sourceProjectId, null);
    assert.equal(historical.directives[0].sourceProjectAttribution, 'unclassified');
    assert.equal(historical.directives[0].kind, 'fictional-kind');
    assert.deepEqual(historical.directives[0].local_extension, { note: 'preserve me' });
    const filtered = await api.get('internal-local', fixture.versions[1].versionId, { sourceProjectId: 'source-a', limit: 1 });
    assert.equal(filtered.directives[0].sourceProjectId, 'source-a');
    assert.equal(filtered.directives[0].sourceProjectAttribution, 'source');
    assert.equal(filtered.directives[0].local_extension, 'retained');
    await assert.rejects(api.get('internal-local', fixture.versions[1].versionId, { sourceProjectId: 'source-unknown' }), { status: 404 });
    assert.equal((await api.list('another-internal-project')).ready, false);
});

test('local preview correction workspaces are lazy, record scoped, and enter the existing approval task', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'ledger-local-correction-scope-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const fixture = await writeLocalPreviewFixture(directory);
    const baseProvider = createLocalLedgerPreviewProvider({ ...fixture, internalProjectId: 'internal-local', sourceToInternalProject: [
        { sourceProjectId: 'source-a', internalProjectId: 'internal-local' },
        { sourceProjectId: 'source-b', internalProjectId: 'internal-local' }
    ] });
    const versionId = fixture.versions[1].versionId;
    const alternateVersionId = `localpv_${'f'.repeat(64)}`;
    const duplicateVersion = await baseProvider.getVersion('internal-local', versionId);
    const provider = { ...baseProvider, async getVersion(projectId, requestedVersionId) {
        if (requestedVersionId === alternateVersionId) return { ...duplicateVersion, version: { ...duplicateVersion.version, id: alternateVersionId } };
        return baseProvider.getVersion(projectId, requestedVersionId);
    } };
    let nextWorkspace = 0;
    const api = createLocalLedgerPreviewApi({ provider, now: () => '2026-02-05T01:02:03.000Z', id: () => `workspace-fictional-entry-${++nextWorkspace}` });
    const actor = demoUsers[0];
    const state = { raw: [], cards: [], cores: [{ id: 'fixture-core', snapshot: { exact: true } }], events: [{ id: 'fixture-history', action: 'synthetic prior event' }] };
    const prior = structuredClone({ raw: state.raw, cores: state.cores, events: state.events });
    await assert.rejects(api.createWorkspace({ projectId: 'internal-local', actor, state, sourceVersionId: versionId, sourceProjectId: 'source-a', directiveId: 'fictional-latest-1', confirm: false, idempotencyKey: 'confirm-fixture-v1' }), { status: 400 });
    await assert.rejects(api.createWorkspace({ projectId: 'internal-local', actor, state, sourceVersionId: versionId, sourceProjectId: 'source-unknown', directiveId: 'fictional-latest-1', confirm: true, idempotencyKey: 'confirm-fixture-v2' }), { status: 404 });
    await assert.rejects(api.createWorkspace({ projectId: 'internal-local', actor: demoUsers.find(user => user.role === 'it'), state, sourceVersionId: versionId, sourceProjectId: 'source-a', directiveId: 'fictional-latest-1', confirm: true, idempotencyKey: 'confirm-fixture-v3' }), { status: 403 });

    const created = await api.createWorkspace({ projectId: 'internal-local', actor, state, sourceVersionId: versionId, sourceProjectId: 'source-a', directiveId: 'fictional-latest-1', confirm: true, idempotencyKey: 'confirm-fixture-v4' });
    const reused = await api.createWorkspace({ projectId: 'internal-local', actor, state, sourceVersionId: versionId, sourceProjectId: 'source-a', directiveId: 'fictional-latest-1', confirm: true, idempotencyKey: 'confirm-fixture-v5' });
    const otherRecord = await api.createWorkspace({ projectId: 'internal-local', actor, state, sourceVersionId: versionId, sourceProjectId: 'source-b', directiveId: 'fictional-latest-2', confirm: true, idempotencyKey: 'confirm-fixture-v6' });
    const otherVersion = await api.createWorkspace({ projectId: 'internal-local', actor, state, sourceVersionId: alternateVersionId, sourceProjectId: 'source-a', directiveId: 'fictional-latest-1', confirm: true, idempotencyKey: 'confirm-fixture-v7' });
    assert.equal(created.workspaceId, reused.workspaceId, 'the full internal/source/version/directive scope reuses its confirmed workspace');
    assert.notEqual(created.workspaceId, otherRecord.workspaceId, 'another source record in the same version has an independent workspace');
    assert.notEqual(created.workspaceId, otherVersion.workspaceId, 'the same source record in another version has an independent workspace');
    const validWorkspaceScope = { projectId: 'internal-local', state, sourceVersionId: versionId, sourceProjectId: 'source-a', directiveId: 'fictional-latest-1' };
    for (const field of ['sourceVersionId', 'sourceProjectId', 'directiveId']) {
        const incompleteScope = { ...validWorkspaceScope };
        delete incompleteScope[field];
        await assert.rejects(api.getWorkspace(incompleteScope), { status: 400 }, `missing ${field} must fail closed`);
    }
    for (const [field, value] of [['sourceVersionId', 'localpv_invalid'], ['sourceProjectId', 'source project'], ['directiveId', 'fictional/latest-1']]) {
        await assert.rejects(api.getWorkspace({ ...validWorkspaceScope, [field]: value }), { status: 400 }, `malformed ${field} must fail closed`);
    }
    assert.equal((await api.getWorkspace(validWorkspaceScope)).id, created.workspaceId, 'the complete valid tuple resolves only its matching workspace');
    assert.equal((await api.getWorkspace({ projectId: 'internal-local', state, sourceVersionId: alternateVersionId, sourceProjectId: 'source-a', directiveId: 'fictional-latest-1' })).id, otherVersion.workspaceId, 'workspace history lookup is scoped to its exact version');
    const workspace = await api.getWorkspace({ projectId: 'internal-local', state, sourceVersionId: versionId, sourceProjectId: 'source-a', directiveId: 'fictional-latest-1' });
    assert.equal(workspace.entries.length, 1, 'opening one correction entry copies only that immutable record');
    const snapshotPath = join(fixture.snapshotsDirectory, 'expert_directives_20260203_01.json');
    const sourceBytes = await readFile(snapshotPath);
    const correction = { text: '架空の候補本文を確認する。', scope: '架空の候補範囲', keywords: ['fixture-candidate'], reason: '合成テストの理由' };
    const saved = await api.saveWorkspaceCorrection({ projectId: 'internal-local', actor, state, workspaceId: workspace.id, directiveId: 'fictional-latest-1', correction });
    const entry = (await api.getWorkspace({ projectId: 'internal-local', state, sourceVersionId: versionId, sourceProjectId: 'source-a', directiveId: 'fictional-latest-1' })).entries[0];
    assert.equal(entry.directive.text, '合成の最新記録。', 'the original remains stored separately from its candidate');
    assert.equal(entry.pendingCorrection.directive.text, correction.text);
    assert.equal(entry.pendingCorrection.reason, correction.reason);
    assert.equal(entry.pendingCorrection.operatorId, actor.id);
    assert.equal(entry.pendingCorrection.createdAt, '2026-02-05T01:02:03.000Z');
    assert.equal(saved.cardId, entry.approvalCardId);
    const approvalCard = state.cards.find(card => card.id === saved.cardId);
    assert.equal(approvalCard.pendingCorrection.directive.text, correction.text, 'the saved candidate is represented in the existing approval card state machine');
    assert.equal(state.raw.find(raw => raw.id === approvalCard.rawId).source.ledgerVersionId, versionId, 'the approval card references a private working copy with version scope');
    const route = [
        { type: 'review', label: '内容確認', assignees: ['reviewer'] },
        { type: 'review', label: '再確認', assignees: ['manager'] },
        { type: 'final', label: '最終入庫', assignees: ['reviewer', 'senior'] }
    ];
    apply(state, actor, demoUsers, 'submit', { id: approvalCard.id, version: approvalCard.version, route });
    assert.equal(approvalCard.status, 'review');
    assert.ok(state.events.some(event => event.target === approvalCard.id && event.action === '承認申請'));
    assert.deepEqual({ raw: state.raw.filter(raw => raw.id !== approvalCard.rawId), cores: state.cores, events: state.events.filter(event => event.id === 'fixture-history') }, prior, 'prior raw, approved core, and operation history remain unchanged');
    assert.deepEqual(await readFile(snapshotPath), sourceBytes, 'correction and approval entry leave the immutable snapshot bytes unchanged');
});

test('local preview source mappings preserve bounded punctuation source IDs while rejecting malformed values', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'ledger-local-preview-source-id-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const fixture = await writeLocalPreviewFixture(directory, { sourceA: 'source/a' });
    const provider = createLocalLedgerPreviewProvider({ ...fixture, internalProjectId: 'internal-local', sourceToInternalProject: [
        { sourceProjectId: 'source/a', internalProjectId: 'internal-local' },
        { sourceProjectId: 'source-b', internalProjectId: 'internal-local' }
    ] });
    const api = createLocalLedgerPreviewApi({ provider });
    const detail = await api.get('internal-local', fixture.versions[1].versionId, { sourceProjectId: 'source/a' });
    assert.equal(detail.directives[0].sourceProjectId, 'source/a', 'the exact source identifier is preserved through classification');
    assert.deepEqual((await api.list('internal-local')).authorizedSourceProjectIds, ['source-b', 'source/a']);
    assert.throws(() => createLocalLedgerPreviewProvider({ ...fixture, internalProjectId: 'internal/local', sourceToInternalProject: [
        { sourceProjectId: 'source/a', internalProjectId: 'internal/local' }
    ] }), /mapping/i, 'internal project IDs keep the stricter legacy validator');
    for (const sourceProjectId of ['', ' source/a', 'source/a ', 'source/a\n', 'é-source', `x${'a'.repeat(200)}`]) {
        assert.throws(() => createLocalLedgerPreviewProvider({ ...fixture, internalProjectId: 'internal-local', sourceToInternalProject: [
            { sourceProjectId, internalProjectId: 'internal-local' }
        ] }), /mapping/i, `invalid source mapping ${JSON.stringify(sourceProjectId)} is rejected`);
    }
});

test('local preview catalog adapter rejects an unmapped snapshot source without partial records', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'ledger-local-preview-unknown-source-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const fixture = await writeLocalPreviewFixture(directory, { unknownSource: true });
    const provider = createLocalLedgerPreviewProvider({ ...fixture, internalProjectId: 'internal-local', sourceToInternalProject: [
        { sourceProjectId: 'source-a', internalProjectId: 'internal-local' },
        { sourceProjectId: 'source-b', internalProjectId: 'internal-local' }
    ] });
    await assert.rejects(provider.getVersion('internal-local', fixture.versions[1].versionId), /unmapped source project/);
});

test('local preview catalog adapter paginates complete synthetic historical and latest snapshots at 405 and 517 records', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'ledger-local-preview-capacity-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const fixture = await writeLocalPreviewFixture(directory, { historicalCount: 405, latestCount: 517 });
    const provider = createLocalLedgerPreviewProvider({ ...fixture, internalProjectId: 'internal-local', sourceToInternalProject: [
        { sourceProjectId: 'source-a', internalProjectId: 'internal-local' },
        { sourceProjectId: 'source-b', internalProjectId: 'internal-local' }
    ] });
    const api = createLocalLedgerPreviewApi({ provider });
    const list = await api.list('internal-local', { limit: 10 });
    assert.deepEqual(list.versions.map(version => version.directiveCount), [405, 517]);
    for (const version of list.versions) {
        const records = [];
        let page = await api.get('internal-local', version.id, { limit: 200 });
        records.push(...page.directives);
        while (page.nextCursor) {
            page = await api.get('internal-local', version.id, { limit: 200, cursor: page.nextCursor });
            records.push(...page.directives);
        }
        assert.equal(records.length, version.directiveCount);
        assert.equal(new Set(records.map(record => record.id)).size, version.directiveCount);
    }
});

test('opt-in development server binds the authenticated local project to its configured mapping', { timeout: 30000 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'ledger-v2-local-http-'));
    const catalogDir = join(directory, 'catalog'), stateDir = join(directory, 'state');
    t.after(() => rm(directory, { recursive: true, force: true }));
    const project = await writeV2Fixture(catalogDir, { projectId: 'internal-local', sourceProjectId: 'source-local', directiveCount: 517 });
    const manifest = {
        schemaVersion: 2, catalogHash: '0'.repeat(64),
        source: { repository: 'abist-co-ltd/catia-agent-pipeline', path: 'resources/expert_directives.json', ref: 'synthetic-fixture', commitSha: 'b'.repeat(40), blobSha: 'c'.repeat(40), fetchedAt: '2026-02-03T00:00:00.000Z' },
        projects: [project]
    };
    const withoutHash = { ...manifest }; delete withoutHash.catalogHash;
    manifest.catalogHash = hash(canonical(withoutHash));
    await writeFile(join(catalogDir, 'index.json'), JSON.stringify(manifest));
    await mkdir(stateDir, { recursive: true });
    const probe = createServer();
    await new Promise((resolve, reject) => { probe.once('error', reject); probe.listen(0, '127.0.0.1', resolve); });
    const port = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
    const origin = `http://127.0.0.1:${port}`;
    const serverEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(SUPABASE_|TEAMS_|SMTP2GO_|EMAIL_CODE_|MAIL_|AGENT_|LEDGER_|AWS_|VITE_|AUTH_|WEBAUTHN_)/.test(key)));
    Object.assign(serverEnv, {
        NODE_ENV: 'development', DEMO_MODE: 'true', DEMO_AUTH_BYPASS: 'false', DEMO_PASSWORD: 'synthetic-password',
        ABKP_LOCAL_V2_PREVIEW: 'true', ABKP_BIND_HOST: '127.0.0.1', DEMO_PROJECT_ID: 'internal-local',
        DATA_DIR: stateDir, LEDGER_V2_DATA_DIR: catalogDir,
        LEDGER_V2_PROJECT_MAP: JSON.stringify([{ sourceProjectId: 'source-local', internalProjectId: 'internal-local' }]),
        PORT: String(port), CLIENT_ORIGIN: origin
    });
    const child = spawn(process.execPath, ['server/index.js'], { env: serverEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let logs = '';
    child.stdout.on('data', bytes => { logs += bytes; });
    child.stderr.on('data', bytes => { logs += bytes; });
    t.after(async () => { child.kill(); if (child.exitCode === null) await new Promise(resolve => child.once('exit', resolve)); });
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt++) {
        try { if ((await fetch(`${origin}/api/health`)).ok) { ready = true; break; } } catch {}
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(ready, true, `local v2 preview did not start: ${logs}`);
    const login = await fetch(`${origin}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userId: 'author', password: 'synthetic-password' }) });
    assert.equal(login.status, 200);
    const token = (await login.json()).token;
    const legacy = await fetch(`${origin}/api/ledger-versions`, { headers: { Authorization: `Bearer ${token}` } });
    assert.deepEqual(await legacy.json(), { ready: false, latestVersionId: null, versions: [] }, 'local v2 preview does not discover a repository v1 catalog');
    const listing = await fetch(`${origin}/api/v2/ledger-versions?limit=1&projectId=internal-b`, { headers: { Authorization: `Bearer ${token}` } });
    const page = await listing.json();
    assert.equal(listing.status, 200);
    assert.equal(page.latestVersionId, project.latestVersionId, 'query strings cannot switch the server-authenticated project');
    assert.equal(page.versions[0].id, project.latestVersionId);
    assert.equal(page.versions.length, 1);
    assert.equal(page.nextCursor !== null, true);
    assert.equal(logs.includes('API ready:'), true);
});

test('opt-in localhost catalog adapter serves the complete synthetic local preview without exposing v1 or v2 catalogs', { timeout: 30000 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'ledger-local-preview-http-'));
    const stateDir = join(directory, 'app-state');
    t.after(() => rm(directory, { recursive: true, force: true }));
    const fixture = await writeLocalPreviewFixture(join(directory, 'source-snapshots'));
    await mkdir(stateDir, { recursive: true });
    const probe = createServer();
    await new Promise((resolve, reject) => { probe.once('error', reject); probe.listen(0, '127.0.0.1', resolve); });
    const port = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
    const origin = `http://127.0.0.1:${port}`;
    const serverEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(SUPABASE_|TEAMS_|SMTP2GO_|EMAIL_CODE_|MAIL_|AGENT_|LEDGER_|AWS_|VITE_|AUTH_|WEBAUTHN_)/.test(key)));
    Object.assign(serverEnv, {
        NODE_ENV: 'development', DEMO_MODE: 'true', DEMO_AUTH_BYPASS: 'false', DEMO_PASSWORD: 'synthetic-password',
        ABKP_LOCAL_LEDGER_PREVIEW: 'true', ABKP_BIND_HOST: '127.0.0.1', DEMO_PROJECT_ID: 'internal-local',
        DATA_DIR: stateDir, LEDGER_LOCAL_PREVIEW_CATALOG: fixture.catalogPath, LEDGER_LOCAL_PREVIEW_SNAPSHOTS_DIR: fixture.snapshotsDirectory,
        LEDGER_LOCAL_PREVIEW_PROJECT_MAP: JSON.stringify([
            { sourceProjectId: 'source-a', internalProjectId: 'internal-local' },
            { sourceProjectId: 'source-b', internalProjectId: 'internal-local' }
        ]),
        PORT: String(port), CLIENT_ORIGIN: origin
    });
    const child = spawn(process.execPath, ['server/index.js'], { env: serverEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let logs = '';
    child.stdout.on('data', bytes => { logs += bytes; });
    child.stderr.on('data', bytes => { logs += bytes; });
    t.after(async () => { child.kill(); if (child.exitCode === null) await new Promise(resolve => child.once('exit', resolve)); });
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt++) {
        try { if ((await fetch(`${origin}/api/health`)).ok) { ready = true; break; } } catch {}
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(ready, true, `local preview server did not start: ${logs}`);
    const login = await fetch(`${origin}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userId: 'author', password: 'synthetic-password' }) });
    assert.equal(login.status, 200);
    const token = (await login.json()).token, headers = { Authorization: `Bearer ${token}` };
    assert.deepEqual(await (await fetch(`${origin}/api/ledger-versions`, { headers })).json(), { ready: false, latestVersionId: null, versions: [] });
    assert.deepEqual(await (await fetch(`${origin}/api/v2/ledger-versions`, { headers })).json(), { schemaVersion: 2, latestVersionId: null, versions: [], nextCursor: null });
    const listing = await fetch(`${origin}/api/local-preview/ledger-versions?limit=1&projectId=other-project`, { headers });
    const firstPage = await listing.json();
    assert.equal(listing.status, 200);
    assert.equal(firstPage.versions[0].label, '初期データ（2件）');
    assert.equal(firstPage.versions[0].capturedAt, null);
    assert.ok(firstPage.nextCursor);
    const latestPageResponse = await fetch(`${origin}/api/local-preview/ledger-versions?limit=1&cursor=${encodeURIComponent(firstPage.nextCursor)}`, { headers });
    const latestPage = await latestPageResponse.json();
    assert.equal(latestPage.versions[0].label, '2026-02-03（3件）');
    const latestId = latestPage.versions[0].id;
    const sourceDetail = await fetch(`${origin}/api/local-preview/ledger-versions/${latestId}?sourceProjectId=source-a`, { headers });
    const sourceResult = await sourceDetail.json();
    assert.equal(sourceDetail.status, 200);
    assert.equal(sourceResult.directives.length, 1);
    assert.equal(sourceResult.directives[0].sourceProjectAttribution, 'source');
    assert.equal(sourceResult.directives[0].local_extension, 'retained');
    const unmappedSource = await fetch(`${origin}/api/local-preview/ledger-versions/${latestId}?sourceProjectId=source-unknown`, { headers });
    assert.equal(unmappedSource.status, 404, 'unknown source classification remains fail-closed at the authenticated API');
    const snapshotBefore = await readFile(join(fixture.snapshotsDirectory, 'expert_directives_20260203_01.json'));
    const createWorkspace = async (sourceVersionId, sourceProjectId, directiveId) => {
        const response = await fetch(`${origin}/api/local-preview/ledger-workspaces?projectId=attacker-selected-project`, {
            method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
            body: JSON.stringify({ sourceVersionId, sourceProjectId, directiveId, confirm: true, idempotencyKey: `confirm-${sourceVersionId}-${directiveId}` })
        });
        assert.equal(response.status, 200);
        return response.json();
    };
    const latestWorkspace = await createWorkspace(latestId, 'source-a', 'fictional-latest-1');
    assert.equal((await createWorkspace(latestId, 'source-a', 'fictional-latest-1')).workspaceId, latestWorkspace.workspaceId, 'workspace creation is idempotent by the full authenticated record scope');
    const otherRecordWorkspace = await createWorkspace(latestId, 'source-b', 'fictional-latest-2');
    assert.notEqual(latestWorkspace.workspaceId, otherRecordWorkspace.workspaceId, 'records in one version receive separate workspaces');
    const latestPath = `/api/local-preview/ledger-workspaces?sourceVersionId=${encodeURIComponent(latestId)}&sourceProjectId=source-a&directiveId=fictional-latest-1`;
    const latestResult = await (await fetch(`${origin}${latestPath}`, { headers })).json();
    assert.equal(latestResult.workspace.entries.length, 1);
    const workspaceQuery = new URLSearchParams({ sourceVersionId: latestId, sourceProjectId: 'source-a', directiveId: 'fictional-latest-1' });
    for (const field of ['sourceVersionId', 'sourceProjectId', 'directiveId']) {
        const incompleteQuery = new URLSearchParams(workspaceQuery);
        incompleteQuery.delete(field);
        const response = await fetch(`${origin}/api/local-preview/ledger-workspaces?${incompleteQuery}`, { headers });
        assert.equal(response.status, 400, `GET rejects missing ${field}`);
    }
    for (const [field, value] of [['sourceVersionId', 'localpv_invalid'], ['sourceProjectId', 'source project'], ['directiveId', 'fictional/latest-1']]) {
        const malformedQuery = new URLSearchParams(workspaceQuery);
        malformedQuery.set(field, value);
        const response = await fetch(`${origin}/api/local-preview/ledger-workspaces?${malformedQuery}`, { headers });
        assert.equal(response.status, 400, `GET rejects malformed ${field}`);
    }
    assert.equal(latestResult.workspace.id, latestWorkspace.workspaceId, 'GET with the exact full tuple resolves only its workspace');
    const latestEntry = latestResult.workspace.entries[0];
    const savedCorrection = await fetch(`${origin}/api/local-preview/ledger-workspaces/${encodeURIComponent(latestWorkspace.workspaceId)}/entries/${encodeURIComponent(latestEntry.directiveId)}`, {
        method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '仅合成版本工作区中的虚构修正。', scope: '虚构范围', keywords: ['synthetic'], reason: '验证来源记录隔离' })
    });
    assert.equal(savedCorrection.status, 200);
    const itLogin = await fetch(`${origin}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userId: 'it', password: 'synthetic-password' }) });
    const itToken = (await itLogin.json()).token;
    const deniedCorrection = await fetch(`${origin}/api/local-preview/ledger-workspaces/${encodeURIComponent(latestWorkspace.workspaceId)}/entries/fictional-latest-1`, {
        method: 'PUT', headers: { Authorization: `Bearer ${itToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '不得保存的架空修正。', scope: '虚构范围', reason: '权限检查' })
    });
    assert.equal(deniedCorrection.status, 403, 'the existing correction role check still excludes IT');
    const latestState = await (await fetch(`${origin}${latestPath}`, { headers })).json();
    const otherRecordState = await (await fetch(`${origin}/api/local-preview/ledger-workspaces?sourceVersionId=${encodeURIComponent(latestId)}&sourceProjectId=source-b&directiveId=fictional-latest-2`, { headers })).json();
    assert.equal(latestState.workspace.entries[0].pendingCorrection.directive.text, '仅合成版本工作区中的虚构修正。');
    assert.equal(otherRecordState.workspace.entries[0].pendingCorrection, undefined, 'another record in the same version does not inherit the correction');
    const missingProjectWorkspace = await fetch(`${origin}${latestPath}&projectId=unmapped-project`, { headers });
    assert.equal((await missingProjectWorkspace.json()).workspace.projectId, 'internal-local', 'request parameters cannot switch the authenticated internal project');
    assert.deepEqual(await readFile(join(fixture.snapshotsDirectory, 'expert_directives_20260203_01.json')), snapshotBefore, 'saving a correction leaves the original snapshot bytes unchanged');
    assert.equal(logs.includes('API ready:'), true);
});
