import React, { useMemo, useRef, useState } from 'react';
import { ArrowRight, Check, GitFork, Search, ZoomIn, ZoomOut } from 'lucide-react';

const WIDTH = 960;
const HEIGHT = 580;
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const keywordLabel = value => String(value).replace(/\s+/g, ' ').trim();
const stableNumber = value => [...String(value)].reduce((total, char) => ((total * 31) + char.charCodeAt(0)) >>> 0, 0);

export function buildKnowledgeGraph(cards) {
    const knowledge = cards.filter(card => card.directive);
    const keywordMap = new Map();
    const edges = [];
    knowledge.forEach(card => {
        const keywords = [...new Set([...(card.directive.topics || []), ...(card.directive.match || [])].map(keywordLabel).filter(Boolean))];
        keywords.forEach(label => {
            if (!keywordMap.has(label)) keywordMap.set(label, { id: `keyword:${label}`, type: 'keyword', label, cardIds: [] });
            keywordMap.get(label).cardIds.push(card.id);
            edges.push({ source: `keyword:${label}`, target: card.id });
        });
    });
    const keywords = [...keywordMap.values()].sort((a, b) => b.cardIds.length - a.cardIds.length || a.label.localeCompare(b.label, 'ja'));
    const nodeCards = knowledge.map((card, index) => ({
        id: card.id,
        type: 'knowledge',
        label: card.directive.id,
        title: card.title,
        status: card.status,
        version: card.version,
        frequency: edges.filter(edge => edge.target === card.id).length,
        angle: (index * GOLDEN_ANGLE) % (Math.PI * 2)
    }));
    const keywordNodes = keywords.map((node, index) => ({
        ...node,
        frequency: node.cardIds.length,
        angle: (index * GOLDEN_ANGLE + 1.2) % (Math.PI * 2)
    }));
    return {
        cards: nodeCards,
        keywords: keywordNodes,
        edges,
        nodes: [...nodeCards, ...keywordNodes]
    };
}

function connectedNeighborhood(graph, selectedId) {
    const direct = new Set();
    const selectedEdges = graph.edges.filter(edge => edge.source === selectedId || edge.target === selectedId);
    selectedEdges.forEach(edge => {
        direct.add(edge.source);
        direct.add(edge.target);
    });
    const nearKnowledge = new Set();
    direct.forEach(id => {
        const node = graph.nodes.find(item => item.id === id);
        if (node?.type === 'knowledge') nearKnowledge.add(id);
        if (node?.type === 'keyword') node.cardIds.forEach(cardId => nearKnowledge.add(cardId));
    });
    selectedEdges.forEach(edge => {
        if (edge.source === selectedId || edge.target === selectedId) return;
        nearKnowledge.add(edge.source);
        nearKnowledge.add(edge.target);
    });
    const near = new Set(direct);
    nearKnowledge.forEach(id => near.add(id));
    near.delete(selectedId);
    return near;
}

function graphPositions(graph, selectedId, overrides) {
    const near = selectedId ? connectedNeighborhood(graph, selectedId) : new Set();
    const selected = graph.nodes.find(node => node.id === selectedId);
    const positions = new Map();
    const farNodes = graph.nodes.filter(node => node.id !== selectedId && !near.has(node.id));
    const nearNodes = graph.nodes.filter(node => near.has(node.id));
    const maximumFrequency = Math.max(1, ...graph.nodes.map(node => node.frequency));

    function place(node, x, y, distance = 'base') {
        const override = overrides[node.id];
        const baseRadius = node.type === 'keyword' ? 8 : 10;
        positions.set(node.id, {
            x: override?.x ?? x,
            y: override?.y ?? y,
            radius: (baseRadius + Math.sqrt(node.frequency) * (node.type === 'keyword' ? 3.3 : 2.5) + (node.id === selectedId ? 5 : 0)),
            distance
        });
    }

    if (selected) place(selected, WIDTH / 2, HEIGHT / 2, 'selected');
    nearNodes.forEach((node, index) => {
        const angle = nearNodes.length === 1 ? -Math.PI / 2 : index / nearNodes.length * Math.PI * 2 - Math.PI / 2;
        const radius = 125 + (node.type === 'knowledge' ? 28 : 0);
        place(node, WIDTH / 2 + Math.cos(angle) * radius, HEIGHT / 2 + Math.sin(angle) * radius * .72, 'near');
    });
    farNodes.forEach((node, index) => {
        const weight = Math.max(.12, node.frequency / maximumFrequency);
        const ring = selected ? 365 : 120 + (1 - weight) * 300;
        const angle = selected
            ? index / Math.max(farNodes.length, 1) * Math.PI * 2 - Math.PI / 2
            : node.angle + (stableNumber(node.id) % 13) / 100;
        const jitter = (stableNumber(node.id) % 48) - 24;
        place(node, WIDTH / 2 + Math.cos(angle) * (ring + jitter), HEIGHT / 2 + Math.sin(angle) * (ring * .58 + jitter * .4), selected ? 'far' : 'base');
    });
    return { positions, near, maximumFrequency };
}

function short(value, length = 16) {
    const text = String(value || '');
    return text.length > length ? `${text.slice(0, length)}…` : text;
}

export default function KnowledgeGraph({ cards, directiveIds, clearFilter, user, command, busy, open }) {
    const [query, setQuery] = useState('');
    const [selected, setSelected] = useState(null);
    const [editing, setEditing] = useState(false);
    const [view, setView] = useState({ x: 0, y: 0, scale: 1 });
    const [overrides, setOverrides] = useState({});
    const svg = useRef(null);
    const pan = useRef(null);
    const nodeDrag = useRef(null);
    const movedNode = useRef(false);
    const visibleCards = useMemo(() => cards.filter(card => {
        if (!card.directive || (directiveIds && !directiveIds.has(card.directive.id))) return false;
        const haystack = [card.title, card.directive.id, card.directive.text, card.directive.scope, ...card.directive.topics, ...(card.directive.match || [])].join(' ').toLowerCase();
        return haystack.includes(query.trim().toLowerCase());
    }), [cards, directiveIds, query]);
    const graph = useMemo(() => buildKnowledgeGraph(visibleCards), [visibleCards]);
    const selectedNode = graph.nodes.find(node => node.id === selected);
    const selectedCard = selectedNode?.type === 'knowledge' ? visibleCards.find(card => card.id === selectedNode.id) : null;
    const selectedKeyword = selectedNode?.type === 'keyword' ? selectedNode : null;
    const relatedCards = selectedKeyword
        ? visibleCards.filter(card => selectedKeyword.cardIds.includes(card.id))
        : selectedCard
            ? visibleCards.filter(card => card.id !== selectedCard.id && [...new Set([...(card.directive?.topics || []), ...(card.directive?.match || [])])].some(keyword =>
                [...new Set([...(selectedCard.directive.topics || []), ...(selectedCard.directive.match || [])])].includes(keyword)))
            : [];
    const { positions, near } = graphPositions(graph, selected, overrides);
    function choose(nodeId) { if (movedNode.current) return; setSelected(nodeId); setOverrides({}); setEditing(false); }
    function zoom(delta) { setView(current => ({ ...current, scale: clamp(current.scale + delta, .55, 2.4) })); }
    function wheel(event) {
        event.preventDefault();
        zoom(event.deltaY < 0 ? .1 : -.1);
    }
    function pointerDown(event) {
        if (event.button !== 0 || nodeDrag.current) return;
        pan.current = { x: event.clientX, y: event.clientY, startX: view.x, startY: view.y };
        event.currentTarget.setPointerCapture(event.pointerId);
    }
    function pointerMove(event) {
        if (nodeDrag.current && svg.current) {
            const bounds = svg.current.getBoundingClientRect();
            const svgX = (event.clientX - bounds.left) / bounds.width * WIDTH;
            const svgY = (event.clientY - bounds.top) / bounds.height * HEIGHT;
            const worldX = (svgX - view.x) / view.scale;
            const worldY = (svgY - view.y) / view.scale;
            const distance = Math.hypot(event.clientX - nodeDrag.current.clientX, event.clientY - nodeDrag.current.clientY);
            if (distance > 3) movedNode.current = true;
            setOverrides(current => ({
                ...current,
                [nodeDrag.current.id]: {
                    x: worldX - nodeDrag.current.offsetX,
                    y: worldY - nodeDrag.current.offsetY
                }
            }));
            return;
        }
        if (!pan.current) return;
        setView(current => ({
            ...current,
            x: pan.current.startX + event.clientX - pan.current.x,
            y: pan.current.startY + event.clientY - pan.current.y
        }));
    }
    function pointerUp() {
        pan.current = null;
        nodeDrag.current = null;
        setTimeout(() => { movedNode.current = false; }, 0);
    }
    function startNodeDrag(event, node) {
        if (event.button !== 0 || !svg.current) return;
        event.stopPropagation();
        const position = positions.get(node.id);
        const bounds = svg.current.getBoundingClientRect();
        const svgX = (event.clientX - bounds.left) / bounds.width * WIDTH;
        const svgY = (event.clientY - bounds.top) / bounds.height * HEIGHT;
        nodeDrag.current = {
            id: node.id,
            clientX: event.clientX,
            clientY: event.clientY,
            offsetX: (svgX - view.x) / view.scale - position.x,
            offsetY: (svgY - view.y) / view.scale - position.y
        };
        event.currentTarget.setPointerCapture(event.pointerId);
    }
    return <>
        <div className="page-heading graph-heading"><div><h1>知識ネットワーク</h1><p>接続の多い重要ノードを大きく表示。選択したノードと近い知識を中央へ集め、ノードは個別にドラッグできます。</p></div><button className="secondary" onClick={() => { setQuery(''); setSelected(null); setOverrides({}); setView({ x: 0, y: 0, scale: 1 }); }}>表示をリセット</button></div>
        <div className="graph-toolbar">
            <label className="search"><Search size={18} /><input aria-label="知識ネットワークを検索" placeholder="指示 ID・内容・キーワードで検索" value={query} onChange={event => { setQuery(event.target.value); setSelected(null); setOverrides({}); }} /></label>
            <div className="graph-stats"><span><b>{visibleCards.length}</b> 知識</span><span><b>{graph.keywords.length}</b> キーワード</span><span><b>{graph.edges.length}</b> 関連</span></div>
        </div>
        {directiveIds && <div className="hint import-filter"><span>今回の台帳に含まれる知識を表示中</span><button type="button" className="text-button" onClick={clearFilter}>すべての知識ネットワークを表示</button></div>}
        <div className="graph-layout">
            <section className="panel graph-canvas-wrap" aria-label="知識ネットワーク図">
                {!visibleCards.length ? <div className="empty"><GitFork size={32} /><p>{query ? '該当する知識がありません' : '台帳から取り込まれた知識がありません'}</p></div> : <svg ref={svg} className="knowledge-graph" viewBox={`0 0 ${WIDTH} ${HEIGHT}`} onWheel={wheel} onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerUp} onPointerCancel={pointerUp}>
                    <defs><pattern id="graph-grid" width="24" height="24" patternUnits="userSpaceOnUse"><circle cx="1" cy="1" r="1" fill="#dce6e8" /></pattern></defs>
                    <rect width={WIDTH} height={HEIGHT} fill="url(#graph-grid)" />
                    <g transform={`translate(${view.x} ${view.y}) scale(${view.scale})`}>
                        {graph.edges.map((edge, index) => {
                            const from = positions.get(edge.source), to = positions.get(edge.target);
                            const active = edge.source === selected || edge.target === selected;
                            const focused = selected && (near.has(edge.source) || near.has(edge.target));
                            return <line key={`${edge.source}-${edge.target}-${index}`} className={`graph-edge${active ? ' active' : ''}${selected && !focused ? ' distant' : ''}`} x1={from.x} y1={from.y} x2={to.x} y2={to.y} />;
                        })}
                        {graph.nodes.map(node => {
                            const pos = positions.get(node.id);
                            const active = node.id === selected;
                            return <g
                                key={node.id}
                                className={`graph-node ${node.type} ${active ? 'selected' : ''} ${selected && near.has(node.id) ? 'near' : selected && node.id !== selected ? 'distant' : ''} ${node.status || ''}`}
                                transform={`translate(${pos.x} ${pos.y})`}
                                role="button"
                                tabIndex={0}
                                aria-label={`${node.type === 'keyword' ? 'キーワード' : '知識'} ${node.label}`}
                                onPointerDown={event => startNodeDrag(event, node)}
                                onClick={event => { event.stopPropagation(); choose(node.id); }}
                                onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); choose(node.id); } }}
                            >
                                <circle r={pos.radius} />
                                <text x={0} y={pos.radius + 14} textAnchor="middle">{short(node.label, node.type === 'keyword' ? 20 : 18)}</text>
                                {node.frequency > 1 && <title>{`${node.label}: ${node.frequency} 件の関連`}</title>}
                                {node.type === 'knowledge' && <title>{node.title}</title>}
                            </g>;
                        })}
                    </g>
                </svg>}
                <div className="graph-controls"><button className="icon-button" aria-label="縮小" onClick={() => zoom(-.15)}><ZoomOut size={17} /></button><span>{Math.round(view.scale * 100)}%</span><button className="icon-button" aria-label="拡大" onClick={() => zoom(.15)}><ZoomIn size={17} /></button></div>
                <div className="graph-legend"><span><i className="keyword" />キーワード</span><span><i className="knowledge" />知識</span><span><i className="selected" />選択中</span></div>
            </section>
            <aside className="panel graph-inspector">
                {!selectedNode ? <div className="graph-placeholder"><GitFork size={28} /><h2>ノードを選択</h2><p>キーワードまたは知識を選ぶと、関連する台帳の知識と版の状態が表示されます。</p></div> : selectedKeyword ? <>
                    <span className="eyebrow">キーワード</span><h2>{selectedKeyword.label}</h2><p className="muted">関連する知識 {relatedCards.length} 件</p>
                    <div className="related-list">{relatedCards.map(card => <button key={card.id} onClick={() => choose(card.id)}><span>{card.directive.id}</span><b>{short(card.title, 42)}</b><small>v{card.version} · {card.status === 'core' ? '承認済み' : card.status === 'review' ? '承認中' : '草案'}</small></button>)}</div>
                </> : <>
                    <div className="inspector-badge"><span className={`badge ${selectedCard.status}`}>{({ core: '承認済み', review: '承認中', returned: '差戻し', rejected: '却下' })[selectedCard.status] || '草案'}</span><small>v{selectedCard.version}</small></div>
                    <span className="eyebrow">台帳指示</span><h2>{selectedCard.directive.id}</h2><p className="graph-card-text">{selectedCard.directive.text}</p>
                    <div className="tags">{selectedCard.directive.topics.map(topic => <span key={topic}>{topic}</span>)}</div>
                    <dl className="graph-meta"><dt>適用範囲</dt><dd>{selectedCard.directive.scope}</dd><dt>出典</dt><dd>{selectedCard.directive.source}</dd><dt>保存版</dt><dd>{selectedCard.versions.length + 1} 件</dd></dl>
                    {editing ? <CorrectionForm card={selectedCard} command={command} busy={busy} cancel={() => setEditing(false)} complete={() => open(selectedCard.id)} /> : <div className="inspector-actions">
                        <button className="primary" onClick={() => open(selectedCard.id)}>承認・詳細を見る <ArrowRight size={15} /></button>
                        {selectedCard.owner === user.id && ['draft', 'returned', 'core'].includes(selectedCard.status) && <button className="secondary" onClick={() => setEditing(true)}>台帳内容を修正</button>}
                    </div>}
                    {relatedCards.length > 0 && <><h3>関連する知識</h3><div className="related-list compact">{relatedCards.map(card => <button key={card.id} onClick={() => choose(card.id)}><span>{card.directive.id}</span><b>{short(card.title, 34)}</b></button>)}</div></>}
                </>}
            </aside>
        </div>
    </>;
}

function CorrectionForm({ card, command, busy, cancel, complete }) {
    const directive = card.pendingCorrection?.directive || card.directive;
    const [text, setText] = useState(directive.text);
    const [scope, setScope] = useState(directive.scope);
    const [keywords, setKeywords] = useState(directive.topics.join(', '));
    const [reason, setReason] = useState(card.pendingCorrection?.reason || '');
    async function submit(event) {
        event.preventDefault();
        const result = await command('correct', {
            id: card.id,
            version: card.version,
            text,
            scope,
            keywords: keywords.split(',').map(value => value.trim()).filter(Boolean),
            reason
        });
        if (result) complete();
    }
    return <form className="correction-form" onSubmit={submit}>
        <h3>修正案を作成</h3>
        <p className="muted">保存後は草案になります。最終承認が完了すると台帳原文へ反映されます。</p>
        <label>修正後の指示<textarea rows={5} maxLength={12000} value={text} onChange={event => setText(event.target.value)} required /></label>
        <label>適用範囲<input maxLength={500} value={scope} onChange={event => setScope(event.target.value)} required /></label>
        <label>キーワード<input value={keywords} onChange={event => setKeywords(event.target.value)} placeholder="カンマ区切り" /></label>
        <label>修正理由<textarea rows={3} maxLength={2000} value={reason} onChange={event => setReason(event.target.value)} required /></label>
        <div className="inspector-actions"><button type="button" className="text-button" onClick={cancel}>キャンセル</button><button className="primary" disabled={busy || !text.trim() || !scope.trim() || !reason.trim()}><Check size={16} />修正案を保存</button></div>
    </form>;
}
