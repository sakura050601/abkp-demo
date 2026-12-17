import test from 'node:test';
import assert from 'node:assert/strict';
import { createLedgerV2Api, createMockLedgerV2Provider } from '../server/ledger-catalog.js';

test('v2 correction saves only inside the confirmed source-version workspace', async () => {
    const projectId = 'fictional-project-a';
    const provider = createMockLedgerV2Provider({ projectId });
    const api = createLedgerV2Api({ provider, now: () => '2026-02-01T00:00:00.000Z', id: (() => { let n = 0; return () => `workspace-fictional-${++n}`; })() });
    const versions = (await api.list(projectId)).versions;
    const actor = { id: 'fictional-designer', role: 'designer' };
    const state = { raw: [{ id: 'legacy-raw', text: 'immutable' }], cards: [{ id: 'legacy-card', status: 'core' }], cores: [{ id: 'approved-core', snapshot: { exact: true }, approvers: ['a', 'b'], approvedAt: '2025-01-01T00:00:00.000Z' }], events: [{ id: 'approved-event', action: 'final approval', time: '2025-01-01T00:00:00.000Z' }], ledgerBaseline: { versionId: 'legacy-v1', sha256: '9'.repeat(64) } };
    const originalApprovalHistory = structuredClone({ raw: state.raw, cards: state.cards, cores: state.cores, events: state.events, ledgerBaseline: state.ledgerBaseline });
    const originals = await Promise.all(versions.map(version => provider.getVersion(projectId, version.id)));
    const workspaces = [];
    for (const [index, version] of versions.entries()) {
        const result = await api.createWorkspace({ projectId, actor, state, sourceVersionId: version.id, confirm: true, idempotencyKey: `fixture-confirm-${index + 1}` });
        workspaces.push(result);
    }
    const same = await api.createWorkspace({ projectId, actor, state, sourceVersionId: versions[0].id, confirm: true, idempotencyKey: 'fixture-confirm-repeat' });
    assert.equal(same.workspaceId, workspaces[0].workspaceId, 'confirmation is idempotent by project and source version');
    assert.notEqual(workspaces[0].workspaceId, workspaces[1].workspaceId, 'different source versions have independent workspaces');

    const workspace = await api.getWorkspace({ projectId, state, sourceVersionId: versions[0].id });
    assert.equal(workspace.entries.length, originals[0].directives.length);
    const entry = workspace.entries[0];
    const saved = await api.saveWorkspaceCorrection({ projectId, actor, state, workspaceId: workspace.id, directiveId: entry.directiveId, correction: { text: '架空の作業コピー修正文。', scope: '架空の限定範囲', keywords: ['fixture', 'correction'], reason: '合成テストでの修正理由' } });
    assert.equal(saved.pendingCorrection.directive.text, '架空の作業コピー修正文。');
    const after = await api.getWorkspace({ projectId, state, sourceVersionId: versions[0].id });
    assert.equal(after.entries[0].directive.text, originals[0].directives[0].text, 'the copied original record remains intact');
    assert.equal(after.entries[0].pendingCorrection.directive.text, '架空の作業コピー修正文。');
    assert.equal((await api.getWorkspace({ projectId, state, sourceVersionId: versions[1].id })).entries[0].pendingCorrection, undefined, 'the other source workspace is unaffected');
    assert.deepEqual(await Promise.all(versions.map(version => provider.getVersion(projectId, version.id))), originals, 'both immutable provider snapshots remain field-for-field unchanged');
    assert.deepEqual({ raw: state.raw, cards: state.cards, cores: state.cores, events: state.events, ledgerBaseline: state.ledgerBaseline }, originalApprovalHistory, 'pre-existing raw, cards, cores, baseline, and approval events stay field-for-field unchanged');
    assert.equal(await api.getWorkspace({ projectId: 'unmapped-project', state, sourceVersionId: versions[0].id }), null, 'an unmapped project cannot see a workspace');
    await assert.rejects(api.saveWorkspaceCorrection({ projectId: 'unmapped-project', actor, state, workspaceId: workspace.id, directiveId: entry.directiveId, correction: { text: 'x', scope: 'x', reason: 'x' } }), { status: 404 });
    await assert.rejects(api.saveWorkspaceCorrection({ projectId, actor: { id: 'fixture-it', role: 'it' }, state, workspaceId: workspace.id, directiveId: entry.directiveId, correction: { text: '修正', scope: '範囲', reason: '理由' } }), { status: 403 });
});
