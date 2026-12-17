# Automatically synchronized ledger snapshots

`npm run ledger:sync` creates `index.json` and `snapshots/*.json` here from
the configured source GitHub repository. Dated-file mode rebuilds history from
the upstream dated files. Fixed-file mode captures a new version only when the
JSON content changes, with our own version number and Japan-time capture date.

Generated company data is ignored by Git, served only through authenticated
project-scoped APIs, and included in the private deployment image. Keep dated
source files in the source repository in dated mode so a clean daily runner can
rebuild the complete version list. In fixed mode, this directory IS the history:
retain and back up both `index.json` and `snapshots/` together across runs. Do not
delete or clean it between jobs, or put these files in the public frontend.

See [the setup guide](../../docs/ledger-sync.zh-CN.md).
For fixed upstream filenames, see [the fixed-source guide](../../docs/ledger-fixed-source.zh-CN.md).
