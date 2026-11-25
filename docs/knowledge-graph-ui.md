# Knowledge graph explorer

The graph uses the imported ledger already stored in project state. No schema migration, authentication change, or approval-policy change is required.

## Explore and correct

1. Open **知識ネットワーク** and select an imported ledger (or all ledgers).
2. Browse the keyword overview or search by keyword, directive ID, or text. The overview shows up to 100 keywords and 220 strongest co-occurrence links. The counters disclose this subset; the searchable knowledge list retains every matching record.
3. Select a node to inspect its knowledge. Double-click or use **このノードの周辺を表示** to expand its local neighborhood. Clicking alone keeps graph positions stable. Drag nodes or background; use the wheel/controls to zoom.
4. Select two knowledge records with **比較**, then **食い違いを比較**. A link means shared keywords, not a detected contradiction.
5. Choose the record to correct. Existing ownership/status rules still apply. Save a correction draft and continue through the existing approval screen.
6. Final approval updates the effective directive and source record; prior versions remain accessible. Saving a draft alone does not change the effective text. This does not rewrite a separately downloaded original upload file.

## Verification

- `npm test`: 42 tests passed, including graph limits/layout and existing correction approval/version preservation.
- `npm run build`: passed.
- `npm run test:graph:browser`: added full-ledger interaction coverage. Browser execution was blocked in the coding environment (`socket() failed: Operation not permitted`), so visual/mobile behavior still requires verification in an environment that permits Chromium. Set `CHROMIUM_PATH` if Chromium is not at `/usr/bin/chromium`.

Before production deployment, verify graph overview, neighborhood navigation, two-record comparison, correction draft creation, version history, and narrow-screen layout. This branch does not deploy to AWS.

## Spatial interaction update

- Background drag or arrow controls orbit the real 3D layout. Perspective, node size, depth ordering, and opacity communicate front/back position.
- Node dragging defaults to moving its visible one-hop neighborhood as a group. Switch to single-node mode (or hold Alt) to reposition only one node. Shift-drag the background to pan; scroll to zoom; reset restores camera and positions.
- Selecting a keyword or knowledge record shows an orange evidence panel above the regular details. It extracts explicit 食い違い / 未解決の矛盾 / 未照合 wording from effective directive text and notes; it is not an AI contradiction detector.
- Records with later 決着 statements retain a separate resolution notice and excerpt. This flag means a conclusion was mentioned, not that every issue in the record is resolved.
- Referenced directive IDs link to the existing side-by-side comparison, correction draft, and approval flow. Orange graph rings mean issue/resolution wording exists, not a confirmed unresolved contradiction.
- New math tests verify actual depth, camera rotation, group movement preserving relative positions, single-node mode, and real-ledger resolution notices. Browser launch remains blocked by the execution environment; interactive visual acceptance is pending.

## Correction save handoff

Saving a correction now explicitly opens and focuses the approval-route section. The button reads 保存して承認経路を設定. Failed saves show their server error beside the form instead of only at the page top. A reason-only edit is still rejected by the existing domain rule; the directive text, scope, or keywords must actually change. Successful saves remain drafts until the owner selects approvers and presses 申請.

Validation: production build and 42 existing tests passed; the added reason-only rejection / changed-content draft regression also passed separately. Browser acceptance remains pending due to the environment restriction noted above.

## Organic spatial layout

Removed the globe shell and guide ellipses. Nodes now start throughout a volume and settle through link attraction, repulsion, and gentle centering, without a target spherical radius. Camera rotation, depth cues, group dragging, and the evidence inspector remain available. Six graph tests and the production build passed for this layout change.

## Click-to-focus

Clicking a node now animates it into the center and enlarges it over 420 ms. Direct neighbors remain close and readable, second-hop neighbors occupy a middle distance, and other nodes move outward, shrink, and fade. The focus lens does not mutate the underlying 3D coordinates. Selecting a record from the knowledge list opens its neighborhood if it is not on the current canvas. Clear selection to restore the context view. Reduced-motion preferences skip the animation. This replaces the earlier click-keeps-screen-position behavior.

Seven graph tests passed, including focus centering, hop classification, context scaling and immutability. Production build passed. Interactive browser acceptance remains pending in this environment.
