import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  buildKnowledgeGraph,
  projectGraph,
  layoutGraph,
} from "../client/src/knowledgeGraphModel.js";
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
  const directives = JSON.parse(
    readFileSync(new URL("../docs/expert_directives.json", import.meta.url)),
  ).directives;
  const g = buildKnowledgeGraph(
    directives.map((d) => ({ id: d.id, directive: d, title: d.text })),
  );
  const p = projectGraph(g);
  assert.ok(p.nodes.length <= 100);
  assert.ok(p.edges.length <= 220);
  assert.equal(g.cards.length, directives.length);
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
test("empty and keyword-free ledgers remain valid", () => {
  assert.equal(projectGraph(buildKnowledgeGraph([])).nodes.length, 0);
  const g = buildKnowledgeGraph([card("a", [])]);
  assert.equal(g.cards.length, 1);
  assert.equal(projectGraph(g, "a").nodes.length, 1);
  assert.equal(projectGraph(g, "gone").nodes.length, 0);
});
