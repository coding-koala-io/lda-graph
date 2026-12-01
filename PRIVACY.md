# Privacy — LDA Local Graph

Copyright 2026 Coding Koalas Pty Ltd (ACN 668 775 433). Last updated: 2026-10-16.

LDA Local Graph ("the tool") is a development-only local stand-in compatible with Optimizely Graph for CMS 12 and 13, part of Local Developer Accelerator (LDA). Built by Coding Koala. Not affiliated with or endorsed by Optimizely. Optimizely is a trade mark of its owner.

## Summary
- The tool runs on your own computer.
- It has no telemetry, analytics, crash reporting or tracking. Coding Koala receives no tool data.
- It stores copies of CMS content on your disk. Treat that folder as sensitive.

## Network connections

| When | Destination | What is sent |
|---|---|---|
| Installing as a Windows service (once) | github.com (WinSW release download) | A normal download request, including your IP address |
| Checking for updates through the LDA CLI (when requested or automatic checks enabled) | api.github.com / registry.npmjs.org | Your IP address and current version; the Graph server does not perform update checks |
| Opening the GraphiQL page | cdn.jsdelivr.net (browser loads the editor) | Your IP address and browser details |

Other runtime traffic is between your CMS site, browser and local Graph server. Keep it bound to loopback (127.0.0.1).

**Pull (off by default).** If you set up a remote and run a pull, the tool connects from your computer to the Optimizely service you name, using your own credentials, and makes read-only requests to copy that content to this computer. Nothing is sent to Coding Koalas Pty Ltd. Your credentials are not stored in the tool's files or logs. Pulled content stays in the tool's data folder until you delete it.

**Webhooks (off by default).** If a client registers a webhook (`POST /api/webhooks`), the server sends JSON event notifications (containing event metadata and `docId` or `journalId`, plus any headers configured in the registration) to the URL in that registration when matching content changes.

## What is stored

The Windows service defaults to `C:\ProgramData\Coding Koala\Local Developer Accelerator\Graph`. Source runs default to `./tenants.json`, `./data` and `./logs`, or configured `TENANTS_FILE`, `DATA_DIR` and `LOG_DIR` paths.

- CMS content and content types, **including drafts and unpublished content**, plus personal data that content contains.
- Tenant keys and secrets in `tenants.json`.
- Synchronization jobs, journals, webhooks, search synonyms, pinned results and content-source metadata.
- Request logs that can contain request and response bodies. Authorization credentials and URL `auth` values are redacted, and webhook registration bodies are omitted; content in other bodies is not redacted. Set `LOG_BODIES=false` to omit bodies.

The service installer restricts runtime data to administrators, SYSTEM and the service account. Source runs inherit your folder permissions. Do not copy data to shared drives, tickets or source control.

## Your responsibility

If CMS content contains personal data, you (or your employer or client) remain responsible for it under applicable law, including the Privacy Act 1988 or GDPR where applicable. Coding Koala does not receive this local data or process it for you. Prefer synthetic test data.

## Deleting data

- One tenant: use Delete tenant in its dashboard and choose to remove its data and logs.
- Pulled client content: `npm run pull -- delete --tenant <tenant-id>` removes the dedicated tenant's pulled content, staging, reports and tenant logs in one action. Its remote configuration and developer-owned Windows Credential Manager entry remain.
- Logs only: use Clear request log in the tenant dashboard.
- Everything: stop the server or service, then delete its configured tenant file, data and logs. The Windows service's `uninstall -RemoveData` option removes its runtime folder; uninstall without that option retains data.

## Contact

Privacy: privacy@codingkoala.io. Security: security@codingkoala.io. Legal: legal@codingkoala.io.
