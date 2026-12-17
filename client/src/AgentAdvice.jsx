import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { Lightbulb, RefreshCw, Check, AlertTriangle } from "lucide-react";
import "./AgentAdvice.css";

const METHOD_LABELS = { direct: "直接比較", memgpt: "MemGPT型", ga: "GA型" };
const DEFAULT_METHODS = [
  { id: "direct", label: "直接比較", description: "対象と関連知識をまとめて確認" },
  { id: "memgpt", label: "MemGPT型", description: "必要な履歴を選び、追加で参照" },
  { id: "ga", label: "GA型", description: "記録を振り返り、修正方針を検討" },
];
const JUDGMENTS = {
  conflict: "食い違いの可能性",
  scope_difference: "適用条件の違い",
  updated: "後続の変更",
  consistent: "大きな食い違いなし",
  insufficient: "判断材料が不足",
};
const valueText = (value) =>
  typeof value === "string" ? value : value?.label || value?.detail || "";
const methodLabel = (id) => METHOD_LABELS[id] || id;

export function agentProposalReason(proposal, result) {
  const note = `\n\n[AI参考案：${methodLabel(result.method)} / ${String(result.model || "").slice(0, 160)} / ${String(result.runId || "").slice(0, 80)}]`;
  return proposal.reason.slice(0, Math.max(0, 2000 - note.length)) + note;
}

// A compact before/after highlight, with Unicode code points kept intact.
function difference(before, after) {
  const a = Array.from(before || ""), b = Array.from(after || "");
  let start = 0, end = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  while (end < a.length - start && end < b.length - start && a[a.length - end - 1] === b[b.length - end - 1]) end++;
  return {
    before: [a.slice(0, start).join(""), a.slice(start, a.length - end).join(""), end ? a.slice(-end).join("") : ""],
    after: [b.slice(0, start).join(""), b.slice(start, b.length - end).join(""), end ? b.slice(-end).join("") : ""],
  };
}

function ChangePreview({ title, before, after }) {
  const changed = before !== after;
  const parts = difference(before, after);
  return <section className="agent-field-preview">
    <h5>{title}<span>{changed ? "変更あり" : "変更なし"}</span></h5>
    <div className="agent-before-after">
      <div><small>台帳の原文</small><p>{parts.before[0]}{parts.before[1] && <del>{parts.before[1]}</del>}{parts.before[2] || (!before ? "（なし）" : "")}</p></div>
      <div><small>AIの参考案</small><p>{parts.after[0]}{parts.after[1] && <ins>{parts.after[1]}</ins>}{parts.after[2] || (!after ? "（なし）" : "")}</p></div>
    </div>
  </section>;
}

function ResultEvidence({ result }) {
  const evidence = Array.isArray(result.evidence) ? result.evidence : [];
  const uncertainties = (result.uncertainties || []).map(valueText).filter(Boolean);
  const checks = (result.checks || []).map(valueText).filter(Boolean);
  return <>
    {uncertainties.length > 0 && <div className="agent-questions"><h5>まだ確認が必要なこと</h5><ul>{uncertainties.map((value, i) => <li key={i}>{value}</li>)}</ul></div>}
    {checks.length > 0 && <div className="agent-checks"><h5>修正前の確認事項</h5><ul>{checks.map((value, i) => <li key={i}>{value}</li>)}</ul></div>}
    <details className="agent-evidence"><summary>参照した根拠（{evidence.length}件）</summary>
      {evidence.length ? evidence.map((item, index) => <article key={`${item.memoryId || item.cardId}-${index}`}>
        <strong>{item.directiveId || item.label || "参照資料"}</strong>
        <small>{[item.label, item.version != null ? `v${item.version}` : null].filter(Boolean).join(" · ")}</small>
        <blockquote>{item.excerpt}</blockquote>
        {(item.excerptTruncated || item.truncated) && <p className="agent-excerpt-note">原文の一部を表示。省略部分も確認してください。</p>}
        {item.source && <p>出典：{item.source}</p>}
      </article>) : <p>引用できる根拠はありません。原資料を確認してください。</p>}
    </details>
    <details className="agent-trace"><summary>処理の流れ・実行情報</summary>
      <ol>{(result.trace || []).map((step, index) => <li key={`${step.step}-${index}`}><b>{step.label}</b>{step.detail && <p>{step.detail}</p>}{step.ids?.length > 0 && <small>参照：{step.ids.join(" / ")}</small>}
        {step.scores?.length > 0 && <div className="agent-score-scroll"><table className="agent-scores"><caption>検索の順位付けに使った値（正しさの確率ではありません）</caption><thead><tr><th>記憶</th><th>関連性</th><th>重要度</th><th>新しさ</th><th>合計</th></tr></thead><tbody>{step.scores.map((score, scoreIndex) => <tr key={`${score.memoryId}-${scoreIndex}`}><th scope="row">{score.memoryId}</th>{["relevance", "importance", "recency", "total"].map((key) => <td key={key}>{Number.isFinite(score[key]) ? score[key].toFixed(2) : "—"}</td>)}</tr>)}</tbody></table></div>}
      </li>)}</ol>
      <p>モデル：{result.model || "未指定"}／呼出し：{result.usage?.calls ?? "—"}回</p>
      {Number.isFinite(result.usage?.elapsedMs) && <p>処理時間：{(result.usage.elapsedMs / 1000).toFixed(1)}秒</p>}
      <p className="agent-run-id">実行ID：{result.runId}</p>
    </details>
  </>;
}

export default function AgentAdvice({
  card, relatedCardIds = [], draft, request, onAdopt, busy = false,
  placement = "editor", adoptDisabled = false, adoptDisabledReason = "",
  generationDisabled = false, generationDisabledReason = "",
  targetControl = null,
}) {
  const fieldId = useId();
  const comparison = placement === "comparison";
  const [config, setConfig] = useState(null);
  const [configError, setConfigError] = useState("");
  const [selectedMethods, setSelectedMethods] = useState(() => comparison ? DEFAULT_METHODS.map((method) => method.id) : ["direct"]);
  const [question, setQuestion] = useState("");
  const [runs, setRuns] = useState({});
  const [previewMethod, setPreviewMethod] = useState(() => comparison ? null : "direct");
  const [generating, setGenerating] = useState(false);
  const [adoptedRunId, setAdoptedRunId] = useState(null);
  const active = useRef({ sequence: 0, controller: null });
  const mounted = useRef(true);
  const related = [...new Set(relatedCardIds.filter((id) => id !== card.id))].sort();
  const inputKey = JSON.stringify({ cardId: card.id, version: card.version, relatedCardIds: related, draft, question });
  const latestInputKey = useRef(inputKey);
  latestInputKey.current = inputKey;
  const methods = useMemo(() => {
    const configured = config?.methods?.filter((method) => Object.hasOwn(METHOD_LABELS, method.id));
    return configured?.length ? configured : DEFAULT_METHODS;
  }, [config]);
  const enabled = Boolean(config?.enabled && request);
  const localPreview = typeof location !== "undefined" && ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      active.current.sequence++;
      active.current.controller?.abort();
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let current = true;
    setConfig(null);
    setConfigError("");
    if (!request) {
      setConfig({ enabled: false, reason: "AI参考案の接続が設定されていません。" });
      return () => { current = false; };
    }
    request("/agent-advice/config", { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]) })
      .then((value) => { if (current) setConfig(value); })
      .catch((error) => { if (current && !controller.signal.aborted) setConfigError(error.message || "AI設定を確認できませんでした。"); });
    return () => { current = false; controller.abort(); };
  }, [request]);

  function toggleMethod(id) {
    setSelectedMethods((values) => values.includes(id) ? values.filter((value) => value !== id) : [...values, id]);
  }

  async function generate() {
    const ids = selectedMethods.filter((id) => methods.some((method) => method.id === id));
    if (!enabled || generationDisabled || generating || busy || !ids.length) return;
    active.current.controller?.abort();
    const controller = new AbortController();
    const sequence = ++active.current.sequence;
    active.current.controller = controller;
    const snapshotKey = inputKey;
    const payload = { cardId: card.id, version: card.version, relatedCardIds: related, draft: structuredClone(draft), question };
    setGenerating(true);
    setAdoptedRunId(null);
    setPreviewMethod(comparison ? null : ids[0]);
    const serial = config.executionMode === "serial";
    const requestTimeout = Number.isFinite(config.requestTimeoutMs) ? Math.min(365000, Math.max(95000, config.requestTimeoutMs)) : 95000;
    setRuns(Object.fromEntries(ids.map((method) => [method, { status: serial ? "queued" : "pending", inputKey: snapshotKey }])));
    const isCurrent = () => mounted.current && active.current.sequence === sequence && !controller.signal.aborted;
    const runMethod = async (method) => {
      if (!isCurrent()) return;
      setRuns(previous => ({ ...previous, [method]: { status: "pending", inputKey: snapshotKey } }));
      try {
        const result = await request("/agent-advice", {
          method: "POST",
          body: JSON.stringify({ ...payload, method }),
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(requestTimeout)]),
        });
        if (!isCurrent()) return;
        if (!result || result.method !== method || typeof result.summary !== "string" || result.baseVersion !== card.version) throw new Error("参考案の応答形式を確認できませんでした。再実行してください。");
        setRuns((previous) => ({ ...previous, [method]: { status: "completed", result, inputKey: snapshotKey } }));
      } catch (error) {
        if (!isCurrent()) return;
        setRuns((previous) => ({ ...previous, [method]: { status: "error", error: error.message || "参考案を作成できませんでした。", inputKey: snapshotKey } }));
      }
    };
    if (serial) {
      for (const method of ids) {
        if (!isCurrent()) break;
        await runMethod(method);
      }
    } else await Promise.allSettled(ids.map(runMethod));
    if (isCurrent()) setGenerating(false);
  }

  function cancelGeneration() {
    active.current.sequence++;
    active.current.controller?.abort();
    setGenerating(false);
    setRuns(previous => Object.fromEntries(Object.entries(previous).map(([method, run]) => [method, ["pending", "queued"].includes(run.status) ? { ...run, status: "cancelled" } : run])));
  }

  const preview = runs[previewMethod];
  const result = preview?.status === "completed" ? preview.result : null;
  const stale = Boolean(preview && preview.inputKey !== inputKey);
  const proposal = result?.proposal;
  const hasChange = Boolean(proposal && (
    proposal.text !== card.directive.text || proposal.scope !== card.directive.scope ||
    JSON.stringify(proposal.keywords) !== JSON.stringify(card.directive.topics)
  ));
  const adopted = result?.runId === adoptedRunId;
  const anyStale = Object.values(runs).some((run) => run.inputKey !== inputKey && run.result?.runId !== adoptedRunId);

  function adopt() {
    if (!result || !proposal || !hasChange || busy || adoptDisabled || !onAdopt || preview.inputKey !== latestInputKey.current || adopted) return;
    setAdoptedRunId(result.runId);
    onAdopt(proposal, result);
  }

  return <section className={`agent-advice${comparison ? " agent-advice-comparison" : ""}`} aria-labelledby={`${fieldId}-title`}>
    <div className="agent-action-row">
      <h4 id={`${fieldId}-title`}><Lightbulb size={16} />AI参考案</h4>
      <span className="agent-connection-status" role="status" title={enabled ? config.model : ""}>{enabled ? config.model || "モデル設定済み" : configError ? "接続確認に失敗" : config ? "AI未接続" : "接続を確認中…"}</span>
      {enabled && <>
        {targetControl}
        <button type="button" className="secondary agent-generate" disabled={generationDisabled || generating || busy || !selectedMethods.length} onClick={generate}>
          <RefreshCw size={14} className={generating ? "agent-spinning" : ""} />{generating ? "作成中…" : "AI参考案を作成"}
        </button>
        {generating && <button type="button" className="text-button" onClick={cancelGeneration}>生成を中止</button>}
      </>}
      {!enabled && (config || configError) && <details className="agent-connection-help"><summary>接続方法</summary>
        <p>{configError || config?.reason || "モデルの接続先とモデル名を確認してください。"}</p>
        {localPreview && <><p>本機のOllamaを起動して、プレビューを再起動すると利用できるモデルを確認します。モデルが複数ある場合は、使うモデル名を指定してください。</p><code>npm run preview:ollama -- モデル名 --port {location.port || "3007"}</code><p>モデル名は <code>ollama list</code> で確認できます。会社のモデル接続情報はサーバー側の設定を使用します。</p></>}
      </details>}
    </div>
    {enabled && generationDisabled && generationDisabledReason && <p className="agent-permission-note" role="status">{generationDisabledReason}</p>}
    {enabled && !generationDisabled && <details className="agent-options"><summary>方法・確認事項</summary>
      <p className="agent-method-note">{selectedMethods.length}方式を実行します。MemGPT型・GA型（Generative Agents）は、それぞれの記憶の扱いを取り入れた軽量実装です。</p>
      <fieldset className="agent-methods" disabled={generating || busy}>
      <legend>比較する方法</legend>
      {methods.map((method) => <label key={method.id}>
        <input type="checkbox" checked={selectedMethods.includes(method.id)} onChange={() => toggleMethod(method.id)} />
        <span><b>{methodLabel(method.id)}</b><small>{method.description}</small></span>
      </label>)}
      <button type="button" className="text-button" onClick={() => setSelectedMethods(methods.map((method) => method.id))}>3方式を選択</button>
      </fieldset>
      <label className="agent-question" htmlFor={`${fieldId}-question`}>特に確認したいこと（任意）
        <textarea id={`${fieldId}-question`} rows={2} maxLength={1000} value={question} disabled={busy} onChange={(event) => setQuestion(event.target.value)} placeholder="例：適用条件の違いか、後続の更新かを確認" />
      </label>
    </details>}
    {generating && <p className="agent-wait" role="status">{config.executionMode === "serial" ? "本機のモデルで1方式ずつ実行しています。完了した結果から表示します。" : "完了した結果から表示します。"}</p>}
    {anyStale && <p className="agent-stale" role="status"><AlertTriangle size={15} />入力や比較対象が変わりました。現在の入力で再生成すると、参考案を反映できます。</p>}
    {Object.keys(runs).length > 0 && <div className="agent-results" aria-label="方法ごとの参考案">
      {methods.filter((method) => runs[method.id]).map((method) => {
        const run = runs[method.id];
        return <article key={method.id} className={`agent-result ${run && previewMethod === method.id ? "selected" : ""}`} aria-label={`${methodLabel(method.id)}の結果`}>
          <div className="agent-result-title"><h5>{methodLabel(method.id)}</h5>{run?.status === "completed" && <span>{JUDGMENTS[run.result.classification] || "確認が必要"}</span>}</div>
          {run?.status === "queued" && <p role="status">実行待ち</p>}
          {run?.status === "pending" && <p role="status">作成中…</p>}
          {run?.status === "cancelled" && <p>中止しました。</p>}
          {run?.status === "error" && <p className="agent-error" role="alert">{run.error}</p>}
          {run?.status === "completed" && <>
            <p className="agent-result-summary">{run.result.summary}</p>
            {comparison && (run.result.proposal ? <div className="agent-proposal-summary" aria-label={`${methodLabel(method.id)}の修正参考案`}>
              <h6>修正後の本文</h6><p className="agent-proposal-text">{run.result.proposal.text}</p>
              <h6>適用範囲</h6><p>{run.result.proposal.scope}</p>
              <h6>修正理由</h6><p>{run.result.proposal.reason}</p>
            </div> : <p className="agent-no-proposal">この方法から本文の修正案は出ていません。判断と確認事項を参照してください。</p>)}
            {run.inputKey !== inputKey && <p className="agent-result-outdated">変更前の条件で作成した参考案です。</p>}
            <div className="agent-result-actions"><button type="button" className="text-button" aria-pressed={previewMethod === method.id} onClick={() => setPreviewMethod(method.id)}>{methodLabel(method.id)}の詳細・変更案を見る</button>{run.result.cacheHit && <small>同条件の結果を再表示</small>}</div>
          </>}
        </article>;
      })}
    </div>}
    {result && <section className="agent-selected-preview" aria-label={`${methodLabel(result.method)}の変更プレビュー`}>
      <h4>変更プレビュー · {methodLabel(result.method)}</h4>
      <p className="agent-preview-caption">承認前の台帳 v{card.version} と比較します。</p>
      {proposal ? <>
        <ChangePreview title="本文" before={card.directive.text} after={proposal.text} />
        <ChangePreview title="適用範囲" before={card.directive.scope} after={proposal.scope} />
        <ChangePreview title="キーワード" before={card.directive.topics.join(" / ")} after={proposal.keywords.join(" / ")} />
        <div className="agent-reason"><h5>修正理由の案</h5><p>{proposal.reason}</p></div>
      </> : <p className="agent-no-proposal">本文の修正案はありません。判断と確認事項を参考にしてください。</p>}
      <ResultEvidence result={result} />
      {proposal && <div className="agent-adopt">
        <p>{comparison ? "この案を選ぶと、本文・適用範囲・キーワード・修正理由を入れたフォームが開きます。保存して承認へ進むまでは台帳は変わりません。" : "反映すると、本文・適用範囲・キーワード・修正理由の入力欄がこの案に置き換わります。"}</p>
        <button type="button" className="secondary" disabled={busy || stale || adopted || !hasChange || adoptDisabled || !onAdopt} onClick={adopt}><Check size={15} />{adopted ? "入力欄へ反映済み" : comparison ? "この案で修正フォームを開く" : "この案を入力欄に反映"}</button>
        {adoptDisabled && adoptDisabledReason && <p>{adoptDisabledReason}</p>}
        {!hasChange && <p>原文と同じため、反映する変更はありません。</p>}
        {adopted && <p role="status">{comparison ? "修正フォームに反映しました。内容を確認・調整してから保存し、承認経路へ進んでください。" : "入力欄に反映しました。内容を確認してから、下の保存ボタンで承認経路へ進んでください。"}</p>}
      </div>}
    </section>}
  </section>;
}
