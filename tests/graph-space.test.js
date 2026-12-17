import test from "node:test";
import assert from "node:assert/strict";
import {
  buildKnowledgeGraph,
  projectGraph,
} from "../client/src/knowledgeGraphModel.js";
import {
  layoutSpace,
  focusSpace,
  projectSpace,
  rotatePoint,
  dragNeighborhood,
  conflictEvidence,
  evidenceForSelection,
} from "../client/src/graphSpace.js";
import { graphFixtureDirectives } from "./ledger-fixtures.js";
const cards = graphFixtureDirectives().map((d) => ({ id: d.id, directive: d }));
test("3D layout is stable, finite, depth sorted and changes perspective when orbiting", () => {
  const g = projectGraph(buildKnowledgeGraph(cards)),
    p = layoutSpace(g);
  assert.deepEqual(p, layoutSpace(g));
  assert.ok(
    Math.max(...[...p.values()].map((n) => n.z)) -
      Math.min(...[...p.values()].map((n) => n.z)) >
      200,
  );
  const a = projectSpace(p, { yaw: 0, pitch: 0 }),
    b = projectSpace(p, { yaw: 1, pitch: 0.4 });
  assert.ok([...a].some(([id, v]) => Math.abs(v.x - b.get(id).x) > 10));
  let depth = -Infinity;
  for (const v of a.values()) {
    assert.ok(v.depth >= depth);
    depth = v.depth;
    for (const n of [v.x, v.y, v.radius, v.perspective])
      assert.ok(Number.isFinite(n));
  }
});
test("group dragging preserves 3D relative positions and moves only direct neighbors", () => {
  const p = new Map(
    ["a", "b", "c", "d"].map((id, i) => [
      id,
      { x: i * 20, y: i * 5, z: 3 * i },
    ]),
  );
  const edges = [
      { source: "a", target: "b" },
      { source: "b", target: "c" },
    ],
    rotation = { yaw: 0.7, pitch: 0.4 };
  const result = dragNeighborhood(p, edges, "a", 30, 40, rotation);
  assert.deepEqual(Object.keys(result).sort(), ["a", "b"]);
  for (const axis of ["x", "y", "z"])
    assert.ok(
      Math.abs(
        result.b[axis] - result.a[axis] - (p.get("b")[axis] - p.get("a")[axis]),
      ) < 1e-8,
    );
  const delta = rotatePoint(
    { x: result.a.x, y: result.a.y, z: result.a.z },
    rotation,
  );
  assert.ok(
    Math.abs(delta.x - 30) < 1e-8 &&
      Math.abs(delta.y - 40) < 1e-8 &&
      Math.abs(delta.z) < 1e-8,
  );
  assert.deepEqual(
    Object.keys(dragNeighborhood(p, edges, "a", 30, 40, rotation, true)),
    ["a"],
  );
});
test("extracts recorded issues and preserves resolution notices instead of inventing conflicts", () => {
  const evidence = conflictEvidence(cards);
  const entry = evidence.find((e) => e.card.id === "dir-0075");
  assert.ok(entry.hasResolution);
  assert.ok(entry.references.some((c) => c.id === "dir-0128"));
  assert.ok(entry.resolutionExcerpt.includes("決着"));
  const g = buildKnowledgeGraph(cards),
    node = g.nodes.find((n) => n.id === "keyword:注記");
  assert.ok(
    evidenceForSelection(evidence, node).some((e) => e.card.id === "dir-0075"),
  );
  assert.ok(
    evidenceForSelection(
      evidence,
      { id: "dir-0128" },
      cards.find((c) => c.id === "dir-0128"),
    ).some((e) => e.card.id === "dir-0075"),
  );
  assert.equal(
    conflictEvidence([
      {
        id: "plain",
        directive: { id: "plain", text: "寸法を記載する。", topics: ["注記"] },
      },
    ]).length,
    0,
  );
  assert.deepEqual(evidenceForSelection(evidence, null), []);
});

test("conflict references stay in the same source version or manual import batch", () => {
  const rows = [
    { id: 'new-a', ledgerVersionId: 'dated-a', directive: { id: 'dir-0001', text: 'dir-0002 と食い違いを確認。' } },
    { id: 'new-b', ledgerVersionId: 'dated-a', directive: { id: 'dir-0002', text: '現在版の根拠。' } },
    { id: 'old-b', ledgerVersionId: 'dated-b', directive: { id: 'dir-0002', text: '別の版の根拠。' } }
  ];
  assert.equal(conflictEvidence(rows)[0].references[0].id, 'new-b');
  const manual = rows.map(({ ledgerVersionId, ...row }) => ({ ...row, batch: ledgerVersionId }));
  assert.equal(conflictEvidence(manual, row => row.batch)[0].references[0].id, 'new-b');
});

test("focus centers and enlarges selection, separates two hops, and leaves world data untouched", () => {
  const p = new Map(
    ["a", "b", "c", "d"].map((id, i) => [
      id,
      {
        x: 100 + i * 80,
        y: 120 + i * 15,
        radius: 7,
        opacity: 0.8,
        label: "node",
        frequency: 1,
      },
    ]),
  );
  const before = structuredClone(p),
    edges = [
      { source: "a", target: "b" },
      { source: "b", target: "c" },
    ];
  const focused = focusSpace(p, edges, "a");
  assert.equal(focused.get("a").x, 480);
  assert.equal(focused.get("a").y, 290);
  assert.ok(focused.get("a").radius > p.get("a").radius);
  assert.equal(focused.get("b").focusLevel, 1);
  assert.equal(focused.get("c").focusLevel, 2);
  assert.equal(focused.get("d").focusLevel, 3);
  assert.ok(
    focused.get("b").opacity > focused.get("c").opacity &&
      focused.get("c").opacity > focused.get("d").opacity,
  );
  assert.ok(focused.get("d").radius < p.get("d").radius);
  assert.deepEqual(p, before);
  assert.equal(focusSpace(p, edges, null), p);
});
