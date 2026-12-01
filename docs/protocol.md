# HTTP protocol

Not affiliated with or endorsed by Optimizely.

This server receives type models and documents from CMS 13 clients and serves them through GraphQL. Credentials select a tenant; each tenant has separate types, documents, slots, journals, jobs, webhook registrations and request history. Paths below are relative to the gateway address.

## Client configuration and authentication

The client configures `Optimizely:ContentGraph` with `GatewayAddress`, `AppKey`, `Secret` and `SingleKey`. `GatewayAddress` is the server base URL. `Secret` is a raw password for Basic authentication and a Base64-encoded signing key for preview tokens; the CMS preview service requires valid Base64.

Push endpoints require `Authorization: Basic <base64(AppKey:Secret)>`. The server routes Basic credentials by AppKey and checks the raw secret. `og-job-id` associates requests with a synchronization job. In the default environment-only configuration, empty Basic settings accept any valid Basic credentials; configured AppKey and Secret must both be present.

GraphQL supports three authentication modes:

| Mode | Request | Visibility |
| --- | --- | --- |
| Basic | `Authorization: Basic <base64(AppKey:Secret)>` | Includes drafts and expired content. Optional ACL headers constrain access. Required for slot mutations. |
| Single | `Authorization: epi-single <SingleKey>` or `?auth=<SingleKey>` | Published, unexpired, undeleted content readable by Everyone. |
| Preview | `Authorization: Bearer <jwt>` | Drafts and other content allowed by the token's user and role ACLs. Cannot push content or execute slot mutations. |

Preview tokens use HS256 with the Base64-decoded tenant secret, `graph` issuer and audience, and an appKey claim matching the tenant. Token `sub` and `role` claims supply username and roles, overriding request ACL headers. Expired tokens are accepted and logged. An empty secret in the environment-only configuration skips signature verification. Unknown credentials return 401; tenant credentials grant no dashboard administration rights.

## Type models and startup

| Endpoint | Behavior |
| --- | --- |
| `GET /api/content/v3/types?id=<source>` | Returns that source's stored model or 404 when missing. Omitted `id` selects `default`. |
| `PUT /api/content/v3/types?id=<source>` | Replaces that source's type model and rebuilds the query schema. Omitted `id` selects `default`. Returns 200 with `{}`. |
| `POST /api/content/v3/types?id=<source>` | Merges a partial model into that source's existing model and rebuilds the schema. Omitted `id` selects `default`. Returns 200 with `{}`. |

The CMS checks the default model during startup and expects `contentTypes._Item`. If absent, the client uploads its full model. An unavailable gateway or rejected credentials can prevent CMS startup.

The JSON model describes `languages`, `links`, `contentTypes`, `propertyTypes`, `preset` and `useTypedFieldNames`. A content type has `abstract`, `contentType` base names and `properties`; a property defines its `type`, `searchable`, `index` and optional `ref`. Property types can extend a `base`. A language-only POST is valid.

The CMS/default model is slot-specific; both query views use the current models and documents from other sources. Explicitly staged external copies are ignored on CMS promotion. Each query schema starts with `default` and adds `contentTypes` and `propertyTypes` from every additional source. Without a default model, only the startup built-ins are available, except that an active CMS candidate immediately exposes current external schemas even before CMS types arrive. On a type-name clash, the default definition wins; otherwise the first stored source defining the name wins. A warning summarizes clashes once per rebuild. Languages and links come from `default`. Source models remain unchanged when combined for the schema.

Additional sources index documents through the same `/_stream` endpoint. Their concrete types are queryable through `/content/v2` and can be selected by fragments on referenced `ContentReference.item` values. The tenant dashboard lists source IDs, content type counts and document counts by source types; the explorer lists concrete types across all sources with counts by `__typename`.

Built-in content families include `_Item`, `_AssetItem`, `_ImageItem`, `_Content`, `_Page`, `_Component`, `_Folder`, `_Media`, `_Image` and `_Video`. Concrete pages, blocks and media inherit the corresponding interfaces. An abstract type such as `_Content` exposes `_IContent`; a model reference such as `{ "type": "IData", "ref": { "type": "Data", "id": "_id" } }` resolves a document by its ID in the selected slot.

## Bulk indexing

`POST /_stream` accepts `Content-Type: application/x-ndjson`. Each action occupies a JSON line. An `index` action is followed by its document; `delete_by_paths` is followed by a paths object; `delete` has no source line. A client can send multiple operations in one batch.

```json
{"index":{"_id":"10000000-0000-4000-8000-000000000001_en_Published","language_routing":"en","_snapshotTime":"2026-01-02T12:00:00Z"}}
{"__typename":"HomePage","_metadata":{"key":"10000000000040008000000000000001","locale":"en","version":"3","status":"Published","types":["HomePage","_Page","_Content","_Item"]},"_rbac":["r:Everyone:Read"],"Heading$$String___searchable":"Home"}
{"delete":{"_id":"10000000-0000-4000-8000-000000000002_en_Published","_hardDeleted":true,"_snapshotTime":"2026-01-02T12:00:01Z"}}
{"delete_by_paths":{"_hardDeleted":true,"_snapshotTime":"2026-01-02T12:00:01Z"}}
{"paths":[["_metadata.key","10000000000040008000000000000003"],["_metadata.version","3"],["_metadata.locale","en"]]}
```

The response is HTTP 200 with exactly `{ "journalId": "<id>" }`. Operations execute synchronously in order. Per-operation results and failures appear in the stream journal, rather than the indexing response. Malformed operations are recorded as failures while later valid operations can still execute.

The client forms document IDs from a dashed GUID, an optional work-version suffix for unpublished versions, locale, status and optional variation. Metadata keys use GUID text, and `_metadata.version` is a string. Different locales and work versions remain separate documents.

`_snapshotTime` prevents stale indexes and deletes from replacing newer state. Timestamped deletes retain tombstones, including documents matched by path deletion. An index older than a tombstone is a `noop`; a newer index can restore content. `_hardDeleted: false` marks an existing document as deleted; hard deletion removes it. Tombstones belong to their slot and persist across restarts.

Document bodies contain `__typename`, `_metadata`, `_rbac` and content properties. `_rbac` entries use `r:<role>:Read` or `u:<user>:Read`. Metadata describes key, locale, version, types, display name, status, dates, paths and URLs. Media can also carry `_assetMetadata`, `_imageMetadata` and searchable extracted text; pages can carry `_pageMetadata`.

The server recursively normalizes field names: `Heading$$String___searchable` becomes `Heading`. Type suffixes include String, Int, Float, Boolean, DateTime and JSON. `___searchable` marks fulltext content; `___skip` preserves values for reading while excluding them from filtering and fulltext. Rich text, references, URLs and embedded content use nested objects with the same naming rules. Raw documents remain available through the management endpoints.

## Individual document updates

`POST /_doc/{id}?language_routing=<locale>&version=<slot>` accepts a JSON document. The `SnapshotTime` header supplies its update timestamp. `version=new` selects the pending slot; otherwise the request uses its normal slot selection. The response is HTTP 200 with `{ "result": "created" }`, `updated` or `noop` as appropriate. CMS save and publish events can use this endpoint for individual versions.

## Journals and synchronization jobs

After indexing batches, the client registers the returned journal IDs:

```http
POST /journal/indexing
Content-Type: application/json

{"id":"20000000-0000-4000-8000-000000000001","details":[{"id":"<journalId>","status":"Processing"}]}
```

Registration returns HTTP 200 with `{}`. `GET /journal/indexing/{jobId}` returns the job with each `details[].status` set to `Completed` or `CompletedWithErrors` based on that journal's `errors` flag. Local Graph processes each stream batch before returning its ID, so the registration's `Processing` value is replaced on read, including for previously stored jobs. If a referenced journal is unavailable, job detail reports `Completed`, matching the job summary's success count. `GET /journal/indexing/{jobId}/status` returns:

```json
{"id":"<jobId>","status":"Success","failingJournals":[],"error":null,"totalJournalIds":1,"succeededJournalIds":1,"failedJournalIds":0,"queuedJournalIds":0}
```

The server returns `Error` when a referenced journal reports errors and `Success` otherwise. Failure counters and `failingJournals` identify unsuccessful journals. The client sends `Processing` when registering and polls until `Success` or `Error`; nonterminal status values require further polling. Unknown jobs return 404.

`GET /journal/stream/{journalId}` returns `{ "took": 0, "errors": false, "status": "Completed", "items": [...] }`. A batch with `errors: true` returns `CompletedWithErrors`. Each item contains `index` with `Status`, `_id` and `Result`, including `created`, `updated`, `deleted`, `noop` or `not_found`; failed operations use error details and a failure status. The server also accepts the `stream/` prefix within a journal ID. Unknown journals return 404. Internal management timestamps and job bookkeeping are omitted from these wire responses. A tenant cannot retrieve another tenant's jobs or journals.

A full synchronization normally sends the type model, indexes content versions and registers the resulting journals. Delta synchronization sends changes and deletion operations. Type or language changes can use a partial model update.

## Media extraction and client logging

`POST /extract?cache=1s` accepts file bytes and returns HTTP 200 with `{ "type": "text/plain", "language": "", "text": "..." }`. The server detects UTF-8 text, PDF and Word `.docx` from the bytes. Unsupported formats, corrupt files, extraction failures, timeouts and image-only PDFs return empty text. The client can place returned text in a media document's searchable content field. The CMS applies its file-size limit before sending media.

`POST /clientlog` accepts client diagnostics and returns 204. It has no content-indexing effect.

## GraphQL queries

`POST /content/v2` accepts `{ "query": "...", "variables": {}, "operationName": "..." }`. Variables can also be a JSON string or null. `GET /content/v2?query=<encoded-query>&variables=<encoded-json>` executes a query. `?cache=false` is accepted.

Successful responses contain `data` and `extensions.correlationId` and omit `errors` entirely. GraphQL parse, validation or execution failures normally return HTTP 200 with `errors`. Malformed HTTP JSON returns 400. CMS consumers expect one root result per query and treat any `errors` property as failure. Metadata versions remain strings.

Content root fields expose `items`, singular `item`, `total(all: true)`, `cursor`, `facets` and `autocomplete`. Arguments include `where`, `locale`, `variation`, `limit`, `skip`, `cursor`, `orderBy`, `ids`, `pinned` and `track`. Locale values include configured cultures with hyphens mapped to underscores, `ALL` and `NEUTRAL`. Variations support ALL, SOME and NONE with optional original content. Cursors select subsequent pages.

Filters support nested fields, `_and`, `_or`, `_not`, fulltext and scalar comparisons. String `eq`, `notEq`, `in` and `notIn` are case-insensitive by default; GUID comparisons accept dashed and undashed forms. Text matching includes match, phrase, wildcard, fuzzy, startsWith, endsWith, contains and like. Ordering accepts nested fields and ranking inputs. Facet filters narrow result items and totals; each facet's counts apply the other fields' filters before applying its own filter. Numeric ranges are lower-inclusive and upper-exclusive. Autocomplete returns matching values. Semantic ranking uses local text relevance. `_track` returns null.

Basic queries can use URI-decoded `cg-roles` and `cg-username` for ACL checks, `cg-include-deleted: true` for soft deletions, and `cg-include-expired: false` to hide expired content. Missing or malformed ACLs are visible only to unconstrained Basic queries. Referenced documents obey the same slot, ACL, status, expiry and deletion rules as roots; inaccessible or missing references return null. Concrete content and fallback objects implement `IData` and the applicable content interfaces.

For public single-key queries (including unauthenticated queries when no single key is configured), a document with no `_metadata.status` is treated as Published for visibility when its type belongs to a non-default content source. Names owned by the default model do not gain this treatment from a conflicting definition. Everyone-read ACL, expiry and deletion checks still apply to roots and references. Explicit statuses retain their existing meaning. Basic and preview behavior is unchanged. This is a local approximation of the real service.

Missing required model values remain nullable. The server coerces stored values to the model's output types, returning null for invalid numeric, boolean or object values. Scalar list values are wrapped in arrays; invalid elements are dropped and explicit null elements are preserved. JSON fields parse stored JSON strings. A warning is logged per document and field when values need repair.

Browser GraphQL GET, POST and OPTIONS use the configured CORS allowlist; permitted preflights return 204 before authentication. Cross-origin Basic requests and mutations return 403. Browser queries can use single keys or preview tokens. Push and administration endpoints reject cross-origin requests and OPTIONS, while server-side clients without Origin remain supported. Dashboard and playground HTML retain their administration and same-origin checks.

## Synonyms and pinned results

Search settings belong to the tenant and apply to both the live and pending content slots. Both management APIs accept the tenant's Basic credentials or a signed `epi-hmac` request. Pinned management also accepts a Bearer JWT verified with the tenant's configured preview signing key. See Optimizely Graph's [HMAC](https://docs.optimizely.com/graph/docs/hmac) and [Sync content data](https://docs.optimizely.com/graph/docs/sync-content-data) for the signature format.

- `PUT /resources/synonyms?source_routing=catalog&language_routing=en&synonym_slot=one` replaces that source's plain-text file for the selected language and slot and returns 204. `GET` reads the same file. The defaults are source `default`, language `standard` and slot `one`. Use one mapping per line. A comma-separated line such as `sofa, couch` makes its terms interchangeable, and `settee => sofa` replaces the source term in one direction. A blank PUT clears the selected file. `DELETE /resources/synonyms` clears files filtered by `source_routing`, `language_routing` and `synonym_slot` when supplied and returns 204. Files can contain up to 50,000 entries of up to 1,000 UTF-8 bytes each. Local Graph returns HTTP 400 with a `message` identifying the exceeded limit and retains the previous file.
- Enable synonyms on a string filter with `synonyms: ONE`, `synonyms: TWO` or `synonyms: [ONE, TWO]`. For example, use `where: {Heading: {contains: "sofa", synonyms: ONE}}`. Local Graph uses the source that defines the document's concrete type, or `default` for types with no source definition. Each selected slot uses the source's locale file or falls back to its standard file. `contains` expands phrases without regard to case. When `synonyms` is enabled on `eq`, `in` and their inverses, every term (including terms without a mapping or when no synonym file is uploaded) compares the whole string with case preserved. Under relevance ordering, a direct match on a synonym-enabled term scores above matches that rely only on synonyms, even when several fields match through synonyms. See Optimizely Graph's [Synonyms](https://docs.optimizely.com/graph/docs/synonyms), [Store synonyms](https://docs.optimizely.com/graph/api/store-synonyms), [List synonyms](https://docs.optimizely.com/graph/api/list-synonyms) and [Delete synonyms](https://docs.optimizely.com/graph/api/delete-synonyms).
- `POST /api/pinned/collections` takes `title`, `key` and `isActive`. Set `isActive: true` to enable the collection. Use the returned ID in `POST /api/pinned/collections/{collectionId}/items` with `phrases` (comma-separated trigger phrases), `targetKey`, and optionally `language`, `priority` and `isActive`. Use the stored `_metadata.key` for CMS 13 content or `ContentLink.GuidValue` for CMS 12 content (GUID comparisons accept dashed and undashed forms). `DELETE /api/pinned/collections/{collectionId}/items/{id}` removes an item and returns 204.
- `GET /api/pinned/collections` accepts `sort=title:ASC` and the same syntax for other collection fields. Set `page=1`, `page=2` and so on to retrieve up to 20 collections per page after sorting. Omit `page` to retrieve the full list. `GET /api/pinned/collections/{collectionId}/items` filters by whole, case-insensitive `phrase`, sorts by the requested item field, and applies `offset` and `limit`. Prefix the field with `-` for descending order. The default is `-created_at`. See Optimizely Graph's [Pinned results](https://docs.optimizely.com/graph/docs/pinned-results), [Get pinned collection(s)](https://docs.optimizely.com/graph/api/get-pinned-collections) and [Get list of pinned items by collection id](https://docs.optimizely.com/graph/api/get-list-of-pinned-items-by-collection-id).
- Set `pinned: {phrase: "living room", collections: ["furniture"]}` on the root content query. A pin matches the entire phrase without regard to case and must be active in an active collection. Omitting `collections` uses all active collections. Local Graph merges up to five eligible pinned hits in priority order ahead of organic results before pagination. The selected content type, locale, IDs, variation, visibility and facet filters also apply to pinned hits. See Optimizely Graph's [Pinned results](https://docs.optimizely.com/graph/docs/pinned-results) and [Troubleshoot migration issues from Search & Navigation to Graph](https://docs.optimizely.com/graph/docs/troubleshoot-migration-issues-from-search-navigation-to-graph).

## Slots and smooth rebuild

Slot mutations use Basic authentication through `/content/v2?cache=false` and return `{ "data": { "<mutation>": "Done" } }` on success. Language arguments are accepted; promotion swaps the CMS (`default`) partition while retaining current models, documents and tombstones from additional sources.

| Mutation | Behavior |
| --- | --- |
| `deployNewAccountVersion` | Creates a fresh empty pending slot and retains any previous snapshot. |
| `useNewAccountVersion` | Promotes pending CMS (`default`) types, documents and tombstones to live while keeping current non-default sources; saves former live CMS state as previous, replacing an earlier snapshot. |
| `useOldAccountVersion` | Restores previous live CMS (`default`) state while keeping current non-default sources, and removes previous and pending slots. Without previous state, only discards pending. |
| `abandonSlot` | Discards pending and retains previous state for a later revert. |

`cg-deploy-new: true` directs type and content pushes to pending. A stream action's `version: "new"` also selects pending. Queries select pending with `cg-query-new: true` or compatibility header `cg-use-new: true`; true values are case-insensitive. Queries otherwise use live. An absent pending slot is empty. The previous slot persists across restarts and is available for revert, with no query schema of its own.

`GET /graphiql?tenant=<id>&slot=new` opens the selected tenant and slot. `GET /app/graphiql?auth=<SingleKey>` serves the CMS iframe playground, selects the tenant by public key and queries same-origin `/content/v2`. Unknown or missing iframe keys return 404 HTML. Its live/new toggle changes the query header. Request logs redact auth query values.

## Sources, deletion and reset

| Endpoint | Behavior |
| --- | --- |
| `GET /api/content/v3/sources` | Returns all sources with stored types as entries with id, label and description; `?id=<source>` returns that entry with 200, or 404 if its types are absent. |
| `DELETE /api/content/v3/sources?id=<source>&mode=types` | Removes only that source's type model and rebuilds the merged schema, preserving documents. |
| `DELETE /api/content/v3/sources?id=default&mode=reset` | Removes that source's type model, clears its documents in the selected slot (preserving documents owned by other sources, as well as unowned records when additional sources are present) and, on the live slot, removes previous state. |
| `DELETE /api/content/v3/sources?id=<non-default-source>&mode=reset` | Removes that source's types and documents. On the pending slot, changes stay isolated to pending; on the live slot, stale copies in pending and previous slots are also removed so a revert cannot restore a reset source. |
| `DELETE /api/content/v2/data?id=default` | Clears documents in the selected slot and, on the live slot, removes previous state. |
| `DELETE /account?language_routing=<locale>&softDelete=true` | Removes documents matching that locale in the selected slot. |

These operations return HTTP 200 with `{}`. Source and data deletion do not perform the full administration reset.

`POST /__debug/reset` is a compatibility administration endpoint available when exactly one tenant exists. Tenant management supports `POST /tenants/{id}/clear` with JSON `{ "what": ["content", "types", "jobs", "requests", "all"] }` and returns exact removal counts. Content clears remove live, pending and previous documents and tombstones while retaining live/pending types. Type clears remove all slot models. Job clears remove journals and jobs. Full resets additionally remove webhooks and pending/previous slots. Browser forms require CSRF and typed tenant confirmation; non-loopback administration requires independent ADMIN Basic credentials.

## Webhooks

`GET /api/webhooks` lists the tenant's registrations. `POST /api/webhooks` accepts a JSON object, stores it with a generated id and returns it with HTTP 200. `DELETE /api/webhooks/{id}` removes a registration and returns 200 with `{}`. Delivery is opt-in. Register the listener as `request.url` or the older top-level `url`. Enabled registrations receive JSON POSTs with any configured `request.headers`. Request logs omit webhook management bodies because registrations can contain credentials.

`topics` selects `subject.action` pairs and accepts `*` in either position. The `topic` spelling shown in the registration example is also accepted. Omitted or empty topics and filters match all events. The supported operators are `eq` for exact equality and `in` for an exact match against any value in a JSON array. Field names and string values are case-sensitive. The `id` and `status` fields refer to the stored document ID and metadata status. Each filter object combines its conditions with AND, and any matching object selects the event. A field condition containing an unsupported operator or a malformed `in` operand fails to match. [Manage webhooks](https://docs.optimizely.com/graph/docs/manage-webhooks), [Add webhook](https://docs.optimizely.com/graph/api/add-webhook).

Each callback contains an event `id`, ISO 8601 `timestamp`, local `tenantId`, `type` with `subject` and `action`, and `data`. A successful `/_doc` write emits `doc.updated` with `data.docId`, using the documented document-event envelope. Each `/_stream` batch with a successful document change emits one `bulk.completed` with `data.journalId`. That includes a batch that publishes, soft-deletes (unpublishes), or hard-deletes content by ID or path. No-op writes and missing deletes generate no events. [Webhooks](https://docs.optimizely.com/graph/docs/webhooks), [Manage webhooks](https://docs.optimizely.com/graph/docs/manage-webhooks).

A batch matches if any changed document satisfies the filter. Deletes use the document before removal. A write that replaces published content with an unpublished or deleted version matches against both versions, so a listener filtering for Published content can invalidate its cache.

Local Graph also emits one `bulk.completed` event when a locale delete, source reset, data purge, dashboard content clear, or live slot promotion or revert changes documents. The callback refers to a local journal available through `GET /journal/stream/{id}`. These local operations use the documented bulk event envelope. Discarding pending or previous slots leaves live content intact. [Webhooks](https://docs.optimizely.com/graph/docs/webhooks), [Delete source](https://docs.optimizely.com/graph/api/delete-source), [Purge content data](https://docs.optimizely.com/graph/api/purge-content-data), [Smooth rebuild](https://docs.optimizely.com/cms-12/docs/smooth-rebuild).

A full Local Graph administration reset clears the webhook registrations as well as the documents. Delivery requires an active registration, so the full reset has no recipients. [Manage webhooks](https://docs.optimizely.com/graph/docs/manage-webhooks).

Indexing completes independently of delivery. Local Graph makes at most three attempts per matching registration. Each attempt has a one-second timeout. Transport errors, timeouts and non-2xx responses are logged, then retried after 250 ms and 500 ms respectively on the first and second failures. The event ID stays the same across recipients and retries. Deleting a registration stops later attempts. This local retry policy gives a restarting listener two chances to recover and bounds a failing delivery to under four seconds of request time and scheduled backoff, within the 10-second delivery requirement.
