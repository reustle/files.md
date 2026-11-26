# Browser-only GitHub Pages build

`web/` remains the source of truth. Run `git config --local core.hooksPath .githooks` once per clone.
When you commit frontend or exporter changes, the pre-commit hook rebuilds
`docs/` and stages the generated assets in the same commit. Stage all frontend
edits first. You can also rebuild manually with `make pages`. The exporter preserves these
Markdown guides and manages only the assets listed in `.files-md-build.json`.
`make pages-check` fails when the export needs regeneration. No npm bundler,
Go executable, credentials, or notes directory is included in the export.

To publish the committed build, select **Settings → Pages → Deploy from a branch
→ main → /docs → Save** in GitHub. `.nojekyll` tells Pages to serve the files
directly. Project paths such as `https://reustle.github.io/files.md/` and custom
domain roots both work; assets, the install manifest, and offline caches stay
within the app's location. See [GitHub's publishing-source documentation](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site).

Open the site in a browser with the File System Access folder picker (such as
Chrome or Edge), click **Open folder**, and grant read/write access. The folder
belongs to the device running the browser. Notes and recovery drafts are not
uploaded to GitHub or a notes server. The generated configuration disables
server authentication and synchronization, even if old API settings remain in
browser storage. Browsers without folder-picker support show an explanation
and keep editing disabled.

After the first successful visit and service-worker installation, the app can
reload offline. Browser permission to reopen the folder may still be required.
Service-worker caches and folder-selection databases are scoped to the app
location so another Pages project does not evict its cache or select its folder.
Markdown can still reference remote images or links; those destinations are
contacted when the browser loads or opens them.

This mode does not run the Go backend or provide server-based synchronization.
In both modes, historical backups and version retention belong to your storage
setup. Browser draft recovery protects
pending edits; clearing browser site data removes those unsaved recovery records.

Run `npm run test:pages --prefix tests` to check the static export, folder editing,
renaming, reload, offline startup, cache isolation, and unsupported-browser UI.
The tests use a disposable server listening on `0.0.0.0` and real browser
filesystem handles with a simulated folder picker; no personal folder is used.
