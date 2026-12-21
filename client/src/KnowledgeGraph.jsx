import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { directiveKindLabel } from "../../shared/directives.js";
import AgentAdvice, { agentProposalReason } from "./AgentAdvice.jsx";
import {
  Check,
  GitFork,
  Search,
  ZoomIn,
  ZoomOut,
  Maximize2,
  X,
  Focus,
  History,
  AlertTriangle,
  RotateCcw,
  Move,
} from "lucide-react";
import {
  buildKnowledgeGraph,
  projectGraph,
  terms,
} from "./knowledgeGraphModel.js";
import {
  layoutSpace,
  projectSpace,
  focusSpace,
  dragNeighborhood,
  conflictEvidence,
  evidenceForSelection,
} from "./graphSpace.js";
export { buildKnowledgeGraph } from "./knowledgeGraphModel.js";
const W = 960,
  H = 580,
  clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const short = (s, n = 48) =>
  [...String(s || "")].slice(0, n).join("") +
  ([...String(s || "")].length > n ? "…" : "");
function renderComparisonText(text, cards) {
  const ids = [...new Set(cards.map(card => card.directive.id).filter(Boolean))].sort((a, b) => b.length - a.length);
  const tokens = [...ids.map(value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "\\*\\*[^*]+\\*\\*"].join("|");
  if (!tokens) return text;
  const expression = new RegExp(`(${tokens})`, "g");
  return String(text).split(expression).filter(Boolean).map((part, index) => {
    if (part.startsWith("**") && part.endsWith("**")) return <strong key={index}>{part.slice(2, -2)}</strong>;
    if (ids.includes(part)) return <mark className="network-conflict-reference" key={index}>{part}</mark>;
    return part;
  });
}
const status = (c) =>
  c.pendingCorrection
    ? "修正案あり"
    : {
        core: "承認済み",
        review: "承認中",
        returned: "差戻し",
        rejected: "却下",
        source: "取得元の原本",
      }[c.status] || "草案";
const correctionFormContext = (card, relatedDirectiveIds = []) => JSON.stringify([card.id, card.internalProjectId || null, card.ledgerVersionId, card.sourceProjectId, card.directive.id, card.version, card.workspaceId || null, [...relatedDirectiveIds].sort()]);
export default function KnowledgeGraph({
  cards,
  imports = [],
  raw = [],
  directiveIds,
  clearFilter,
  user,
  command,
  busy,
  open,
  commandError,
  onCorrectionSaved,
  agentRequest,
  readOnly = false,
  hideHeading = false,
  hideBatchFilter = false,
  toolbarStart = null,
  toolbarEnd = null,
  workspaceCorrection = false,
  onWorkspaceCorrectionSave,
  localPreviewCorrection = false,
  localPreviewApprovalMode = false,
  onWorkspaceConfirm,
  comparisonFormDrafts: controlledComparisonFormDrafts,
  onComparisonFormDraftsChange,
  comparisonQuestionDrafts: controlledComparisonQuestionDrafts,
  onComparisonQuestionDraftsChange,
  comparisonAdviceStates: controlledComparisonAdviceStates,
  onComparisonAdviceStatesChange,
  comparisonTarget: controlledComparisonTarget,
  onComparisonTargetChange,
}) {
  const [query, setQuery] = useState(""),
    [batch, setBatch] = useState(""),
    [selected, setSelected] = useState(null),
    [focus, setFocus] = useState(null),
    [hover, setHover] = useState(null),
    [editing, setEditing] = useState(false),
    [compare, setCompare] = useState([]),
    [showCompare, setShowCompare] = useState(false),
    [listPage, setListPage] = useState(0),
    [evidenceLimit, setEvidenceLimit] = useState(8);
  const [correctionDraft, setCorrectionDraft] = useState(null);
  const [localComparisonFormDrafts, setLocalComparisonFormDrafts] = useState({});
  const [localComparisonQuestionDrafts, setLocalComparisonQuestionDrafts] = useState({});
  const [localComparisonAdviceStates, setLocalComparisonAdviceStates] = useState({});
  const [localComparisonTarget, setLocalComparisonTarget] = useState(null);
  const comparisonFormDrafts = controlledComparisonFormDrafts ?? localComparisonFormDrafts;
  const setComparisonFormDrafts = onComparisonFormDraftsChange || setLocalComparisonFormDrafts;
  const comparisonQuestionDrafts = controlledComparisonQuestionDrafts ?? localComparisonQuestionDrafts;
  const setComparisonQuestionDrafts = onComparisonQuestionDraftsChange || setLocalComparisonQuestionDrafts;
  const comparisonAdviceStates = controlledComparisonAdviceStates ?? localComparisonAdviceStates;
  const setComparisonAdviceStates = onComparisonAdviceStatesChange || setLocalComparisonAdviceStates;
  const comparisonTarget = controlledComparisonTarget ?? localComparisonTarget;
  const setComparisonTarget = onComparisonTargetChange || setLocalComparisonTarget;
  const [workspaceConfirmCard, setWorkspaceConfirmCard] = useState(null);
  const [workspaceConfirmChecked, setWorkspaceConfirmChecked] = useState(false);
  const [workspaceConfirmError, setWorkspaceConfirmError] = useState("");
  const [pendingWorkspaceEditor, setPendingWorkspaceEditor] = useState(null);
  const skipWorkspaceCardReset = useRef(false);
  const [view, setView] = useState({ x: 0, y: 0, scale: 1 }),
    [overrides, setOverrides] = useState({});
  const [rotation, setRotation] = useState({ yaw: 0, pitch: 0 }),
    [dragMode, setDragMode] = useState("group");
  const svg = useRef(null),
    drag = useRef(null),
    moved = useRef(false),
    inspector = useRef(null),
    comparisonPanel = useRef(null),
    previousCards = useRef(cards);
  const batchByRaw = useMemo(
    () => new Map(raw.map((r) => [r.id, r.source?.batchId])),
    [raw],
  );
  const visibleCards = useMemo(
    () =>
      cards.filter(
        (c) =>
          c.directive &&
          (!directiveIds || directiveIds.has(c.directive.id)) &&
          (!batch || batchByRaw.get(c.rawId) === batch) &&
          [c.directive.id, c.directive.text, c.directive.scope, ...terms(c)]
            .join(" ")
            .toLowerCase()
            .includes(query.trim().toLowerCase()),
      ),
    [cards, directiveIds, batch, batchByRaw, query],
  );
  const graph = useMemo(
    () => buildKnowledgeGraph(visibleCards),
    [visibleCards],
  );
  const projection = useMemo(() => projectGraph(graph, focus), [graph, focus]);
  const basePositions = useMemo(() => layoutSpace(projection), [projection]);
  const worldPositions = useMemo(
    () =>
      new Map(
        [...basePositions].map(([id, p]) => [id, { ...p, ...overrides[id] }]),
      ),
    [basePositions, overrides],
  );
  const targetPositions = useMemo(
    () =>
      focusSpace(
        projectSpace(worldPositions, rotation),
        projection.edges,
        selected,
      ),
    [worldPositions, rotation, projection.edges, selected],
  );
  const positions = useFocusTransition(targetPositions, selected);
  const evidence = useMemo(
    () => conflictEvidence(visibleCards, (c) =>
      c.ledgerVersionId ? `ledger:${c.ledgerVersionId}` :
        batchByRaw.get(c.rawId) ? `batch:${batchByRaw.get(c.rawId)}` :
          readOnly ? "source-view" : `card:${c.id}`),
    [visibleCards, batchByRaw, readOnly],
  );
  const issueIds = useMemo(
    () => new Set(evidence.map((e) => e.card.id)),
    [evidence],
  );
  const node = graph.nodes.find((n) => n.id === selected),
    card = visibleCards.find((c) => c.id === selected);
  const selectedRelatedDirectiveIds = card && comparisonTarget?.ledgerVersionId === card.ledgerVersionId && comparisonTarget?.sourceProjectId === card.sourceProjectId && comparisonTarget?.directiveId === card.directive.id
    ? comparisonTarget.relatedDirectiveIds || []
    : [];
  const selectedFormContext = card ? correctionFormContext(card, selectedRelatedDirectiveIds) : null;
  const selectedAdviceContext = selectedFormContext ? `${selectedFormContext}:${JSON.stringify([...selectedRelatedDirectiveIds].sort())}` : null;
  const selectedEvidence = useMemo(
    () => evidenceForSelection(evidence, node, card),
    [evidence, node, card],
  );
  const related = useMemo(
    () =>
      node?.type === "keyword"
        ? visibleCards.filter((c) => node.cardIds.includes(c.id))
        : card
          ? visibleCards.filter(
              (c) =>
                c.id !== card.id &&
                terms(c).some((t) => terms(card).includes(t)),
            )
          : visibleCards,
    [node, card, visibleCards],
  );
  const highlight = hover || selected,
    neighbors = new Set(
      projection.edges
        .filter((e) => e.source === highlight || e.target === highlight)
        .flatMap((e) => [e.source, e.target]),
    );
  const compared = cards.filter((c) => compare.includes(c.id));
  const cardIdentity = cards.map((c) => `${c.id}:${c.ledgerVersionId || ""}:${c.workspaceId || ""}`).join("|");
  const comparisonCohorts = new Set(compared.map(c => c.ledgerVersionId ? `ledger:${c.ledgerVersionId}:${c.sourceProjectId || "unclassified"}` : batchByRaw.get(c.rawId) ? `batch:${batchByRaw.get(c.rawId)}` : `card:${c.id}`));
  const comparisonAdviceError = comparisonCohorts.size > 1 ? "AI参考案の比較対象は、同じ台帳版・同じ来源プロジェクトに含まれる知識から選んでください。" : "";
  const sourceAdviceWorkspace = readOnly && compared.length === 2 && compared.every(c => c.ledgerVersionId);
  const canEdit = (c) =>
    workspaceCorrection
      ? Boolean(c?.workspaceId) && ["designer", "senior", "supervisor"].includes(user?.role)
      : localPreviewCorrection
        ? Boolean(c?.ledgerVersionId && c?.sourceProjectId) && ["designer", "senior", "supervisor"].includes(user?.role)
      : !readOnly && c?.owner === user?.id && ["draft", "returned", "core"].includes(c.status);
  useEffect(() => {
    setSelected(null);
    setFocus(null);
    setEditing(false);
    setCorrectionDraft(null);
    setOverrides({});
    setView({ x: 0, y: 0, scale: 1 });
    setRotation({ yaw: 0, pitch: 0 });
    setListPage(0);
    setCompare([]);
    setShowCompare(false);
  }, [query, batch, directiveIds]);
  useEffect(() => {
    if (skipWorkspaceCardReset.current) {
      skipWorkspaceCardReset.current = false;
      previousCards.current = cards;
      return;
    }
    if (pendingWorkspaceEditor) {
      const workspaceCard = cards.find(card => card.id === pendingWorkspaceEditor.cardId);
      if (!workspaceCard) return;
      setSelected(workspaceCard.id);
      setFocus(null);
      setEditing(true);
      setCorrectionDraft(pendingWorkspaceEditor.correctionDraft);
      previousCards.current = cards;
      skipWorkspaceCardReset.current = true;
      setPendingWorkspaceEditor(null);
      return;
    }
    const prior = previousCards.current;
    const selected = prior.filter((c) => compare.includes(c.id));
    const matches = selected.map((old) => cards.find((current) =>
      current.ledgerVersionId === old.ledgerVersionId &&
      current.sourceProjectId === old.sourceProjectId &&
      current.directive.id === old.directive.id,
    ));
    previousCards.current = cards;
    if (selected.length && matches.every(Boolean)) {
      setCompare(matches.map((card) => card.id));
      return;
    }
    setCompare([]);
    setShowCompare(false);
    setEditing(false);
  }, [cardIdentity, pendingWorkspaceEditor]);
  useEffect(() => {
    if (editing)
      inspector.current
        ?.querySelector(".correction-form")
        ?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [editing, selected]);
  useEffect(() => {
    if (showCompare)
      comparisonPanel.current?.scrollIntoView({
        block: "start",
        behavior: "smooth",
      });
  }, [showCompare]);
  function choose(id) {
    if (id && !worldPositions.has(id)) {
      setFocus(id);
      setOverrides({});
    }
    setView({ x: 0, y: 0, scale: 1 });
    setEvidenceLimit(8);
    setSelected(id);
    setEditing(false);
    setCorrectionDraft(null);
    setListPage(0);
  }
  function expand(id) {
    setFocus(id);
    choose(id);
    setOverrides({});
    setView({ x: 0, y: 0, scale: 1 });
    setRotation({ yaw: 0, pitch: 0 });
  }
  function overview() {
    setFocus(null);
    setOverrides({});
    setView({ x: 0, y: 0, scale: 1 });
    setRotation({ yaw: 0, pitch: 0 });
  }
  function point(e) {
    const p = svg.current.createSVGPoint();
    p.x = e.clientX;
    p.y = e.clientY;
    return p.matrixTransform(svg.current.getScreenCTM().inverse());
  }
  function zoom(delta, anchor = { x: W / 2, y: H / 2 }) {
    setView((v) => {
      const scale = clamp(v.scale * delta, 0.5, 4);
      return {
        scale,
        x: anchor.x - ((anchor.x - v.x) * scale) / v.scale,
        y: anchor.y - ((anchor.y - v.y) * scale) / v.scale,
      };
    });
  }
  useEffect(() => {
    const el = svg.current;
    if (!el) return;
    const wheel = (e) => {
      e.preventDefault();
      zoom(e.deltaY < 0 ? 1.12 : 1 / 1.12, point(e));
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [visibleCards.length]);
  function down(e, id) {
    if (e.button !== 0) return;
    e.stopPropagation();
    const p = point(e);
    drag.current = {
      id,
      p,
      view,
      rotation,
      points: worldPositions,
      overrides,
      pan: e.shiftKey,
      single: dragMode === "single" || e.altKey,
    };
    moved.current = false;
    svg.current.setPointerCapture(e.pointerId);
  }
  function move(e) {
    if (!drag.current) return;
    const p = point(e),
      d = drag.current,
      dx = p.x - d.p.x,
      dy = p.y - d.p.y;
    if (Math.hypot(dx, dy) > 3) moved.current = true;
    if (d.id)
      setOverrides({
        ...d.overrides,
        ...dragNeighborhood(
          d.points,
          projection.edges,
          d.id,
          dx / d.view.scale,
          dy / d.view.scale,
          d.rotation,
          d.single,
        ),
      });
    else if (d.pan) setView({ ...d.view, x: d.view.x + dx, y: d.view.y + dy });
    else
      setRotation({
        yaw: d.rotation.yaw + dx * 0.007,
        pitch: clamp(d.rotation.pitch - dy * 0.007, -Math.PI / 2, Math.PI / 2),
      });
  }

  function up(e) {
    const d = drag.current;
    if (d && !moved.current) {
      if (d.id) choose(d.id);
      else {
        setSelected(null);
        setEditing(false);
      }
    }
    drag.current = null;
    if (svg.current.hasPointerCapture(e.pointerId))
      svg.current.releasePointerCapture(e.pointerId);
  }
  function toggle(id) {
    setCompare((v) =>
      v.includes(id)
        ? v.filter((x) => x !== id)
        : v.length < 2
          ? [...v, id]
          : v,
    );
  }
  function compareEvidence(entry, other) {
    setCompare([entry.card.id, other.id]);
    setEditing(false);
    setShowCompare(true);
  }
  function correction(c, proposal = null, result = null) {
    if (!canEdit(c) || (result && result.baseVersion !== c.version)) return;
    if (localPreviewCorrection) {
      setWorkspaceConfirmCard({ ...c, confirmedAdvice: proposal && result ? { proposal, result } : null });
      setWorkspaceConfirmChecked(false);
      setWorkspaceConfirmError("");
      setCorrectionDraft(proposal && result ? { cardId: c.id, directiveId: c.directive.id, version: c.version, proposal, result } : null);
      return;
    }
    choose(c.id);
    if (proposal && result) {
      setCorrectionDraft({ cardId: c.id, directiveId: c.directive.id, version: c.version, proposal, result });
    } else {
      setCorrectionDraft(null);
    }
    setEditing(true);
    setShowCompare(false);
  }
  async function confirmCorrectionEntry() {
    if (!workspaceConfirmChecked || !workspaceConfirmCard || !onWorkspaceConfirm) return;
    setWorkspaceConfirmError("");
    try {
      const workspace = await onWorkspaceConfirm(workspaceConfirmCard);
      const target = workspaceConfirmCard;
      const entry = workspace?.entries?.find(item => item.directiveId === target.directive.id);
      if (!workspace?.id || !entry) throw new Error("修正作業コピーを確認できませんでした。もう一度お試しください。");
      const workspaceCardId = `workspace:${workspace.id}:${entry.directiveId}`;
      const confirmedAdvice = target.confirmedAdvice ? { cardId: workspaceCardId, directiveId: entry.directiveId, version: target.version, ...target.confirmedAdvice } : null;
      const relatedDirectiveIds = compared.filter(card => card.id !== target.id).map(card => card.directive.id).sort();
      const sourceContext = correctionFormContext(target, relatedDirectiveIds);
      const workspaceContext = correctionFormContext({ ...target, id: workspaceCardId, workspaceId: workspace.id }, relatedDirectiveIds);
      const unsavedForm = comparisonFormDrafts[sourceContext];
      const unsavedQuestion = comparisonQuestionDrafts[sourceContext];
      const sourceAdviceStates = Object.entries(comparisonAdviceStates).filter(([key]) => key.startsWith(`${sourceContext}:`));
      if (unsavedForm) setComparisonFormDrafts(previous => ({ ...previous, [workspaceContext]: unsavedForm }));
      if (unsavedQuestion) setComparisonQuestionDrafts(previous => ({ ...previous, [workspaceContext]: unsavedQuestion }));
      for (const [key, value] of sourceAdviceStates) {
        const relatedScope = key.slice(sourceContext.length + 1);
        setComparisonAdviceStates(previous => ({ ...previous, [`${workspaceContext}:${relatedScope}`]: value }));
      }
      setWorkspaceConfirmCard(null);
      setComparisonTarget({ ledgerVersionId: target.ledgerVersionId, sourceProjectId: target.sourceProjectId, directiveId: entry.directiveId, relatedDirectiveIds });
      const workspaceCorrectionDraft = unsavedForm ? null : confirmedAdvice;
      setCompare([]);
      setShowCompare(false);
      setPendingWorkspaceEditor({ cardId: workspaceCardId, correctionDraft: workspaceCorrectionDraft });
    } catch (error) {
      setWorkspaceConfirmError(error.message || "作業コピーを準備できませんでした。");
    }
  }
  function item(c) {
    return (
      <div className="network-result" key={c.id}>
        <button onClick={() => choose(c.id)}>
          <small>
            {c.directive.id} · {status(c)}
          </small>
          <strong>{short(c.directive.text, 64)}</strong>
        </button>
        <label title="食い違いを比較する">
          <input
            type="checkbox"
            aria-label={`${c.directive.id} を比較に追加`}
            checked={compare.includes(c.id)}
            disabled={!compare.includes(c.id) && compare.length >= 2}
            onChange={() => toggle(c.id)}
          />
          比較
        </label>
      </div>
    );
  }
  return (
    <>
      {!hideHeading && <div className="page-heading graph-heading">
        <div>
          <span className="eyebrow">LEDGER EXPLORER</span>
          <h1>知識ネットワーク</h1>
          <p>
            {readOnly ? '選択した日付の台帳を、キーワードと関連から確認できます。' : 'キーワードから知識をたどる。食い違いを比較し、承認を経て台帳を更新します。'}
          </p>
        </div>
      </div>}
      <div className="graph-toolbar">
        {toolbarStart}
        <label className="search">
          <Search size={18} />
          <input
            aria-label="知識ネットワークを検索"
            placeholder="キーワード・指示 ID・本文を検索"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        {!readOnly && !hideBatchFilter && <label className="network-ledger">
          台帳
          <select
            aria-label="表示する台帳"
            value={batch}
            onChange={(e) => setBatch(e.target.value)}
          >
            <option value="">すべての台帳</option>
            {imports.map((b) => (
              <option key={b.id} value={b.id}>
                {b.filename || "名称未設定"} · {b.importedAt?.slice(0, 10)}
              </option>
            ))}
          </select>
        </label>}
        {toolbarEnd}
      </div>
      {directiveIds && (
        <div className="hint import-filter">
          今回取り込んだ知識を表示中{" "}
          <button className="text-button" onClick={clearFilter}>
            すべての台帳へ
          </button>
        </div>
      )}
      <div className="network-summary">
        <span>
          {visibleCards.length} 知識 / {graph.keywords.length} キーワード
        </span>
        <span>
          関連は共通キーワードを示します。矛盾の自動判定ではありません。
        </span>
      </div>
      <div className={`graph-layout network-workspace${editing ? " network-editing" : ""}`}>
        <section
          className="panel graph-canvas-wrap network-canvas"
          aria-label="知識ネットワーク図"
        >
          <div className="network-breadcrumb">
            <button className={!focus ? "active" : ""} onClick={overview}>
              キーワード全体
            </button>
            {focus && (
              <span>
                {" "}
                / {short(
                  graph.nodes.find((n) => n.id === focus)?.label,
                  22,
                )}{" "}
                の周辺
              </span>
            )}
          </div>
          <div className="network-space-tools">
            <span>
              <RotateCcw size={14} /> 3D · 空白をドラッグして回転
            </span>
            <label>
              <Move size={14} />
              <select
                aria-label="ノードのドラッグ方法"
                value={dragMode}
                onChange={(e) => setDragMode(e.target.value)}
              >
                <option value="group">関連ノードも移動</option>
                <option value="single">1 ノードだけ移動</option>
              </select>
            </label>
            <div className="orbit-buttons">
              <button
                aria-label="左に回転"
                onClick={() =>
                  setRotation((r) => ({ ...r, yaw: r.yaw - 0.25 }))
                }
              >
                ←
              </button>
              <button
                aria-label="右に回転"
                onClick={() =>
                  setRotation((r) => ({ ...r, yaw: r.yaw + 0.25 }))
                }
              >
                →
              </button>
              <button
                aria-label="上に回転"
                onClick={() =>
                  setRotation((r) => ({
                    ...r,
                    pitch: clamp(r.pitch + 0.2, -Math.PI / 2, Math.PI / 2),
                  }))
                }
              >
                ↑
              </button>
              <button
                aria-label="下に回転"
                onClick={() =>
                  setRotation((r) => ({
                    ...r,
                    pitch: clamp(r.pitch - 0.2, -Math.PI / 2, Math.PI / 2),
                  }))
                }
              >
                ↓
              </button>
            </div>
          </div>
          {!visibleCards.length ? (
            <div className="empty">
              <GitFork />
              <p>該当する知識がありません</p>
              <button
                className="secondary"
                onClick={() => {
                  setQuery("");
                  setBatch("");
                  clearFilter?.();
                }}
              >
                絞り込みを解除
              </button>
            </div>
          ) : (
            <svg
              ref={svg}
              className="knowledge-graph"
              viewBox={`0 0 ${W} ${H}`}
              onPointerDown={(e) => down(e, null)}
              onPointerMove={move}
              onPointerUp={up}
              onPointerCancel={() => {
                drag.current = null;
              }}
              aria-label="キーワード関連図。右側の一覧からも知識を選択できます。"
            >
              <g
                transform={`translate(${view.x} ${view.y}) scale(${view.scale})`}
              >
                {projection.edges.map((e) => {
                  const a = positions.get(e.source),
                    b = positions.get(e.target);
                  return (
                    <line
                      key={JSON.stringify([e.source, e.target])}
                      className={`graph-edge ${e.source === highlight || e.target === highlight ? "active" : highlight ? "distant" : ""}`}
                      style={{
                        opacity:
                          (selected ? 0.8 : e.source === highlight || e.target === highlight
                            ? 0.9
                            : highlight
                              ? 0.04
                              : 0.22) * Math.min(a.opacity, b.opacity),
                      }}
                      x1={a.x}
                      y1={a.y}
                      x2={b.x}
                      y2={b.y}
                    >
                      <title>
                        {focus
                          ? "キーワードに関連する知識"
                          : `${e.weight} 件の知識で共起`}
                      </title>
                    </line>
                  );
                })}
                {[...positions].map(([id, p]) => {
                  const n = projection.nodes.find((n) => n.id === id),
                    active = n.id === highlight,
                    near = neighbors.has(n.id);
                  return (
                    <g
                      key={n.id}
                      transform={`translate(${p.x} ${p.y})`}
                      className={`graph-node ${n.type} ${selected === n.id ? "selected" : ""} ${highlight && !active && !near ? "distant" : ""}`}
                      style={{
                        opacity: selected
                          ? p.opacity
                          : highlight && !active && !near
                            ? 0.14
                            : p.opacity,
                      }}
                      role="button"
                      tabIndex={0}
                      aria-label={`${n.label}、関連 ${n.frequency} 件`}
                      onPointerDown={(e) => down(e, n.id)}
                      onPointerEnter={() => setHover(n.id)}
                      onPointerLeave={() => setHover(null)}
                      onFocus={() => setHover(n.id)}
                      onBlur={() => setHover(null)}
                      onKeyDown={(e) => {
                        if (["Enter", " "].includes(e.key)) {
                          e.preventDefault();
                          choose(n.id);
                        }
                      }}
                      onDoubleClick={() => expand(n.id)}
                    >
                      <circle
                        className="graph-hit-area"
                        r={Math.max(16, p.radius + 5)}
                      />
                      <circle r={p.radius} />
                      {(n.type === "knowledge"
                        ? issueIds.has(n.id)
                        : n.cardIds?.some((id) => issueIds.has(id))) && (
                        <circle className="graph-issue-ring" r={p.radius + 5}>
                          <title>食い違い・決着の記載あり</title>
                        </circle>
                      )}
                      {(active ||
                        ((selected || !highlight) && p.labelVisible) ||
                        (near && view.scale > 1.7)) && (
                        <text y={p.radius + 18} textAnchor="middle">
                          {short(n.label, 14)}
                        </text>
                      )}
                      <title>{n.title || n.label}</title>
                    </g>
                  );
                })}
              </g>
            </svg>
          )}
          <div className="graph-controls">
            <button
              className="icon-button"
              aria-label="縮小"
              onClick={() => zoom(1 / 1.25)}
            >
              <ZoomOut size={18} />
            </button>
            <span>{Math.round(view.scale * 100)}%</span>
            <button
              className="icon-button"
              aria-label="拡大"
              onClick={() => zoom(1.25)}
            >
              <ZoomIn size={18} />
            </button>
            <button
              className="icon-button"
              aria-label="表示位置をリセット"
              onClick={() => {
                setView({ x: 0, y: 0, scale: 1 });
                setRotation({ yaw: 0, pitch: 0 });
                setOverrides({});
              }}
            >
              <Maximize2 size={18} />
            </button>
          </div>
          <div className="network-canvas-footer">
            <span>
              {focus ? "キーワードと知識" : "キーワード同士の関連"} ·{" "}
              {projection.nodes.length} / {projection.total} ノード
              {projection.totalEdges > projection.edges.length
                ? " · 主な関連を表示"
                : ""}
            </span>
            <span>
              空白：回転 · ノード：関連ごと移動 · Shift：平行移動 ·
              ホイール：拡大
            </span>
          </div>
        </section>
        <aside
          ref={inspector}
          className="panel graph-inspector network-inspector"
        >
          {node ? (
            <>
              <div className="network-inspector-top">
                <span className="eyebrow">
                  {card ? "台帳の知識" : "キーワード"}
                </span>
                <button
                  className="icon-button"
                  aria-label="選択を解除"
                  onClick={() => {
                    setSelected(null);
                    setEditing(false);
                  }}
                >
                  <X size={18} />
                </button>
              </div>
              <h2>{node.label}</h2>
              <button className="text-button" onClick={() => expand(node.id)}>
                <Focus size={16} />
                このノードの周辺を表示
              </button>
            </>
          ) : null}
          {node && (
            <details key={node.id} className="network-issue-disclosure">
              <summary><AlertTriangle size={15} />食い違いの記載（{selectedEvidence.length}件）</summary>
            <section className="network-conflicts" aria-label="食い違いの確認">
              <div className="conflict-title">
                <AlertTriangle size={19} />
                <h3>食い違い・確認ポイント</h3>
                <b>{selectedEvidence.length}</b>
              </div>
              <p>
                原文の記載を抽出しています。未解決かどうかは本文と後続の結論をご確認ください。
              </p>
              {!selectedEvidence.length && (
                <div className="conflict-empty">
                  明示的な食い違いの記載は見つかりませんでした。矛盾がないことを保証するものではありません。関連知識から手動でも比較できます。
                </div>
              )}
              {selectedEvidence.slice(0, evidenceLimit).map((entry) => (
                <article
                  key={entry.card.id}
                  className={entry.hasResolution ? "has-resolution" : ""}
                >
                  <div>
                    <strong>{entry.card.directive.id}</strong>
                    <span>
                      {entry.hasResolution ? "決着の追記あり" : "要確認の記載"}
                    </span>
                  </div>
                  <blockquote>{entry.snippets[0]}…</blockquote>
                  {entry.hasResolution && (
                    <details>
                      <summary>後続の結論を読む</summary>
                      <p>{entry.resolutionExcerpt}…</p>
                    </details>
                  )}
                  <button
                    className="text-button"
                    onClick={() => choose(entry.card.id)}
                  >
                    この知識を読む
                  </button>
                  {entry.references.slice(0, 4).map((other) => (
                    <button
                      key={other.id}
                      className="conflict-compare"
                      onClick={() => compareEvidence(entry, other)}
                    >
                      {other.directive.id} と並べて確認 →
                    </button>
                  ))}
                  {!entry.references.length && (
                    <small>
                      表示範囲内に対照先がありません。絞り込みを解除するか、関連知識から比較対象を選択してください。
                    </small>
                  )}
                </article>
              ))}
              {selectedEvidence.length > evidenceLimit && (
                <button
                  className="conflict-compare"
                  onClick={() => setEvidenceLimit((n) => n + 8)}
                >
                  さらに表示（残り {selectedEvidence.length - evidenceLimit}{" "}
                  件）
                </button>
              )}
            </section>
            </details>
          )}
          {card && (
            <>
              <div className="inspector-badge">
                <span className={`badge ${card.status}`}>{status(card)}</span>
                <small>作業版 v{card.version}</small>
              </div>
              <p className="graph-card-text">{card.directive.text}</p>
              <div className="tags">
                {terms(card)
                  .slice(0, 12)
                  .map((t) => (
                    <button
                      className="network-topic"
                      key={t}
                      onClick={() => choose(`keyword:${t}`)}
                    >
                      {t}
                    </button>
                  ))}
              </div>
              <dl className="graph-meta">
                <dt>種類</dt>
                <dd>{directiveKindLabel(card.directive.kind)}</dd>
                <dt>適用範囲</dt>
                <dd>{card.directive.scope}</dd>
                <dt>出典</dt>
                <dd>{card.directive.source}</dd>
                {card.sourceProjectAttribution && <><dt>来源项目</dt><dd>{card.sourceProjectAttribution === 'unclassified' || !card.sourceProjectId ? '未分类' : `${card.sourceProjectId}（${card.sourceProjectAttribution === 'inferred' ? '推断' : '来源'}）`}</dd></>}
                {card.ledgerVersionId && <><dt>台帳版</dt><dd>{card.ledgerVersionId}</dd>{card.sourceCommit && <><dt>取得元 commit</dt><dd>{card.sourceCommit}</dd></>}{card.sourceRecordSha256 && <><dt>原本 record hash</dt><dd>{card.sourceRecordSha256}</dd></>}{card.workspaceId && <><dt>作業コピー</dt><dd>{card.workspaceId}</dd></>}</>}
              </dl>
              {card.pendingCorrection && (
                <div className="hint">
                  修正案があります。上の本文は反映前の内容です。最終承認後に更新されます。
                </div>
              )}
              <div className="inspector-actions">
                {!readOnly && <button className="primary" onClick={() => open(card.id)}>
                  承認・詳細を見る
                </button>}
                {canEdit(card) && (
                  <button
                    className="secondary"
                    onClick={() => correction(card)}
                  >
                    {workspaceCorrection ? "作業コピーに修正を保存" : "修正案を作成"}
                  </button>
                )}
                <button
                  className="text-button"
                  disabled={!compare.includes(card.id) && compare.length >= 2}
                  onClick={() => toggle(card.id)}
                >
                  {compare.includes(card.id) ? "比較から外す" : "比較に追加"}
                </button>
              </div>
              {!readOnly && !canEdit(card) && (
                <p className="muted">
                  修正案は所有者が草案・差戻し・承認済みの状態で作成できます。
                </p>
              )}
              {editing && (
                <CorrectionForm
                  key={`${card.id}:${card.version}:${correctionDraft?.result.runId || "manual"}`}
                  card={card}
                  initialAdvice={localPreviewCorrection ? correctionDraft : correctionDraft?.cardId === card.id && correctionDraft?.version === card.version ? correctionDraft : null}
                  savedValues={comparisonFormDrafts[selectedFormContext] || null}
                  onDraftChange={values => setComparisonFormDrafts(previous => ({ ...previous, [selectedFormContext]: values }))}
                  initialQuestion={comparisonQuestionDrafts[selectedFormContext] || ""}
                  onQuestionChange={value => setComparisonQuestionDrafts(previous => ({ ...previous, [selectedFormContext]: value }))}
                  adviceState={comparisonAdviceStates[selectedAdviceContext] || null}
                  onAdviceStateChange={patch => setComparisonAdviceStates(previous => ({ ...previous, [selectedAdviceContext]: { ...previous[selectedAdviceContext], ...patch } }))}
                  relatedDirectiveIds={selectedRelatedDirectiveIds}
                  command={command}
                  workspaceMode={workspaceCorrection || localPreviewCorrection}
                  localPreviewMode={localPreviewCorrection || localPreviewApprovalMode}
                  onSave={workspaceCorrection || localPreviewCorrection ? payload => onWorkspaceCorrectionSave(card, payload) : null}
                  busy={busy}
                  cancel={() => setEditing(false)}
                  complete={result => {
                    if (localPreviewCorrection || localPreviewApprovalMode) { setEditing(false); (onCorrectionSaved || open)(result?.cardId); }
                    else if (workspaceCorrection) setEditing(false);
                    else (onCorrectionSaved || open)(card.id);
                  }}
                  commandError={commandError}
                  agentRequest={agentRequest}
                  relatedCardIds={compared.filter((other) => other.id !== card.id).map((other) => other.id)}
                  adviceDisabledReason={comparisonAdviceError}
                  comparisonReason={
                    compared.length === 2
                      ? `関連知識 ${compared.map((c) => c.directive.id).join(" / ")} の食い違いを確認：\n`
                      : ""
                  }
                />
              )}
              {!readOnly && <details className="network-history">
                <summary>
                  <History size={15} />
                  版の履歴 ({(card.versions || []).length})
                </summary>
                {[...(card.versions || [])].reverse().map((v, i) => (
                  <div key={`${v.version}-${i}`}>
                    <b>
                      v{v.version} · {status(v)}
                    </b>
                    <p>{v.directive?.text}</p>
                    {v.pendingCorrection && (
                      <p>
                        修正案：{v.pendingCorrection.directive.text}
                        <br />
                        理由：{v.pendingCorrection.reason}
                      </p>
                    )}
                  </div>
                ))}
              </details>}
            </>
          )}
          <h3>
            {node ? "関連する知識" : "台帳の知識"}{" "}
            <small>{related.length} 件</small>
          </h3>
          <div className="related-list">
            {related.slice(listPage * 20, listPage * 20 + 20).map(item)}
          </div>
          {related.length > 20 && (
            <div className="network-pagination">
              <button
                disabled={!listPage}
                onClick={() => setListPage((p) => p - 1)}
              >
                前へ
              </button>
              <span>
                {listPage + 1} / {Math.ceil(related.length / 20)}
              </span>
              <button
                disabled={(listPage + 1) * 20 >= related.length}
                onClick={() => setListPage((p) => p + 1)}
              >
                次へ
              </button>
            </div>
          )}
        </aside>
      </div>
      {compare.length > 0 && compared.length > 0 && (
        <div className="network-comparison-bar" role="status">
          <span>
            比較する知識 {compare.length}/2：
            {compared.map((c) => c.directive.id).join(" / ")}
          </span>
          <button
            className="primary"
            disabled={compare.length !== 2}
            onClick={() => {
              if (!showCompare) setEditing(false);
              setShowCompare((v) => !v);
            }}
          >
            食い違いを比較
          </button>
          <button
            className="text-button"
            onClick={() => {
              setCompare([]);
              setShowCompare(false);
            }}
          >
            解除
          </button>
        </div>
      )}
      {showCompare && compared.length === 2 && (
        <section ref={comparisonPanel} className="panel network-comparison" aria-label="知識の比較">
          <div className="network-comparison-heading"><h2>知識を比較する</h2><button type="button" className="text-button" onClick={() => setShowCompare(false)}>閉じる</button></div>
          <div className="network-comparison-originals">
          {compared.map((c) => (
              <article key={c.id}>
                <span className="eyebrow">
                  {c.directive.id} · v{c.version}
                </span>
                <h3>{c.directive.scope}</h3>
                <p className="network-original-text" tabIndex={0}>{renderComparisonText(c.directive.text, compared)}</p>
                <details className="network-original-source"><summary>出典</summary><small>{c.directive.source}</small></details>
                {(!readOnly || localPreviewCorrection) && <button
                  className="secondary"
                  disabled={!canEdit(c)}
                  onClick={() => correction(c)}
                >
                  この知識の修正案を作成
                </button>}
              </article>
            ))}
          </div>
          {(!readOnly || workspaceCorrection || localPreviewCorrection || sourceAdviceWorkspace) ? <ComparisonAdvice
            key={compared.map(c => `${c.id}:${c.version}`).join("|")}
            cards={compared}
            canEdit={canEdit}
            request={agentRequest}
            busy={busy}
            comparisonError={comparisonAdviceError}
            command={command}
            commandError={commandError}
            workspaceMode={workspaceCorrection}
            localPreviewMode={localPreviewCorrection || localPreviewApprovalMode}
            onSave={workspaceCorrection || localPreviewCorrection ? onWorkspaceCorrectionSave : null}
            correctionDraft={correctionDraft}
            sourceReadOnlyMode={sourceAdviceWorkspace}
            user={user}
            selectedTarget={comparisonTarget}
            correctionFormDrafts={comparisonFormDrafts}
            onComparisonFormDraftChange={(key, values) => setComparisonFormDrafts(previous => ({ ...previous, [key]: values }))}
            comparisonQuestionDrafts={comparisonQuestionDrafts}
            onComparisonQuestionDraftChange={(key, value) => setComparisonQuestionDrafts(previous => ({ ...previous, [key]: value }))}
            comparisonAdviceStates={comparisonAdviceStates}
            onComparisonAdviceStateChange={(key, patch) => setComparisonAdviceStates(previous => ({ ...previous, [key]: { ...previous[key], ...patch } }))}
            onComparisonTargetChange={setComparisonTarget}
            onWorkspaceAdopt={localPreviewCorrection ? correction : null}
            onCorrectionSaved={onCorrectionSaved}
            open={open}
          /> : <p className="network-advice-readonly">取得元の原本を表示中です。版を選んで比較すると、AI参考案と修正入力を利用できます。</p>}
        </section>
      )}
      {workspaceConfirmCard && <section className="panel ledger-entry-confirm" aria-label="修正作業コピーの確認">
        <h3>{workspaceConfirmCard.directive.id} の修正作業コピー</h3>
        <p>この操作で、{workspaceConfirmCard.sourceProjectId}・{workspaceConfirmCard.ledgerVersionId}・{workspaceConfirmCard.directive.id} に限定した草案を準備します。台帳原本は変更されません。作業コピーは既存の承認タスクに送るまで承認されません。</p>
        {workspaceConfirmCard.confirmedAdvice && <p className="hint">選択中のAI参考案：{workspaceConfirmCard.confirmedAdvice.proposal.text}</p>}
        <label className="checkbox"><input type="checkbox" checked={workspaceConfirmChecked} onChange={event => setWorkspaceConfirmChecked(event.target.checked)} />この指示の修正作業コピーを作成または再利用することを確認しました。</label>
        {workspaceConfirmError && <p role="alert">{workspaceConfirmError}</p>}
        <div className="form-bottom"><button type="button" className="secondary" onClick={() => setWorkspaceConfirmCard(null)}>キャンセル</button><button type="button" className="primary" disabled={!workspaceConfirmChecked || busy} onClick={confirmCorrectionEntry}>確認して修正フォームを開く</button></div>
      </section>}
    </>
  );
}

function ComparisonAdvice({ cards, canEdit, request, busy, comparisonError, command, commandError, workspaceMode, localPreviewMode, sourceReadOnlyMode = false, user, selectedTarget = null, onComparisonTargetChange, onSave, correctionDraft, correctionFormDrafts = {}, onComparisonFormDraftChange, comparisonQuestionDrafts = {}, onComparisonQuestionDraftChange, comparisonAdviceStates = {}, onComparisonAdviceStateChange, onWorkspaceAdopt, onCorrectionSaved, open }) {
  const [targetId, setTargetId] = useState(() => (cards.find(c => c.directive.id === correctionDraft?.directiveId || c.ledgerVersionId === selectedTarget?.ledgerVersionId && c.sourceProjectId === selectedTarget?.sourceProjectId && c.directive.id === selectedTarget?.directiveId) || cards.find(canEdit) || cards[0]).id);
  const [adoptedAdvice, setAdoptedAdvice] = useState(null);
  const [previewHost, setPreviewHost] = useState(null);
  const target = cards.find(c => c.id === targetId) || cards.find(canEdit) || cards[0];
  const directive = target.pendingCorrection?.directive || target.directive;
  const localLedger = typeof target.ledgerVersionId === "string" && target.ledgerVersionId.startsWith("localpv_");
  const scopeMissing = (localLedger || target.workspaceId) && (!target.sourceProjectId || !target.directive?.id);
  const sourceAdviceScopeValid = Boolean(target.ledgerVersionId && target.sourceProjectId && target.directive?.id);
  const sourceAdviceRoleAllowed = ["designer", "senior", "supervisor"].includes(user?.role);
  const sourceAdviceApiAvailable = typeof target.ledgerVersionId === "string" && target.ledgerVersionId.length > 0;
  const rawSourceAdvice = sourceAdviceApiAvailable && sourceAdviceScopeValid && sourceAdviceRoleAllowed;
  const allowed = (canEdit(target) || rawSourceAdvice) && !comparisonError && !scopeMissing;
  const disabledReason = comparisonError || (sourceReadOnlyMode && !sourceAdviceScopeValid ? "原本の来源プロジェクトまたは指示 ID を確認できないため、AI参考案を作成できません。修正内容は手入力できます。" : sourceReadOnlyMode && !sourceAdviceApiAvailable ? "選択中の台帳版を確認できないため、AI参考案を作成できません。修正内容は手入力できます。" : sourceReadOnlyMode && !sourceAdviceRoleAllowed ? "AI参考案を作成できる権限がありません。修正内容は手入力できます。" : scopeMissing ? "来源プロジェクトまたは指示 ID を確認できないため、AI参考案は作成できません。手動修正は利用できます。" : "参考案を作成できるのは、この知識の所有者で、草案・差戻し・承認済みの状態の場合です。別の対象を選ぶか、所有者に確認してください。");
  const comparisonReason = `関連知識 ${cards.map(c => c.directive.id).join(" / ")} の食い違いを確認：\n`;
  const editable = canEdit(target) || sourceReadOnlyMode;
  const relatedDirectiveIds = cards.filter(c => c.id !== target.id).map(c => c.directive.id);
  const formContext = correctionFormContext(target, relatedDirectiveIds);
  const adviceContextKey = `${formContext}:${JSON.stringify([...relatedDirectiveIds].sort())}`;
  const saveFormDraft = values => onComparisonFormDraftChange?.(formContext, values);
  const saveQuestionDraft = value => onComparisonQuestionDraftChange?.(formContext, value);
  const saveAdviceState = patch => onComparisonAdviceStateChange?.(adviceContextKey, patch);
  const savedFormValues = correctionFormDrafts[formContext] || null;
  const adviceDraft = savedFormValues ? {
    text: savedFormValues.text,
    scope: savedFormValues.scope,
    keywords: savedFormValues.keywords.split(",").map(value => value.trim()).filter(Boolean),
    reason: savedFormValues.reason,
  } : { text: directive.text, scope: directive.scope, keywords: directive.topics, reason: target.pendingCorrection?.reason || comparisonReason };
  return <div className="network-comparison-workspace" aria-label="AI参考案と修正フォーム">
    <section className="network-comparison-advice" aria-label="比較から参考案を作成">
      <AgentAdvice
        key={JSON.stringify([target.id, target.internalProjectId || null, target.ledgerVersionId, target.sourceProjectId, target.directive.id, target.version, target.workspaceId || null])}
        placement="comparison"
        card={target}
        relatedCardIds={cards.filter(c => c.id !== target.id).map(c => c.id)}
        relatedDirectiveIds={relatedDirectiveIds}
        draft={adviceDraft}
        initialQuestion={comparisonQuestionDrafts[formContext] || ""}
        onQuestionChange={saveQuestionDraft}
        adviceState={comparisonAdviceStates[adviceContextKey] || null}
        onAdviceStateChange={saveAdviceState}
        questionEditableWhenUnavailable={sourceReadOnlyMode}
        request={request}
        busy={busy}
        generationDisabled={!allowed}
        generationDisabledReason={disabledReason}
        methodSelectionDisabled={!sourceReadOnlyMode && !allowed}
        sourceContext={rawSourceAdvice && !target.workspaceId && !target.ledgerVersionId.startsWith("localpv_") ? {
          ledgerVersionId: target.ledgerVersionId,
          sourceProjectId: target.sourceProjectId,
          directiveId: target.directive.id,
          relatedDirectiveIds,
          ...(target.workspaceId ? { workspaceId: target.workspaceId } : {}),
        } : null}
        adoptDisabled={!allowed}
        adoptDisabledReason={disabledReason}
        previewHost={previewHost}
        targetControl={<label className="network-advice-target">修正対象<select aria-label="参考案を作る対象" value={target.id} disabled={busy} onChange={event => { const nextTarget = cards.find(card => card.id === event.target.value); setAdoptedAdvice(null); setTargetId(event.target.value); if (nextTarget) onComparisonTargetChange?.({ ledgerVersionId: nextTarget.ledgerVersionId, sourceProjectId: nextTarget.sourceProjectId, directiveId: nextTarget.directive.id, relatedDirectiveIds }); }}>{cards.map(c => <option key={c.id} value={c.id}>{c.directive.id}</option>)}</select></label>}
        onAdopt={(proposal, result) => setAdoptedAdvice({ cardId: target.id, directiveId: target.directive.id, version: target.version, proposal, result })}
      />
    </section>
    {editable && (!localPreviewMode || workspaceMode || sourceReadOnlyMode) ? <section className="network-comparison-editor" aria-label="修正フォーム">
      <div className="network-comparison-preview-host" ref={setPreviewHost} />
      <CorrectionForm
        key={formContext}
        card={target}
        relatedDirectiveIds={cards.filter(c => c.id !== target.id).map(c => c.directive.id)}
        initialAdvice={adoptedAdvice?.cardId === target.id && adoptedAdvice.version === target.version
          ? adoptedAdvice
          : correctionDraft?.directiveId === target.directive.id && correctionDraft.version === target.version
            ? correctionDraft
            : null}
        savedValues={correctionFormDrafts[formContext] || null}
        onDraftChange={saveFormDraft}
        command={command}
        busy={busy}
        cancel={() => setAdoptedAdvice(null)}
        complete={result => {
          setAdoptedAdvice(null);
          (onCorrectionSaved || open)(result?.cardId || result?.id || target.id);
        }}
        comparisonReason={comparisonReason}
        commandError={commandError}
        agentRequest={request}
        workspaceMode={workspaceMode}
        localPreviewMode={localPreviewMode}
        hideAgentAdvice
        sourceReadOnlyMode={sourceReadOnlyMode && !workspaceMode}
        onPrepareWorkspace={sourceReadOnlyMode && localPreviewMode && sourceAdviceRoleAllowed && sourceAdviceScopeValid && onWorkspaceAdopt
          ? () => onWorkspaceAdopt(target, adoptedAdvice?.cardId === target.id && adoptedAdvice.version === target.version ? adoptedAdvice.proposal : null, adoptedAdvice?.cardId === target.id && adoptedAdvice.version === target.version ? adoptedAdvice.result : null)
          : null}
        onSave={onSave ? payload => onSave(target, payload) : null}
      />
    </section> : <section className="network-comparison-editor network-comparison-guide" aria-label="修正作業の案内">
      <div className="network-comparison-preview-host" ref={setPreviewHost} />
      <h3>修正を始めるには</h3>
      <p>{workspaceMode ? "この作業コピーでは選択した指示だけを編集できます。対象を確認し、権限のある作業コピーを開いてください。" : "修正フォームはこの指示の所有者が利用できます。選択中の参考案と変更内容を確認し、所有者に修正を依頼してください。"}</p>
      <p className="muted">AI参考案は入力候補です。採用しても台帳や承認状態は変わりません。</p>
    </section>}
  </div>;
}

function CorrectionForm({
  card,
  initialAdvice = null,
  savedValues = null,
  onDraftChange = null,
  command,
  busy,
  cancel,
  complete,
  comparisonReason = "",
  commandError,
  agentRequest,
  relatedCardIds = [],
  relatedDirectiveIds = [],
  adviceDisabledReason = "",
  initialQuestion = "",
  onQuestionChange = null,
  adviceState = null,
  onAdviceStateChange = null,
  workspaceMode = false,
  localPreviewMode = false,
  sourceReadOnlyMode = false,
  onPrepareWorkspace = null,
  hideAgentAdvice = false,
  onSave,
}) {
  const fieldId = useId();
  const directive = initialAdvice ? { text: initialAdvice.proposal.text, scope: initialAdvice.proposal.scope, topics: initialAdvice.proposal.keywords } : card.pendingCorrection?.directive || card.directive;
  const [text, setText] = useState(directive.text);
  const [scope, setScope] = useState(directive.scope);
  const [keywords, setKeywords] = useState(directive.topics.join(", "));
  const [reason, setReason] = useState(
    initialAdvice ? agentProposalReason(initialAdvice.proposal, initialAdvice.result) : card.pendingCorrection?.reason || comparisonReason,
  );
  const [saveError, setSaveError] = useState("");
  useEffect(() => {
    if (!initialAdvice) return;
    const adoptedValues = {
      text: initialAdvice.proposal.text,
      scope: initialAdvice.proposal.scope,
      keywords: initialAdvice.proposal.keywords.join(", "),
      reason: agentProposalReason(initialAdvice.proposal, initialAdvice.result),
    };
    setText(adoptedValues.text);
    setScope(adoptedValues.scope);
    setKeywords(adoptedValues.keywords);
    setReason(adoptedValues.reason);
    onDraftChange?.(adoptedValues);
    setSaveError("");
  }, [initialAdvice]);
  useEffect(() => {
    if (!savedValues) return;
    setText(savedValues.text);
    setScope(savedValues.scope);
    setKeywords(savedValues.keywords);
    setReason(savedValues.reason);
  }, [savedValues]);
  function changeDraft(field, value) {
    const values = { text, scope, keywords, reason, [field]: value };
    ({ text: setText, scope: setScope, keywords: setKeywords, reason: setReason })[field](value);
    onDraftChange?.(values);
  }
  async function submit(event) {
    event.preventDefault();
    if (sourceReadOnlyMode || localPreviewMode && !workspaceMode) return;
    setSaveError("");
    const payload = {
      text,
      scope,
      keywords: keywords
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean),
      reason,
    };
    const result = onSave ? await onSave(payload) : await command("correct", {
      id: card.id,
      version: card.version,
      ...payload,
    });
    if (result) complete(result);
    else
      setSaveError(
        "保存できませんでした。入力内容と下記のエラーを確認してください。",
      );
  }
  return (
    <form className="correction-form" onSubmit={submit}>
      <h3>{workspaceMode ? "作業コピーに修正を保存" : "修正案を作成"}</h3>
      {initialAdvice && <p className="hint" role="status">選択したAI参考案を入力欄へ反映しました。まだ保存されていません。内容を確認してから承認経路へ進んでください。</p>}
      {sourceReadOnlyMode && <p className="network-source-draft-note" role="status">{localPreviewMode ? "ここでの入力は未保存の下書きです。原本・承認履歴は変更されません。選択した版・来源プロジェクト・指示 ID の作業コピーを確認してから保存できます。" : "ここでの入力は未保存の下書きです。原本・承認履歴は変更されません。現在の v2 API は指示単位の作業コピーを作成できないため、この原本画面からは保存できません。"}</p>}
      <p className="muted">{sourceReadOnlyMode
        ? "入力内容は比較画面内の一時下書きです。保存と承認は行えません。"
        : localPreviewMode && !workspaceMode
        ? "提案と手入力はまだ未保存です。上の確認で版・来源プロジェクト・指示 ID に限定した作業コピーを準備してから保存できます。"
        : workspaceMode
        ? localPreviewMode ? "原本の指示と修正案を選択版の作業コピーへ保存します。原本と既存の承認履歴は変更されず、保存後に既存の承認タスクを開きます。"
          : "修正はこの版の作業コピーだけに保存されます。原本と承認済み記録は変更されず、この操作で承認されることもありません。"
        : "保存後、承認経路の設定へ進みます。最終承認が完了すると台帳原文へ反映されます。修正理由だけでなく、本文・適用範囲・キーワードのいずれかを変更してください。"}</p>
      {(!workspaceMode || localPreviewMode) && !hideAgentAdvice && <AgentAdvice
        card={card}
        relatedCardIds={relatedCardIds}
        relatedDirectiveIds={relatedDirectiveIds}
        initialQuestion={initialQuestion}
        onQuestionChange={onQuestionChange}
        adviceState={adviceState}
        onAdviceStateChange={onAdviceStateChange}
        request={agentRequest}
        busy={busy}
        generationDisabled={Boolean(adviceDisabledReason)}
        generationDisabledReason={adviceDisabledReason}
        draft={{ text, scope, keywords: keywords.split(",").map((value) => value.trim()).filter(Boolean), reason }}
        onAdopt={(proposal, result) => {
          const adopted = { text: proposal.text, scope: proposal.scope, keywords: proposal.keywords.join(", "), reason: agentProposalReason(proposal, result) };
          setText(adopted.text); setScope(adopted.scope); setKeywords(adopted.keywords); setReason(adopted.reason);
          onDraftChange?.(adopted);
          setSaveError("");
        }}
      />}
      <label>
        <span id={`${fieldId}-text-label`}>修正後の指示</span>
        <textarea
          aria-labelledby={`${fieldId}-text-label`}
          rows={5}
          maxLength={12000}
          value={text}
          onChange={(event) => changeDraft("text", event.target.value)}
          required
        />
      </label>
      <label>
        <span id={`${fieldId}-scope-label`}>適用範囲</span>
        <input
          aria-labelledby={`${fieldId}-scope-label`}
          maxLength={500}
          value={scope}
          onChange={(event) => changeDraft("scope", event.target.value)}
          required
        />
      </label>
      <label>
        <span id={`${fieldId}-keywords-label`}>キーワード</span>
        <input
          aria-labelledby={`${fieldId}-keywords-label`}
          value={keywords}
          onChange={(event) => changeDraft("keywords", event.target.value)}
          placeholder="カンマ区切り"
        />
      </label>
      <label>
        <span id={`${fieldId}-reason-label`}>修正理由</span>
        <textarea
          aria-labelledby={`${fieldId}-reason-label`}
          rows={3}
          maxLength={2000}
          value={reason}
          onChange={(event) => changeDraft("reason", event.target.value)}
          required
        />
      </label>
      {(saveError || commandError) && (
        <div role="alert" className="correction-error">
          {commandError || saveError}
        </div>
      )}
      <div className="inspector-actions">
        <button type="button" className="text-button" onClick={cancel}>
          キャンセル
        </button>
        {onPrepareWorkspace && <button type="button" className="primary" disabled={busy || !text.trim() || !scope.trim() || !reason.trim()} onClick={onPrepareWorkspace}>確認して作業コピーを準備</button>}
        {!sourceReadOnlyMode && <button
          className="primary"
          disabled={busy || !text.trim() || !scope.trim() || !reason.trim() || localPreviewMode && !workspaceMode}
        >
          <Check size={16} />
          {localPreviewMode ? "保存して承認タスクを開く" : workspaceMode ? "作業コピーに保存" : "保存して承認経路を設定"}
        </button>}
      </div>
    </form>
  );
}

function useFocusTransition(target, selected) {
  const [positions, setPositions] = useState(target);
  const displayed = useRef(target),
    previousSelection = useRef(selected);
  useEffect(() => {
    const animate =
      previousSelection.current !== selected &&
      !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    previousSelection.current = selected;
    if (!animate) {
      displayed.current = target;
      setPositions(target);
      return;
    }
    const from = displayed.current,
      start = performance.now();
    let frame;
    function tick(now) {
      const t = Math.min(1, (now - start) / 420),
        ease = 1 - Math.pow(1 - t, 3);
      const next = new Map(
        [...target].map(([id, p]) => {
          const old = from.get(id) || p;
          return [
            id,
            {
              ...p,
              x: old.x + (p.x - old.x) * ease,
              y: old.y + (p.y - old.y) * ease,
              radius: old.radius + (p.radius - old.radius) * ease,
              opacity: old.opacity + (p.opacity - old.opacity) * ease,
            },
          ];
        }),
      );
      displayed.current = next;
      setPositions(next);
      if (t < 1) frame = requestAnimationFrame(tick);
    }
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [target, selected]);
  // A new neighborhood may replace nodes before the next effect runs.
  return new Map([...target].map(([id, p]) => [id, positions.get(id) || p]));
}
