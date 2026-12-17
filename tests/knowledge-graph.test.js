import test from "node:test";
import assert from "node:assert/strict";
import {
  buildKnowledgeGraph,
  projectGraph,
  layoutGraph,
} from "../client/src/knowledgeGraphModel.js";
import { syntheticDirectives } from "./ledger-fixtures.js";
const card = (id, topics, match = []) => ({
  id,
  title: id,
  directive: { id, text: id, topics, match },
});
test("deduplicates keyword membership and counts cooccurrence rather than inventing conflicts", () => {
  const g = buildKnowledgeGraph([
    card("a", ["工具", "工具"], ["工具", "寸法"]),
    card("b", ["工具", "寸法"]),
  ]);
  assert.equal(g.edges.length, 4);
  assert.equal(g.keywords[0].frequency, 2);
  const p = projectGraph(g);
  assert.equal(p.edges.length, 1);
  assert.equal(p.edges[0].weight, 2);
  assert.deepEqual(
    projectGraph(g, "keyword:工具")
      .nodes.map((n) => n.id)
      .sort(),
    ["a", "b", "keyword:工具"].sort(),
  );
});
test("bounded graph retains complete searchable data and uses stable finite positions", () => {
  const directives = syntheticDirectives(517);
  const g = buildKnowledgeGraph(
    directives.map((d) => ({ id: d.id, directive: d, title: d.text })),
  );
  const p = projectGraph(g);
  assert.ok(p.nodes.length <= 100);
  assert.ok(p.edges.length <= 220);
  assert.equal(g.cards.length, 517);
  const a = layoutGraph(p),
    b = layoutGraph(p);
  assert.deepEqual(a, b);
  for (const n of a.values()) {
    assert.ok(Number.isFinite(n.x) && Number.isFinite(n.y));
    assert.ok(n.radius <= 12);
  }
  assert.ok([...a.values()].filter((n) => n.labelVisible).length <= 18);
  const focus = projectGraph(g, g.keywords[0].id);
  assert.ok(focus.nodes.length <= 100);
  assert.equal(focus.nodes[0].id, g.keywords[0].id);
});
test("bounded graph renders 517 and 1000 synthetic records without silent truncation", t => {
  for (const count of [517, 1000]) {
    const heapBefore = process.memoryUsage().heapUsed,
      started = performance.now(),
      directives = syntheticDirectives(count),
      graph = buildKnowledgeGraph(directives.map((d) => ({ id: d.id, directive: d, title: d.text }))),
      projection = projectGraph(graph),
      positions = layoutGraph(projection),
      elapsedMs = performance.now() - started;
    assert.equal(graph.cards.length, count);
    assert.equal(new Set(directives.map(d => d.id)).size, count);
    assert.ok(projection.nodes.length <= 100);
    assert.equal(positions.size, projection.nodes.length);
    assert.ok([...positions.values()].every(node => Number.isFinite(node.x) && Number.isFinite(node.y)));
    t.diagnostic(JSON.stringify({ count, elapsedMs: Number(elapsedMs.toFixed(2)), heapDeltaBytes: process.memoryUsage().heapUsed - heapBefore, domNodeUpperBound: positions.size }));
  }
});
test("empty and keyword-free ledgers remain valid", () => {
  assert.equal(projectGraph(buildKnowledgeGraph([])).nodes.length, 0);
  const g = buildKnowledgeGraph([card("a", [])]);
  assert.equal(g.cards.length, 1);
  assert.equal(projectGraph(g, "a").nodes.length, 1);
  assert.equal(projectGraph(g, "gone").nodes.length, 0);
});
