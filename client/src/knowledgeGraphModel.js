const clean = (value) => String(value).replace(/\s+/g, " ").trim();
export const terms = (card) => [
  ...new Set(
    [...(card.directive?.topics || []), ...(card.directive?.match || [])]
      .map(clean)
      .filter(Boolean),
  ),
];
export function buildKnowledgeGraph(cards) {
  const knowledge = cards.filter((c) => c.directive),
    keywords = new Map(),
    edges = [];
  const nodes = knowledge.map((c) => {
    const labels = terms(c);
    for (const label of labels) {
      const id = `keyword:${label}`;
      if (!keywords.has(id))
        keywords.set(id, {
          id,
          type: "keyword",
          label,
          cardIds: [],
          frequency: 0,
        });
      keywords.get(id).cardIds.push(c.id);
      keywords.get(id).frequency++;
      edges.push({ source: id, target: c.id, weight: 1 });
    }
    return {
      id: c.id,
      type: "knowledge",
      label: c.directive.id,
      title: c.title,
      frequency: labels.length,
      status: c.status,
    };
  });
  const sorted = [...keywords.values()].sort(
    (a, b) => b.frequency - a.frequency || a.id.localeCompare(b.id),
  );
  return {
    nodes: [...sorted, ...nodes],
    keywords: sorted,
    cards: nodes,
    edges,
  };
}
export function projectGraph(graph, focusId = null, limit = 100) {
  if (focusId) {
    const selected = graph.nodes.find((n) => n.id === focusId);
    if (!selected) return projectGraph(graph, null, limit);
    const adjacent = new Set(
      graph.edges
        .filter((e) => e.source === focusId || e.target === focusId)
        .flatMap((e) => [e.source, e.target]),
    );
    adjacent.delete(focusId);
    const nodes = [
      selected,
      ...graph.nodes
        .filter((n) => adjacent.has(n.id))
        .sort((a, b) => b.frequency - a.frequency || a.id.localeCompare(b.id))
        .slice(0, limit - 1),
    ];
    const ids = new Set(nodes.map((n) => n.id));
    return {
      nodes,
      edges: graph.edges.filter((e) => ids.has(e.source) && ids.has(e.target)),
      total: adjacent.size + 1,
    };
  }
  const nodes = graph.keywords.slice(0, limit),
    ids = new Set(nodes.map((n) => n.id)),
    byCard = new Map(),
    pairs = new Map();
  for (const e of graph.edges)
    if (ids.has(e.source)) {
      if (!byCard.has(e.target)) byCard.set(e.target, []);
      byCard.get(e.target).push(e.source);
    }
  for (const labels of byCard.values())
    for (let i = 0; i < labels.length; i++)
      for (let j = i + 1; j < labels.length; j++) {
        const [source, target] = [labels[i], labels[j]].sort(),
          key = JSON.stringify([source, target]);
        if (!pairs.has(key)) pairs.set(key, { source, target, weight: 0 });
        pairs.get(key).weight++;
      }
  const edges = [...pairs.values()].sort(
    (a, b) =>
      b.weight - a.weight ||
      a.source.localeCompare(b.source) ||
      a.target.localeCompare(b.target),
  );
  return {
    nodes,
    edges: edges.slice(0, 220),
    total: graph.keywords.length,
    totalEdges: edges.length,
  };
}
const hash = (s) =>
  [...s].reduce((v, c) => (v * 31 + c.charCodeAt(0)) >>> 0, 7);
// Deterministic force relaxation; selection is intentionally not an input.
export function layoutGraph(graph, width = 960, height = 580) {
  const nodes = graph.nodes.map((n) => ({
    ...n,
    x: 70 + (hash(n.id) % 820),
    y: 65 + (hash(n.id + "y") % 450),
    vx: 0,
    vy: 0,
    radius: Math.min(12, 4 + Math.sqrt(n.frequency) * 1.1),
  }));
  const byId = new Map(nodes.map((n) => [n.id, n]));
  for (let step = 0; step < 200; step++) {
    const cooling = 1 - step / 220;
    for (let i = 0; i < nodes.length; i++)
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i],
          b = nodes[j];
        let dx = a.x - b.x,
          dy = a.y - b.y;
        if (Math.abs(dx) + Math.abs(dy) < 0.01) {
          dx = 0.1;
          dy = 0.2;
        }
        const d2 = Math.max(50, dx * dx + dy * dy),
          d = Math.sqrt(d2),
          f = Math.min(8, 1600 / d2) + (d < a.radius + b.radius + 18 ? 2 : 0);
        a.vx += (dx / d) * f;
        b.vx -= (dx / d) * f;
        a.vy += (dy / d) * f;
        b.vy -= (dy / d) * f;
      }
    for (const e of graph.edges) {
      const a = byId.get(e.source),
        b = byId.get(e.target);
      if (!a || !b) continue;
      const dx = b.x - a.x,
        dy = b.y - a.y,
        d = Math.max(1, Math.hypot(dx, dy)),
        f = (d - 90) * 0.009;
      a.vx += (dx / d) * f;
      b.vx -= (dx / d) * f;
      a.vy += (dy / d) * f;
      b.vy -= (dy / d) * f;
    }
    for (const n of nodes) {
      n.vx += (width / 2 - n.x) * 0.0015;
      n.vy += (height / 2 - n.y) * 0.0015;
      n.vx *= 0.65;
      n.vy *= 0.65;
      n.x = Math.max(35, Math.min(width - 35, n.x + n.vx * cooling));
      n.y = Math.max(50, Math.min(height - 50, n.y + n.vy * cooling));
    }
  }
  const boxes = [];
  for (const n of [...nodes].sort((a, b) => b.frequency - a.frequency)) {
    const w = Math.min(140, [...n.label].length * 13),
      box = { x: n.x - w / 2, y: n.y + n.radius + 5, w, h: 19 };
    n.labelVisible =
      boxes.length < 18 &&
      !boxes.some(
        (b) =>
          box.x < b.x + b.w + 12 &&
          box.x + box.w + 12 > b.x &&
          box.y < b.y + b.h + 8 &&
          box.y + box.h + 8 > b.y,
      );
    if (n.labelVisible) boxes.push(box);
  }
  return new Map(nodes.map((n) => [n.id, n]));
}
