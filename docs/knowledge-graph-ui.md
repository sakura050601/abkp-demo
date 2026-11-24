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

- `npm test`: 39 tests passed, including graph limits/layout and existing correction approval/version preservation.
- `npm run build`: passed.
- `npm run test:graph:browser`: added full-ledger interaction coverage. Browser execution was blocked in the coding environment (`socket() failed: Operation not permitted`), so visual/mobile behavior still requires verification in an environment that permits Chromium. Set `CHROMIUM_PATH` if Chromium is not at `/usr/bin/chromium`.

Before production deployment, verify graph overview, neighborhood navigation, two-record comparison, correction draft creation, version history, and narrow-screen layout. This branch does not deploy to AWS.
