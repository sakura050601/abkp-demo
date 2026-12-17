// Genuine 3D coordinates, projected to SVG for accessible, dependency-free rendering.
export function layoutSpace(graph) {
  // Seed points throughout a volume, not on a sphere. Relationships shape the cloud.
  const coordinate = (id, axis) => {
    let hash = 2166136261;
    for (const char of `${axis}:${id}`)
      hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
    hash ^= hash >>> 16;
    hash = Math.imul(hash, 0x85ebca6b);
    hash ^= hash >>> 13;
    return ((hash >>> 0) / 4294967295 - 0.5) * 380;
  };
  const nodes = graph.nodes.map((n) => ({
    ...n,
    x: coordinate(n.id, "x"),
    y: coordinate(n.id, "y"),
    z: coordinate(n.id, "z"),
    radius: Math.min(12, 4 + Math.sqrt(n.frequency) * 1.1),
  }));
  const lookup = new Map(nodes.map((n) => [n.id, n]));
  for (let step = 0; step < 220; step++) {
    const forces = new Map(nodes.map((n) => [n.id, { x: 0, y: 0, z: 0 }]));
    for (let i = 0; i < nodes.length; i++)
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i],
          b = nodes[j],
          dx = a.x - b.x,
          dy = a.y - b.y,
          dz = a.z - b.z;
        const d = Math.max(1, Math.hypot(dx, dy, dz)),
          f = Math.min(4, 1700 / (d * d));
        for (const [axis, delta] of [
          ["x", dx],
          ["y", dy],
          ["z", dz],
        ]) {
          forces.get(a.id)[axis] += (delta / d) * f;
          forces.get(b.id)[axis] -= (delta / d) * f;
        }
      }
    for (const edge of graph.edges) {
      const a = lookup.get(edge.source),
        b = lookup.get(edge.target);
      if (!a || !b) continue;
      const d = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)),
        f = (d - 90) * 0.012 * Math.min(2, Math.sqrt(edge.weight || 1));
      for (const axis of ["x", "y", "z"]) {
        const v = ((b[axis] - a[axis]) / d) * f;
        forces.get(a.id)[axis] += v;
        forces.get(b.id)[axis] -= v;
      }
    }
    for (const n of nodes) {
      // Gentle centering prevents drift; no target radius or spherical surface.
      for (const axis of ["x", "y", "z"])
        n[axis] += (forces.get(n.id)[axis] - n[axis] * 0.003) * 0.65;
    }
  }

  // Fit once, not after selection/dragging; retain depth rather than flattening.
  const extent = Math.max(1, ...nodes.map((n) => Math.hypot(n.x, n.y, n.z)));
  return new Map(
    nodes.map((n) => [
      n.id,
      {
        ...n,
        x: (n.x / extent) * 220,
        y: (n.y / extent) * 220,
        z: (n.z / extent) * 220,
      },
    ]),
  );
}
export function rotatePoint(p, rotation) {
  const cy = Math.cos(rotation.yaw),
    sy = Math.sin(rotation.yaw),
    cx = Math.cos(rotation.pitch),
    sx = Math.sin(rotation.pitch);
  const x = p.x * cy + p.z * sy,
    z = -p.x * sy + p.z * cy;
  return { x, y: p.y * cx - z * sx, z: p.y * sx + z * cx };
}
export function projectSpace(points, rotation) {
  const projected = [...points]
    .map(([id, p]) => {
      const v = rotatePoint(p, rotation),
        perspective = 800 / (800 - v.z);
      return [
        id,
        {
          ...p,
          x: 480 + v.x * perspective,
          y: 290 + v.y * perspective,
          depth: v.z,
          perspective,
          radius: p.radius * perspective,
          opacity: 0.32 + 0.68 * Math.max(0, Math.min(1, (v.z + 250) / 500)),
        },
      ];
    })
    .sort((a, b) => a[1].depth - b[1].depth);
  const boxes = [];
  for (const [, p] of [...projected].sort(
    (a, b) => b[1].frequency - a[1].frequency,
  )) {
    const w = Math.min(180, [...p.label].length * 13),
      box = { x: p.x - w / 2, y: p.y + p.radius + 5, w };
    p.labelVisible =
      boxes.length < 16 &&
      !boxes.some(
        (b) =>
          Math.abs(b.y - box.y) < 27 &&
          box.x < b.x + b.w + 12 &&
          box.x + box.w + 12 > b.x,
      );
    if (p.labelVisible) boxes.push(box);
  }
  return new Map(projected);
}
// Move a complete one-hop neighborhood in the camera plane, preserving relative positions.
export function dragNeighborhood(
  points,
  edges,
  id,
  dx,
  dy,
  rotation,
  single = false,
) {
  const ids = new Set([id]);
  if (!single)
    for (const e of edges)
      if (e.source === id || e.target === id) {
        ids.add(e.source);
        ids.add(e.target);
      }
  const p = points.get(id);
  if (!p) return {};
  const depth = rotatePoint(p, rotation).z,
    scale = 800 / (800 - depth);
  const x = dx / scale,
    y = dy / scale;
  const cy = Math.cos(rotation.yaw),
    sy = Math.sin(rotation.yaw),
    cx = Math.cos(rotation.pitch),
    sx = Math.sin(rotation.pitch);
  const delta = { x: cy * x + sy * sx * y, y: cx * y, z: sy * x - cy * sx * y };
  return Object.fromEntries(
    [...ids]
      .filter((key) => points.has(key))
      .map((key) => {
        const n = points.get(key);
        return [key, { x: n.x + delta.x, y: n.y + delta.y, z: n.z + delta.z }];
      }),
  );
}

// Evidence extraction, not semantic contradiction classification. Keep later resolutions visible.
export function conflictEvidence(cards, cohortFor = (card) => card.ledgerVersionId || 'legacy') {
  const keyFor = (card, directiveId) => JSON.stringify([cohortFor(card), directiveId]);
  const byDirective = new Map(
    cards.filter((c) => c.directive).map((c) => [keyFor(c, c.directive.id), c]),
  );
  return cards.flatMap((c) => {
    if (!c.directive) return [];
    const text = [c.directive.text, c.directive.note]
      .filter(Boolean)
      .join("\n");
    const marker = /食い違い|未解決の矛盾|矛盾の疑い|未照合/g;
    const hits = [...text.matchAll(marker)];
    if (!hits.length) return [];
    const snippets = hits
      .slice(0, 3)
      .map((m) =>
        text
          .slice(
            Math.max(0, m.index - 25),
            Math.min(text.length, m.index + 180),
          )
          .replace(/\*\*/g, ""),
      );
    const references = [...new Set(text.match(/\bdir-\d+\b/g) || [])]
      .filter((id) => id !== c.directive.id)
      .map((id) => byDirective.get(keyFor(c, id)))
      .filter(Boolean);
    return [
      {
        card: c,
        snippets,
        references,
        hasResolution: /決着|解消済み|解決済み/.test(text),
        resolutionExcerpt: (text.match(
          /.{0,15}(?:決着|解消済み|解決済み)[\s\S]{0,200}/,
        ) || [])[0]?.replace(/\*\*/g, ""),
      },
    ];
  });
}
export function evidenceForSelection(evidence, node, card) {
  if (!node) return [];
  const ids = new Set(card ? [card.id] : node.cardIds || []);
  return evidence
    .filter(
      (e) => ids.has(e.card.id) || e.references.some((c) => ids.has(c.id)),
    )
    .sort(
      (a, b) =>
        Number(a.hasResolution) - Number(b.hasResolution) ||
        a.card.directive.id.localeCompare(b.card.directive.id),
    );
}

// Camera-space focus lens: retain world coordinates while presenting one/two-hop context.
export function focusSpace(points, edges, selected) {
  const anchor = points.get(selected);
  if (!anchor) return points;
  const levels = new Map([[selected, 0]]);
  for (let depth = 1; depth <= 2; depth++)
    for (const edge of edges) {
      if (levels.get(edge.source) === depth - 1 && !levels.has(edge.target))
        levels.set(edge.target, depth);
      if (levels.get(edge.target) === depth - 1 && !levels.has(edge.source))
        levels.set(edge.source, depth);
    }
  const result = new Map(
    [...points].map(([id, p]) => {
      const level = levels.get(id) ?? 3;
      if (id === selected)
        return [
          id,
          {
            ...p,
            x: 480,
            y: 290,
            radius: Math.max(16, p.radius * 1.9),
            opacity: 1,
            focusLevel: 0,
            labelVisible: true,
          },
        ];
      let dx = p.x - anchor.x,
        dy = p.y - anchor.y,
        d = Math.hypot(dx, dy);
      if (d < 1) {
        dx = 1;
        dy = 1;
        d = Math.SQRT2;
      }
      const distance =
        level === 1
          ? 95 + 50 * Math.min(1, d / 240)
          : level === 2
            ? 170 + 40 * Math.min(1, d / 300)
            : 270 + 55 * Math.min(1, d / 400);
      return [
        id,
        {
          ...p,
          x: 480 + (dx / d) * distance,
          y: 290 + (dy / d) * distance,
          radius: p.radius * (level === 1 ? 1.15 : level === 2 ? 0.8 : 0.48),
          opacity: level === 1 ? 0.94 : level === 2 ? 0.5 : 0.12,
          focusLevel: level,
          labelVisible: false,
        },
      ];
    }),
  );
  for (let pass = 0; pass < 25; pass++) {
    const entries = [...result];
    for (let i = 0; i < entries.length; i++)
      for (let j = i + 1; j < entries.length; j++) {
        const [aid, a] = entries[i],
          [bid, b] = entries[j];
        if (a.focusLevel > 2 || b.focusLevel > 2) continue;
        let dx = b.x - a.x,
          dy = b.y - a.y,
          d = Math.max(0.1, Math.hypot(dx, dy)),
          min = a.radius + b.radius + 14;
        if (d >= min) continue;
        if (!dx && !dy) {
          dx = 0.1;
          dy = 0.2;
        }
        const shift = (min - d) * 0.24;
        if (aid !== selected) {
          a.x -= (dx / d) * shift;
          a.y -= (dy / d) * shift;
        }
        if (bid !== selected) {
          b.x += (dx / d) * shift;
          b.y += (dy / d) * shift;
        }
      }
  }
  // Closest first-hop labels only; always retain the selected label.
  let labels = 0;
  for (const p of result.values())
    if (p.focusLevel === 1 && labels++ < 7) p.labelVisible = true;
  // Render the focal node last so background nodes cannot cover it.
  return new Map(
    [...result].sort(
      (a, b) => Number(a[0] === selected) - Number(b[0] === selected),
    ),
  );
}
