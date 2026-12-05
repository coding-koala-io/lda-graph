# Changelog

Not affiliated with or endorsed by Optimizely.

All notable changes are documented here, following [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and semantic versioning.

## [1.4.3] - 2026-12-05

### Fixed
- Memory growth under repeated content re-publishing and delete-restore cycles: unchanged index entries stay in place, churned index maps and sets compact automatically, and superseded delete watermarks live on document records instead of accumulating tombstones.
- CMS 12 PascalCase indexing job `Details` (`Id` and `Status`) per-journal completion status reporting (`Completed` or `CompletedWithErrors`) alongside CMS 13 camelCase `details`.

## [1.4.2] - 2026-12-02

### Added
- Optional, Windows-user pull command to copy published Graph content with a single key, or indexed drafts with the developer's own AppKey and Secret. Includes read-only request enforcement, atomic staging/resume, local-edit protection, provenance, deletion and synthetic offline tests.
- Registered webhooks receive matching document and bulk content events, including publishes, unpublishes, deletions and data purges. Webhook filters support exact equality (`eq`) and membership in a list (`in`). A condition with any other operator fails to match. Delivery runs asynchronously with bounded retries.
- Local Graph search applies configured synonym slots and promotes pinned content for its configured phrase.
- Synonym files are scoped by tenant, source, language and slot. Uploads enforce the entry count and UTF-8 entry size limits, and relevance ranks direct matches above synonym-only matches across fields.
- Search management accepts HMAC, and pinned management also accepts signed local Bearer tokens. Collection and item lists support sorting. Collection lists accept one-based `page` values with 20 collections per page, and item lists support `offset` and `limit`.
- Facet filters determine which pins are eligible before the five-result cutoff. Indexed equality stays available when a query selects synonym slots with no files configured.

### Fixed
- Smooth rebuild slot swaps and reverts keep current documents, schemas and deletions from non-default sources (such as Local Assets `cmp`), and the README recommends `127.0.0.1` instead of `localhost` on Windows.
- Stream journal and indexing job endpoints report `Completed` or `CompletedWithErrors` instead of leaving finished batches as `Processing`, including uppercase `Status` for CMS 12.

## [1.4.1] - 2026-11-20

### Fixed
- Smooth rebuild now completes on Optimizely CMS 12 sites: start, accept and revert from the CMS Smooth Rebuild screen.

## [1.4.0] - 2026-11-19

### Added
- Adds support for Optimizely CMS 12 sites (tested with CMS 12.35.0 and Optimizely.ContentGraph.Cms 4.4.5).

### Changed
- CMS 13 behaviour is unchanged; all existing tests pass.
- Compatible with Optimizely CMS 12 and 13. Development use only, not for production. Not affiliated with or endorsed by Optimizely.

## [1.3.0] - 2026-11-18

### Added
- The README shows how to start Local Graph on Linux and macOS with the CLI (`lda run graph`).
- The repository includes full-page Local Graph screenshots at 360 and 720 pixels, taken from a running demo with made-up content.
- The release ZIP includes the security policy and instructions for reporting a vulnerability.

### Changed
- Standalone Local Graph pages show the Apache 2.0 licence and the affiliation disclaimer. They link to Coding Koala except on Privacy and Legal notice, which credit Coding Koala in plain text. About lists version, CMS compatibility, source and copyright details and links to the legal notice.
- The query editor inside the CMS has a simpler footer with the product version, a development-use notice and an About link. Its Tenants and About links open in a new tab.
- The standalone query editor’s Tenants, About, Privacy and Licence links now open in the same tab. They previously opened in new tabs.
- The README explains CMS compatibility, who builds Local Graph, what it connects to and how it is maintained. The package and Windows service descriptions also credit Coding Koala, and the startup message shows the version and listening address.

### Fixed
- On narrow screens, dashboard table rows stack with a label for each value, including after counts refresh.
- The standalone query editor stacks the query and its Variables and Headers controls above the response on narrow screens. The response grows to fit its contents.

## [1.2.3] - 2026-11-05

### Changed
- README: the 43-second demo (animated GIF near the top) and a link to the video on YouTube.

## [1.2.2] - 2026-11-04

### Changed
- README headline: a local development tool compatible with Optimizely CMS 13.

## [1.2.1] - 2026-11-04

### Changed
- README: "Our senior developer reviews and tests every change." (singular).

## [1.2.0] - 2026-11-04

### Changed
- Licence changed to Apache 2.0; earlier versions stay under the Business Source License 1.1. Versions up to and including 1.1.0 keep that licence. LICENSE.md is now the standard Apache License 2.0 text, and a NOTICE file ships with every release.
- Product name is now "Local Developer Accelerator (LDA), compatible with Optimizely CMS 13" in the documents, About page and page banner.
- Legal notice: production wording now reads "Not designed or tested for production use. Provided 'as is', without warranties, under sections 7 and 8 of the Apache License 2.0. Nothing here limits rights you have under law that cannot be excluded."
- README: new top section with a 2-minute quick start through the one-line installer, what it does not do, and the licence section for Apache 2.0.

## [1.1.0] - 2026-10-19

### Changed
- Add per-slot type, ID, key and URL indexes, compiled filters, full-text token caching and precomputed sort keys while retaining query results and order.
- Persist consistent snapshots under continuous pushes, replace soft-deleted records and skip redundant shutdown snapshots.
- Keep stores unloaded on the main dashboard and explorer picker; log first-load size and duration.
- Expire previous rebuild slots after 24 hours by default; configure retention with `PREVIOUS_SLOT_HOURS`.
- Add `MEMORY_RECYCLE_MB`, WinSW detection, connection draining, store flushing, exit 75 and a persisted hourly cooldown; expose status in admin health.
- Add query, memory, compatibility and shutdown benchmarks; document measured performance and configuration.

## [1.0.2] - 2026-10-16

### Fixed
- Release build on GitHub: the permission test no longer assumes a non-admin file owner. The 1.0.1 tag was never released; 1.0.2 contains all 1.0.1 fixes.

## [1.0.1] - 2026-10-16

### Fixed
- Windows service script: paths with 8.3 short names are canonicalised before comparison; Windows PowerShell 5.1 child processes no longer inherit PowerShell 7's module path.
- Re-applying permissions to an already locked folder no longer needs the audit privilege.

## [1.0.0] - 2026-10-16

### Changed
- Rebranded as LDA Local Graph, part of Local Developer Accelerator (LDA), compatible with Optimizely CMS 13. Built by Coding Koala.
- Adopted Business Source License 1.1 for non-production use, converting to Apache 2.0 on the Change Date.
- Renamed the Windows service and its default runtime folder.

### Added
- About, privacy, licence and legal notice pages with development-use banners and footers.
- Product, version and dataVersion fields in /health.
- Data version guard that refuses data from a newer format.
- Network exposure warning at startup.
- Release packaging with ZIP, SHA-256 sums, manifest and Windows CI/release workflows.
