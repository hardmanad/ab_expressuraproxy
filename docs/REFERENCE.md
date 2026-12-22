# Express URA Proxy: technical reference

For a new installation, start with the [setup and deployment guide](../README.md).
This reference retains the detailed contracts, operational procedures and
implementation notes. Historical live-verification statements below are not
certification of a new workspace; verify your own deployment before release.

## Fixed installation contracts

`SERVICE_MODE=singleTenant` is the fresh self-hosted profile. Both supported
profiles share connection-scoped Database workflows; the policy remains
`experimental-registration-v1`. Files holds immutable profile/routing markers,
encrypted individual sessions/subscription secrets and temporary binaries,
not a fixed-mode lifetime workflow ledger. Database readiness diagnostics alone
do not certify connection authority. Fixed authority requires the matching Files
routing marker and verified Database control; no missing/unavailable Database
fallback is permitted. Historical single-tenant/manual-token instructions below
describe legacy installations only, not a supported migration/product workflow.

Public actions retain `{requestId,data}` / `{requestId,error}` envelopes,
exact-origin CORS, strict raw JSON and individual authorization. Request mode,
hostname, organization, customer, namespace and storage overrides are rejected.
Normal fixed requests set `x-gw-ims-org-id` to the configured organization and
`x-workfront-access-token` equal to the invocation bearer token.

Workfront proxy fixed setup/panel bodies:

```json
{"operation":"setupFixed"}
{"operation":"connectFixed"}
{"operation":"getFixedSetupStatus"}
{"operation":"checkTenantSubscriptionHealth"}
{"operation":"repairTenantSubscriptions"}
```

All authenticate the current individual bearer; setup/repair/health require a
Workfront system administrator. Setup enrolls Database and confirms both managed
subscriptions. Connect requires fully ready installation. Setup/connect return
the existing registered descriptor:
`{serviceMode:"singleTenant",registered:true,tenantId,connectionId,imsOrgId,
workfrontHost,submission:{allowed:false,code,message,deliveryStatus:"unverified"}}`.
The existing `getTenantContext` and `getTenantSubmissionContext` negotiate normal
capabilities/readiness after setup, using the same bodies as publisher clients.
Status returns exactly `{serviceMode:"singleTenant",workfrontHost,imsOrgId,
ready:boolean,isAdmin:boolean}`. Neither activation alone nor one subscription
marks setup ready; actual webhook delivery remains separately unverified.

Remembered-session bodies (no bearer/host in session JSON):

```json
{"operation":"setupFixed","code":"...","codeVerifier":"...","redirectUri":"https://express.adobe.com/static/oauth-redirect.html"}
{"operation":"exchangeFixed","code":"...","codeVerifier":"...","redirectUri":"https://express.adobe.com/static/oauth-redirect.html"}
{"operation":"resumeFixed","sessionId":"..."}
{"operation":"disconnectFixed","sessionId":"..."}
```

Responses preserve the tenant-session envelope:
`{sessionId,sessionExpiresAt,access_token,token_type:"Bearer",expires_in,connection}`,
with `connection.serviceMode:"singleTenant"`. Disconnect returns
`{disconnected:true}`. Setup uses a freshly exchanged individual administrator
grant, not a shared admin token. Panel-only SPA sign-in stores no refresh grant.
Wrong binding/origin/client and replaced connection fail closed. Do not replay
an uncertain code exchange/refresh; start a new OAuth authorization.

### Subscription-only uninstall preparation

Fresh individual administrator bearer authorization is required on every call:

```json
{"operation":"getFixedCleanup"}
{"operation":"startFixedCleanup","idempotencyKey":"<UUID>"}
{"operation":"continueFixedCleanup","jobId":"<UUID>"}
```

Exact response `data`:
`{serviceMode:"singleTenant",workfrontHost,imsOrgId,jobId:UUID|null,
phase:"idle"|"draining"|"removing"|"completed",blockers:string[],
subscriptionsRemoved:boolean}`. `jobId` is null only in idle. Completion has
no blockers and `subscriptionsRemoved` is true iff completed. No browser
host/organization/connection/revision is accepted. Conditional Files revisions
fence competing operations internally. Persist an idempotency UUID per confirmed
attempt; after unknown writes read status, then continue the same job.

The installation marker durably enters terminal `uninstalling` before registry,
session/subscription/metadata/Database fences or provider deletion. Bounded
continuations drain safely cancellable work, wait for outstanding capabilities
and executions, and block on uncertain provider outcomes/events. Callback
inventory/removal reuses publisher deletion ownership verification, but fixed
cleanup never erases Files/Database, documents, approvals or unrelated callbacks.
DELETE intent is persisted before remote writes; uncertain fixed DELETE is never
replayed, even after elapsed time. Reconcile provider absence on the same job.
Accepted webhook events/outcome recovery remain durable during draining.
Terminal `subscriptionsRemoved` persists across redeployment; reinstall in a fresh
workspace. Operator project/resource deletion and its retention semantics require
separate platform verification, not an immediate-erasure claim.

## Reference navigation

- [Scheduled job diagnostics](#scheduled-job-diagnostics)
- [Upload performance diagnostics](#upload-performance-diagnostics)
- [Publisher administration and access policy](#publisher-customer-administration-access-and-read-only-listing)
- [Switching existing workspaces](#switching-app-builder-workspaces-locally)
- [Multi-tenant implementation status](#multi-tenant-implementation-status)
- [Credentials and configuration details](#project-credentials-and-services)
- [Database enrollment and authority](#database-only-enrollment-and-authority)
- [Private Database maintenance](#explicit-operator-protocol)
- [Optional single-tenant deletion subscriptions](#deletion-confirmed-shared-link-cleanup-optional)
- [OAuth code exchange](#oauth-code-exchange)
- [Persistent OAuth sessions](#persistent-oauth-web-app-sessions)
- [Workfront REST API](#public-workfront-rest-proxy)
- [Invocation authentication and CORS](#invocation-authentication-and-cors)
- [Approval request and response contract](#request-and-response-contract)
- [Errors](#errors)

## What this is for

This is the Adobe App Builder backend for an Adobe Express add-on
that connects signed-in users to Adobe Workfront. It bridges browser CORS
restrictions, supports user authentication and persistent sessions, stages
exported files privately, and lets the separate frontend coordinate Workfront
documents, versions and approval workflows.

The Express add-on remains a separate frontend and implements its own sign-in
and submission flow. This repository also contains the initial publisher-only
Experience Cloud Shell administration app, described below. Workfront access
still depends on the signed-in user's permissions.

The application exposes five web actions:

- `expressuraproxy/oauth-session`: persistent confidential OAuth Web App sessions.
- `expressuraproxy/oauth-code-exchange`: fixed Adobe IMS authorization-code/PKCE exchange.
- `expressuraproxy/approval-proxy`: Workfront Unified Review and Approval.
- `expressuraproxy/workfront-proxy`: caller-driven public Workfront REST
  searches, CRUD, reports/counts, metadata and documented business actions.
- `expressuraproxy/workfront-delete-events`: optional authenticated Workfront
  document/version deletion receiver; not a browser or IMS endpoint.

It also provides private file staging and a private streaming upload worker.
It does not export Express content, upload to Frame.io, automatically create
documents, or record approval decisions.

The action uses the **tenant-hosted connector observed in Workfront's UI**:

```text
https://<WORKFRONT_HOST>/unified-approvals-connector/api/v1
```

This is not claimed to be a publicly supported integration endpoint. The public
[Unified Approvals specification](https://developer.adobe.com/workfront-apis/api/approvals/unified-approvals)
describes creation and response schemas, but its gateway
`https://workfront.adobe.io/workfront-approvals` requires technical-account
authentication. This action never switches to that gateway or introduces
technical-account Workfront authentication.

## Scheduled job diagnostics

All five configured timers emit structured JSON through debug-level application
loggers and retain up to 10 MB of Runtime logs per activation:

| Timer action | Interval | Logged `job` |
| --- | --- | --- |
| `tenant-deletion-worker` | 1 minute | `tenant-deletion-worker` |
| `database-recovery-sweep` | 1 minute | `database-background` |
| `tenant-deletion-receipt-cleanup` | 15 minutes | `tenant-deletion-receipt-cleanup` |
| `oauth-session-cleanup` | 15 minutes | `oauth-session-cleanup` |
| `workfront-upload-cleanup` | 15 minutes | `workfront-upload-cleanup` |

- **Info:** `scheduled_job.started` on every invocation, even when idle, and
  `scheduled_job.completed` with elapsed `durationMs` and an outcome.
- **Debug:** `scheduled_job.summary` contains allowlisted work counters and safe
  failure-code counts. Deletion logs also show scanned journal counts, current
  phases, blockers and resulting phases; Database recovery logs selected work
  counts by kind.
- **Error:** `scheduled_job.failed` means the invocation could not complete.
  `scheduled_job.partial_failure` means individual work failed even though the
  bounded sweep returned normally. Specific deletion, Database item, staging and
  retry-scheduling failures have their own error events. Overdue deletion keeps
  its error event and an `overdue` completion outcome, never `success`.

Lifecycle records share `requestId`, `job` and Runtime `activationId` when
available. Detail records share `requestId`; deletion details also include
`jobId`. No caller parameters, credentials, encrypted grants, signed URLs, raw
exception messages or stack traces are logged. Existing result payloads and
error/retry behavior are unchanged. Deployment is required for log allowances
and code to take effect; existing New Relic forwarding and ingestion filters must
also admit these logs.

```sql
FROM Log SELECT message
WHERE message LIKE '%scheduled_job.%'
SINCE 30 minutes ago LIMIT 100
```

The legacy `workfront-upload-cleanup` action remains single-tenant only; its
configured timer reports an explicit error in multi-tenant mode. Multi-tenant
Database staging cleanup runs in `database-recovery-sweep` instead. A successful
worker invocation means a bounded pass completed, not that every queued job or
organization deletion has finished. Absence of `scheduled_job.started` points to
timer/rule activation or log forwarding/capture, not an idle sweep.

## Connection error diagnostics

The `oauth-session` and `oauth-code-exchange` actions retain up to 10 MB of
Runtime logs per activation. Both actions and `workfront-proxy` emit
`request.failed` at **error** level for every rejected request, including expected
validation/provider failures. Successful requests emit `request.completed` at
info level. Records include the response `requestId`, action, HTTP status,
duration, error code and, when available, operation, upstream status, setup stage
and Runtime activation ID. Session identity/Workfront timings use that same
request ID, not a separate generated identifier.

No request/response bodies, codes/verifiers, tokens, session capabilities,
identity details, raw exception messages or stack traces are logged. Runtime
activation inputs/results have separate retention risks described below.
Deploy the updated actions and log limits; verify the namespace's New Relic
forwarding destination and ingestion filters admit error-level records.

```sql
FROM Log SELECT message
WHERE message LIKE '%<displayed-request-id>%'
SINCE 1 hour ago LIMIT 100
```

If a new failure appears in Runtime logs but not New Relic, investigate forwarding,
filters and the selected namespace/time window. Old session/exchange failures
with `logs: 0` cannot be recovered from application stdout logs.
`WORKFRONT_HOST_NOT_FOUND` means DNS could not resolve the requested Workfront
host: check the customer subdomain spelling, then perform a fresh sign-in.
Both Express OAuth redirects are supported; a fresh sign-in from
`new.express.adobe.com` does not require re-registering the Workfront customer.
Remembered session capabilities remain bound to their original iframe origin.

## Upload performance diagnostics

Application loggers currently run at `debug` for the performance investigation.
The upload worker has a 10 MB Runtime log allowance instead of zero. Deploy the
updated actions for these settings to take effect; this does not change the
namespace's existing New Relic forwarding destination or its ingest filters.
Timing records use `event: "performance.timing"` and `source: "backend"`.

The Workfront and approval proxies and private upload worker measure validation,
identity/customer/session verification, tenant readiness, storage selection,
signed storage requests, allocation, queueing, dispatch, sealing, streaming,
Workfront transfer/response, attachment confirmation/tracking, version-group
operations, and database token/init/connect/work/close boundaries. `durationMs`
uses a monotonic clock. Worker records also include `queueWaitMs` once the job is
claimed; compare that with Runtime activation wait/init metadata for cold starts.

Correlate by `requestId`, `submissionId`, `uploadId`, `jobId`, `operationId`, and
`groupId` where available; `activationId` identifies the Runtime invocation.
Fields are explicitly allowlisted. Tokens, request/response bodies, signed URLs,
upload handles, filenames, document content, and exception messages are excluded.
Spans are nested and overlap: **do not sum every timing record**. Start with
`action.total`, `worker.total`, and the frontend's end-to-end spans, then drill
into the child stages. A returned HTTP/business failure is not logged as success.

For an initial New Relic Logs search (before configuring JSON field extraction):

```sql
FROM Log SELECT message
WHERE message LIKE '%performance.timing%'
SINCE 30 minutes ago LIMIT 100
```

The separate Express frontend emits the same event shape at `console.debug`.
Enable Verbose messages and Preserve log in the **add-on iframe's** developer
console before reproducing an upload. Frontend `proxy.roundtrip` records include
the server's response `requestId`, allowing comparison with backend durations.
Frontend logs are local only; Runtime forwarding does not collect browser logs.
No browser monitoring agent or telemetry-ingestion endpoint is installed.

The upload proxies and private worker reuse internal storage capabilities within
one invocation, including nested approval-service selection. The cache is scoped
to the Files client, exact object, permissions, requested lifetime and URL type.
It shares in-flight signing work, refreshes grants with ten seconds or less
remaining, and discards signing failures and storage authorization denials.
Browser-facing upload grants are never reused. Each metadata HTTP request,
conditional write, registry check and recovery checkpoint still runs; metadata
responses and authorization decisions are not cached. `storage.sign` measures
new signatures and `storage.capability-reuse` measures reuse/waits.

Approval-service selection reuses its already verified tenant context instead
of repeating tenant identity resolution inside the same invocation. New
invocations still verify identity, and worker pre-write identity/readiness
rechecks remain in place. After individual IMS verification, the independent
customer/session GETs run concurrently. Both settle before processing continues;
customer-first errors, response validation, customer/org/session matching and
administrator requirements remain unchanged. No identity decision is cached
across invocations.

The tenant frontend saves the initial attempt with its first upload cohort,
collects attachment/approval outcomes in one coordinator, and saves final
completion (two instead of six saves for two files within the upload limit).
Additional files retain pre-upload checkpoints, but attachment results do not
block on intermediate group persistence before their approvals can start.
Every tenant approval POST still requires its server-owned durable claim, and
confirmation/unknown tracking remains durable in both Files and Database.
Browser interruption is reconciled from these records and approval read-back,
not by authorizing another uncertain provider write. Failure checkpoints retain
earlier confirmed approvals and uncertainty. Legacy single-tenant browser
approval checkpoints are unchanged.

New builds default to three executing tenant uploads per individual and six per
connection, enforced atomically by both Files and Database admission. Configure
`WORKFRONT_UPLOAD_CONCURRENCY_PER_USER` and
`WORKFRONT_UPLOAD_CONCURRENCY_PER_TENANT` to tune these independently
(`1 <= per-user <= per-tenant <= 50`). Omitted fields in an older action
configuration retain the old one/two limits until its configuration is rebuilt.
Reserved-byte, live-allocation and metadata-writer bounds are not increased.

The frontend opts into `getTenantSubmissionContext` with
`includeUploadConcurrency: true` and uses `upload.concurrency.perUser` for its
pipeline cap; the response also supplies `perTenant`. Older callers receive the
unchanged response shape. Deploy the backend before rebuilding/reloading the
updated add-on. Subsequent cap changes need only backend configuration and
deployment, not another add-on build. Change settings while uploads are idle:
the readiness revision includes the upload policy.

Read-only `getTenantContext` also accepts `includeUploadConcurrency: true` and
returns the same `upload.concurrency` limits without requiring subscription or
submission readiness. Its default response is unchanged. Multi-document panel
status refreshes use `perUser` to bound concurrent document reads, publishing
each result/error independently and stopping queued work after navigation.
This per-panel status scheduling does not reserve upload slots or impose a
distributed status quota; `perTenant` remains the upload-job admission cap.
Deploy this backend capability before the updated status-loading frontend.

Updated callers also request `includeWorkerAttachment: true`, which advertises
`upload.workerAttachment`. Their `prepareUpload.attachment` binds the exact
project and optional existing document/version target into the allocation's
metadata digest. The private worker transfers and then invokes the existing
guarded versioning coordinator for DOCU or DOCV creation, including its durable
operation claim, target lock, permission/currentness checks and tracking.
`getUploadStatus` reports completion only when that exact attachment operation
is durably completed and its intent is tracked, returning
`document: { ID, name, currentVersionID }`.
Transfer-only completion is still pending. Unknown outcomes never authorize a
second upload or attachment; durable completion wins over a lost worker
acknowledgment. Legacy allocations/callers keep their existing separate flow.

The private entrypoint passes its already verified grant internally to skip
only the duplicate startup identity check in the transfer service. Fresh checks
still run before the upload POST and before claiming document/version attachment.
No grant or identity decision is stored in metadata or shared across invocations.
`worker.attach` measures the guarded attachment; `worker.total` now covers the
combined job. Approvals are not moved into the worker.

Tenant callers can also opt into `includeInlineUpload: true` during readiness
discovery, advertising `upload.inlineMaxRequestBytes: 65536`. `uploadInline`
accepts canonical base64 file bytes only when the complete UTF-8 JSON request fits
the existing 64 KiB ceiling. It executes the existing multipart transfer and
guarded DOCU/DOCV coordinator within one public invocation, bypassing binary
staging, sealing, dispatch and browser polling. Files and Database retain their
owner-scoped intents, byte quotas, atomic execution admission and durable claims;
the byte digest and target bind the submission identity. No bytes or tokens are
written to application metadata or timing logs. Larger files keep the staged path.
Inline transfer has a 30-second deadline; the public action and frontend request
allow 120 seconds for transfer, attachment and bookkeeping. Timeouts or lost
acknowledgments never authorize another provider write or staged fallback.
`upload.inline` and `upload.inline-attach` log the new timing spans.
Deploy the backend before reloading the matching add-on; deployment remains manual.

Successful validated DOCU/DOCV responses are confirmed with one terminal
operation write instead of separate confirmed/completed writes and a redundant
post-write document GET. Existing confirmed journals remain readable/reconcilable.
Both staged workers and inline uploads now share consolidated attachment
completion. Database keeps its ordered cross-record checkpoints but uses the revisions
returned by the original claims, avoiding redundant operation/target rereads.
Ownership, conditional revisions, fresh pre-write access checks and target locks
remain enforced; rejected writes never report partial completion. Lost Database
acknowledgements require reconciliation without another Workfront POST.
`attachment.complete` measures the shared completion boundary. This does not
change export timing or the staged upload handoff.
Claims, DOCV target locks, fresh pre-write checks and unknown-outcome protection
remain. Upload admission reuses its wrapper's validated readiness lease once,
within that invocation; later pre-write checks remain fresh. Metadata-only group
operations no longer repeat full readiness checks. Approval creation retains
early admission plus its focused pre-write check, not an extra recursive check.
Ordinary status polls
use guarded reads; actual stale transitions still use conditional updates.

File pipelines and up to two per-document approvals overlap. Approvals can start
as soon as that document is attached. One frontend coordinator serializes all group
checkpoints and Express receipt writes, drains already-started pipelines after
failure without starting further uploads or approvals, and retains partial
progress. Both profiles use this same pipeline. Unknown writes and provider operations
are not replayed; session/subscription permit retry budgets are unchanged.
Return application logger levels to `info` and disable these debug timing
records after the investigation.

## Publisher customer administration: access and read-only listing

The `dx/excshell/1` extension adds a separate publisher UI and
`publisher-admin/api` Runtime action without moving or renaming existing
`expressuraproxy` actions. The plain JavaScript UI uses `@adobe/exc-app` 1.6.7,
waits for shell readiness, and uses the latest shell token for explicit API
requests without automatically reloading the customer list.
It is not a standalone sign-in screen and has no publisher password.
The extension uses App Builder's supported `build-static` hook with a locked
project-local Vite build. The installed CLI's global Parcel dependency fails with
`Undefined dialect json specified`; the hook avoids modifying shared CLI files.
It preserves App Builder's output directory and unrelated injected action URLs,
uses relative asset paths, disables dotenv loading and emits no browser source
maps. The publisher API URL is generated from the currently configured Runtime
namespace using `https://<namespace>.adobeioruntime.net/api/v1/web/publisher-admin/api`.
This documented direct Runtime transport avoids an additional static-site CDN
hop that returned an HTML CloudFront 503 during live shell testing. It does not
bypass the action's Adobe validator or app permission checks, and it does not
silently retry against another endpoint. Browser preflight, authorized access,
self-identity lookup and denial of a different user were verified inside the
deployed shell. The new customer-listing capability still requires deployment
and live storage verification.
The exact allowed UI origin remains the static-site origin, not the Runtime host
or the Experience Cloud parent.

The customer administration UI uses an Adobe-inspired neutral layout with
organization status indicators and a contextual selection toolbar. Enable and
Disable are available only for an eligible selected organization and retain the
existing hostname-confirmation step. Previous/next arrows and the current page
are below the table; Refresh remains beside the list heading. Access, paging,
and mutation API contracts are unchanged.

### Strict publisher access

Adobe IMS login alone does not grant access. Every protected request also invokes
the existing Adobe platform validator, resolves the same token's subject through
Adobe's documented IMS UserInfo endpoint, and requires both the configured
publisher org and an exact server-owned subject/permission match. Caller-supplied
profile, email, user ID, permissions and configuration are not authority.
UserInfo failure, unknown users/orgs and incomplete configuration fail closed.
The action also retains `require-adobe-auth: true`, without the conflicting
`final` annotation. Its policy is bundled server-side, not supplied as editable
Runtime default inputs or frontend configuration.

Configure these independently from customer OAuth/org/origin settings:

- `PUBLISHER_ADMIN_IMS_ORG_ID`: publisher organization allowed by the platform
  validator, not a customer's organization.
- `PUBLISHER_ADMIN_ENVIRONMENT`: deployment-owned display label, e.g. `Stage`.
- `PUBLISHER_ADMIN_ALLOWED_ORIGINS`: comma-separated exact HTTPS iframe origins
  for the hosted UI and any approved local development origin. No wildcards,
  suffix rules, paths or inherited Express CORS policy.
- `PUBLISHER_ADMIN_USERS`: JSON array of
  `{ "subject": "<verified UserInfo sub>", "permissions": ["customers:read"] }`.
  Obtain the exact subject from the authenticated identity helper described below,
  not an email address, unverified JWT or shell profile assumption. Do not log
  tokens or paste real identities into tracked files.

The deployed secured Runtime sequence owns the HTTP CORS response headers. The
action must not add another `Access-Control-Allow-Origin`: Runtime's `*` plus an
application-supplied exact origin produces an invalid multi-value header and
hides even valid `403` JSON errors from the browser. The UI uses bearer headers
with `credentials: 'omit'`, which is compatible with Runtime's single wildcard
header. The server independently checks the exact request origin against
`PUBLISHER_ADMIN_ALLOWED_ORIGINS` before identity lookup or restricted data
access; Runtime's CORS header does not grant application access. A disallowed
origin still receives `403 ORIGIN_NOT_ALLOWED`, and all identity/permission gates
remain enforced.

For initial setup, configure the publisher org, environment and exact UI origin,
and set `PUBLISHER_ADMIN_USERS='[]'` in the private environment file. Deploy only
the extension with `aio app deploy --extension dx/excshell/1 --no-publish`, then
open it through Experience Cloud. On the access-denied screen, select **Show my
verified Adobe user ID**. This explicitly calls `GET /identity`: the platform
validator and authenticated IMS UserInfo must succeed, and the selected org must
match the configured publisher org. The response contains only that caller's
verified `subject` and `orgId`, with no policy entries, customer data, profile,
token or admin authorization. A supplied user ID cannot target another account.
Copy the displayed identifier into the policy's `subject`, grant the desired
permissions, and redeploy. An empty policy grants nobody administration access.
Disabled/missing configuration still disables the identity helper too. Identity
display is memory-only and is cleared by closing, reconnecting or org/token
changes. No browser token extraction or password is required.

`customers:offboard` may be assigned with `customers:read` to invoke the
experimental suspension/job endpoint below. It grants no delete capability.
At most 100 unique subjects and 20 exact origins are accepted. Missing all four
settings keeps administration disabled without changing the existing backend.
Partial or invalid settings fail the build rather than silently granting access.

To grant/revoke access, edit the private deployment policy and rebuild/redeploy
the admin action through the approved deployment workflow. The new policy is
checked on every request after deployment; this is **not** immediate dynamic
Admin Console membership management. There is no separate publisher session or
cookie to revoke. IMS token expiry/revocation is checked by Adobe on subsequent
requests. "Close administration" cancels access work and clears in-memory state;
it does not sign out the entire Experience Cloud shell or revoke the Adobe token.
Use Adobe's sign-out to end that session. Org/token changes cancel pending access
and discard previous authorization; `401`, `403`, unavailable-service and shell
failure states are explicit. Tokens are never rendered or persisted by this app.

The action returns `Cache-Control: no-store`; the UI initially requests only
`GET /access`, not registry metadata. After authorization, `GET /customers`
returns a bounded, allowlisted page of canonical registry connections. Every page
independently repeats the platform, verified-subject, organization and permission
checks. The public HTML/JS contain no customer metadata or access policy.
Authorization headers still need the platform's activation-retention review
before production; `logs: 0` alone is not a retention guarantee.

### Read-only customer listing

The table now loads existing and new multi-tenant registry connections, including
suspended connections and explicitly incomplete pending reservations. It shows
the stored IMS org, Workfront customer ID and registered hostname, never inferred
organization names. The organization-name column is omitted because the registry
does not capture that value.
The **Existing sessions** column counts stored, unexpired version-2 sign-ins
for the exact organization/connection, including a refresh still in progress.
Expired/revoked sessions and expired refresh markers are excluded. Multiple
sessions for one user count separately: this is an approximate activity
indicator, not unique authorized users, online presence or lifetime approvals.
Each customer page performs one bounded private scan of at most 250 session
records with an eight-second deadline. A `+` means a lower-bound partial count;
`Unavailable` explicitly means the count could not be verified, never zero.
The scan reads encrypted records without decrypting tokens, writes nothing and
returns only counts/status. Sessions remain Files-backed after Database cutover.
An active binding with a missing or mismatched customer claim is visibly degraded;
corrupt metadata or a failed read produces an error, not a silently omitted row.
The displayed active state is the registry lifecycle state, not a fresh provider
health check. Rendering never calls customer Workfront APIs.

Removal status comes from the current, connection-bound customer deletion
journal, not the canonical offboarding job's older drain assessment. The table
distinguishes awaiting customer consent, a confirmed legacy request awaiting
background enrollment, scheduled cleanup, execution safety waits, outstanding
work and overdue cleanup requiring publisher attention. Each row shows the
actual cleanup phase, job reference, next safe continuation time when known and
the 24-hour removal target. It never labels every job "Offboarding blocked" or
claims no configuration has been removed based on an old assessment.
Only the allowlisted summary is returned: no encrypted cleanup grant, lease
contents, storage paths or authorization material. Corrupt or mismatched journal
bindings fail the page explicitly instead of falling back to an old summary.

The customer list never polls or reloads automatically, including during
background cleanup. Use Refresh, paging or an explicit access change to update
the displayed data. Same-organization shell token updates are kept in memory
for the next explicit request without rerendering or clearing selection and
confirmation state. Every API request still enforces server-side authentication
and permissions. Sign-out or an organization change cancels pending work and
clears customer data; reconnect explicitly to load the new context. Background
deletion workers continue independently of this UI.

The publisher UI still offers access enable/disable, not forced erasure.
Customer deletion is confirmed once by a Workfront administrator in Express.
Deleting accounts cannot be re-enabled. For delayed or overdue cleanup, inspect
the private worker logs and reconcile the reported blocker; do not ask the
customer to repeat confirmation or bypass execution safety waits.

After final cleanup, the old registry row disappears; the retained 30-day receipt
is not a registered customer. A later registration is a new tenant/connection and
does not inherit the old job's status. An observed completion during a concurrent
list read is labelled complete until the next refresh removes that row.

The existing Files SDK lists at most 1,000 objects and does not expose a page
marker. This read-only adapter uses the documented
[Adobe TVM Azure credentials API](https://github.com/adobe/aio-lib-core-tvm#use)
and [Azure ContainerClient pagination](https://learn.microsoft.com/en-us/javascript/api/@azure/storage-blob/containerclient)
over the same private canonical organization prefix. It does not access SDK
private fields, build a second index, backfill records, or change registration
writes. Pre-existing records are included without migration. Explicit direct
dependencies pin the already-used TVM 4.0.3 and Azure Blob SDK 12.34.0.

`GET /customers` accepts `limit` (default 25, maximum 50) and an optional opaque
`cursor`, and returns `{ requestId, data: { environment, customers, nextCursor } }`.
Rows include `offboarding` (the legacy canonical summary), `deletion` (the current
safe cleanup summary or `null`), immutable tenant/connection IDs and an opaque revision digest of
canonical binding/state and claim ETags. Starting the experimental offboarding
job requires that exact selected revision and separate offboarding permission.
Unknown or invalid query inputs are rejected.
Pages are ordered by canonical organization-key hash, not display name. The list
is live, not a snapshot: concurrent registrations before an already-visited
position require Refresh; disappearing/corrupt records explicitly fail the page.
No exact total or point-in-time completeness is claimed under concurrent writes.

The Azure marker and internal path details are encrypted/authenticated, never
returned directly. The cursor key is derived in memory from the server-provided
Runtime API credential using HKDF with environment/domain separation; no new
operator secret is required and caller parameters cannot select the key. Cursors
are bound to the registry environment and page size and expire 15 minutes after
the traversal starts. Runtime credential rotation invalidates old cursors;
Refresh starts again. Authorization is checked independently of cursor validity.
No cursor, storage credential or record is written to browser storage or logs.

The UI provides Next/Previous, Refresh and page-specific Retry. Loading, empty,
failed and expired/denied states are distinct; an empty intermediate provider
page with continuation is not described as an empty registry. Closing or changing
org/token cancels requests and clears rendered customer data. Page failures clear
old rows rather than presenting them as current. Operators assigned
`customers:read` and `customers:offboard` can select one connection and disable
its organization after explicit confirmation. Read-only operators cannot
select or mutate connections; deletion is not offered.

No additional environment settings are needed: listing uses the existing stable
`WORKFRONT_OWNER_NAMESPACE` bundled server-side and Runtime-provided credentials.
It lists multi-tenant connections registered through the add-on; legacy
single-tenant configuration and read-only setup checks do not create table rows.

### Publisher-controlled organization disabling and enabling

`POST /customers/disable` requires verified publisher access, both
`customers:read` and `customers:offboard`, JSON, and exactly
`{ imsOrgId, tenantId, connectionId, revision }`. Use the selected row's current
revision. Approved-origin/preflight rules and `no-store` responses apply.
HTTP 200 returns the exact identifiers, `connectionStatus: suspended` and the
new revision after confirming the durable canonical state. Missing/replaced
bindings, stale revisions and competing canonical writes fail explicitly.

The UI enables this independently through `capabilities.customerDisabling`;
an older backend lacking this capability remains read-only. Select one
organization, review its environment/customer/hostname and type the exact
hostname before confirming. Navigation is blocked during the request; closing
or changing shell identity aborts/discards UI work but cannot undo a committed
disable. Uncertain responses require refresh/verification, not automatic replay.
Deploy the current `application` actions and `dx/excshell/1` extension into the
same workspace so customer admission gates and the publisher API/UI agree.

Disable changes only the canonical connection to `suspended`. It does not
start an offboarding job, cancel queued work, fence Database authority into
`draining`, revoke/delete stored grants, delete Files/Database records or call
Workfront. Customer claims and managed event subscriptions remain retained.
Existing jobs, writer permits and other organizations are untouched.

Fresh server-side admission checks block normal integration requests, remembered
session use/refresh, session writes, subscription repair and setup replay.
Database recovery pauses disabled connections. Already-issued remote operations
and temporary upload permissions cannot be undone by this switch; safe outcome
checkpoints may still finish. Adobe/Workfront accounts and direct product use
are unaffected. Workfront may keep sending notifications, which are not admitted
for a disabled connection.

`POST /customers/enable` uses the same exact input, permissions, JSON/origin
checks and revision rules as Disable. It restores `state: active` on the same
retained connection and returns HTTP 200 with `connectionStatus: active` and
the current revision. A matching ownership claim is required; incomplete or
inconsistent connections require reconciliation, not forced activation.

Disabled rows remain selectable for **Enable selected organization** when the
backend advertises `capabilities.customerEnabling`. Review and type the exact
hostname to confirm. Enable and Disable are mutually exclusive for a selection;
read-only users cannot perform either operation. Old backends without the Enable
capability cannot accidentally expose an unsupported operation.

Enable rejects connections with an offboarding job or an unfinished deletion
journal (`CUSTOMER_ENABLE_BLOCKED`, HTTP 409). It must never undo deletion
fences, remove jobs or resurrect erased data. A competing start/disable changes
the canonical ETag and rejects the stale activation. Lost acknowledgements
require refresh/verification rather than automatic retries.

Enable does not recreate configuration, grant permissions, repair subscriptions,
change Database authority or replay provider requests. It restores normal
admission; existing readiness/authorization gates still apply and retained
background work may resume normally. The dedicated customer-admin deletion API
below remains a separate exception to the disabled gate; non-admins stay blocked
while disabled. Neither publisher state switch authorizes or performs erasure.

### Customer-admin organization deletion (local implementation; not deployed)

The Express add-on can call three `workfront-proxy` POST operations with its
individual Adobe SPA bearer. The deletion panel signs in once, keeps that grant
only in memory, and reuses it for the single confirmation. No remembered session, publisher permission,
caller-supplied role, alternate Workfront token or organization header grants
this exception. Every call verifies the same grant's current Workfront customer
and authenticated session at the validated canonical hostname, then checks the
private registry's exact environment/org/customer/host/tenant/connection binding.
Start and scheduling an existing request require **current** Workfront system-admin authority.
Normal integration, session, subscription repair and setup operations remain
blocked while suspended. Enabled connections cannot start deletion.

Exact JSON bodies (no unknown fields):

```js
{ operation: 'getTenantDeletionContext', host }
{ operation: 'startTenantDeletion', host, imsOrgId, tenantId, connectionId,
  revision, idempotencyKey, confirmedHost, consent: true }
{ operation: 'continueTenantDeletion', host, imsOrgId, tenantId, connectionId,
  jobId, revision }
```

`host` is a canonical hostname, not a URL; it is never deletion authority.
`confirmedHost` must exactly equal the registered host. Identifiers/revisions
follow the existing lifecycle formats. Keep one UUIDv4 idempotency key and the
original selected revision for an uncertain start retry; refresh context after
other failures rather than replaying stale continuations.

HTTP 200 uses `{requestId,data}` and `Cache-Control:no-store`. Data is one of:

```js
{ disabled: false }
{ disabled: true, systemAdmin: false, workfrontHost, imsOrgId }
{ disabled: true, systemAdmin: true, workfrontHost, imsOrgId,
  tenantId, connectionId, revision,
  deletion: { supported: true, consentRequired: true, retentionDays: 30,
    job: null /* or summary */ } }
```

A summary has the safe fields
`jobId,status,phase,message,blockers,retryAllowed`, plus `automatic:true,removeBy`
for durably queued background cleanup; `removeBy` is an ISO UTC timestamp.
Status is
`blocked | running | complete`. `consentRequired:true` means use explicit Start
with confirmation, even when a prior publisher-created job is present.
`consentRequired:false` means the customer deletion journal is already claimed;
the panel automatically schedules an old manual request with its existing job
and current revision after verification, even during an execution wait. This schedules background work;
it does not bypass the execution lease or drain gates. Already queued requests
return the same acknowledgement idempotently. Do not infer consent from message
text. Terminal contexts also contain `consentRequired:false`.
Only completed, verified removal returns
`removed:true,reconnectAllowed:true`. This terminal context deliberately omits
`tenantId,connectionId,revision`, so it remains discoverable using the same fresh
customer-admin verification after registry removal. Its job has
`status:complete,phase:completed,blockers:[],retryAllowed:false`.
Non-admins receive no job or connection identifiers. There is no global customer
listing on this path. HTTP 401 (`IMS_TOKEN_INVALID`/`WORKFRONT_TOKEN_INVALID`, or
401 from subscription management) means reauthorize; suspension, ownership
mismatch, stale selection and verification unavailability remain distinct.

Starting persists/reuses the existing canonical offboarding job and Database
fence, then commits a private connection-bound deletion journal with explicit
consent, and stores encrypted cleanup authorization before acknowledging
`automatic:true`. The panel immediately describes the add-on account as deleted
(access closed), with integration data scheduled for removal within 24 hours.
It never calls pending cleanup physically complete. Publisher-started jobs can
be adopted only after this confirmation.

The private `tenant-deletion-worker` is invoked every minute by
`tenant-deletion-timer` / `tenant-deletion-rule`. It scans bounded durable journal
pages with a persisted hash-prefix cursor, so cleanup survives browser closure,
Runtime restarts and lost wake-ups. Each worker continuation claims the journal
by ETag and performs bounded work:
up to 20 steps within the current phase, stopping at a phase boundary, a blocker,
or a five-second batch budget (an already-started step is allowed to finish).
Automated `removing_database` continuations instead process up to 100 bulk pages
or a 45-second budget, checked between pages, so a large journal backlog is not
artificially limited to one small page per timer minute. Manual jobs and other
phases retain the original limits.
Every step is durably checkpointed under the same execution lease; remote
deletion intent is still saved before the provider call. The worker handles both
12-minute execution safety windows and retries without customer interaction.
The phases are:

1. Revoke all owners' tenant sessions through exhaustive hash-prefix traversal;
   wait for canonical session, subscription and metadata writers. Unknown Files
   write acknowledgements retain nonexpiring permits for session and subscription
   configuration, not just remembered grants.
2. Cancel unclaimed queued work and assess verified Database tracking.
   Running/unknown upload, attachment, approval and version outcomes remain
   blockers; no provider write is replayed to empty the queue. Wait for recorded
   upload capabilities and the initial 12-minute execution drain.
3. Inventory current, retired and discovered managed subscription IDs. Verify
   customer, callback, DOCU/DOCV DELETE, object scope and token suffix before
   deleting each individual subscription with the scoped, encrypted sessionID
   delegated at confirmation.
   Disabled/frozen owned registrations can be removed. Unrelated callbacks are
   untouched. Missing configuration requires a verified empty callback scan,
   not an assumption of provider absence. A discovered callback without private
   ownership evidence blocks for recovery. Inventory is capped at 64 IDs/type;
   the existing provider scan's 1,000-row cap remains an explicit recovery limit.
4. Persist each remote intent **before** DELETE. Empty 200/202/204 and 404 are
   acknowledgements only: a subsequent GET must prove absence. Lost responses
   retain intent/lease; continuation reads before any retry and rechecks
   ownership. Unknown execution leases wait 12 minutes, never trigger blind
   retries or successful-looking fallback results.
5. Commit a canonical final-erasure fence closing checkpoint admission; wait a
   further 12 minutes before erasure. Physically erase revoked sessions, bounded
   pages of targeted orphan staging/sealed binaries, and every owner/key of the
   exact Database scope. Database deletes validate identity/digest/revision,
   use one conditional bulk deletion query per bounded page and verify absence. All nine
   collections are covered, controls last. No shared collection is dropped.
6. Only after Database/workflow absence, remove subscription secrets/inbox and
   the immutable routing marker and any archived inbox. Keep canonical/ownership fences until this
   scope is drained; then conditionally remove the canonical binding and old
   claim and replace the journal with the minimal receipt. Interrupted final
   removal remains discoverable. New reservations are denied while the old
   journal is incomplete, including the registry-removal/receipt handoff.

Files session/object pages process at most 20 records; Database pages select at
most 100 documents. Every selected record is validated before any mutation.
One `deleteMany` combines the exact connection scope with an `$or` of each
selected record's immutable identity, revision and digest; it is not an
unrestricted tenant-wide delete. One bounded follow-up query checks all selected
identities for absence, without filtering away changed revisions or digests.
Truncated 1,000-object binary pages are repeatedly drained,
not treated as an exhaustive list. Session/receipt traversals descend hash
directories. Database authority/credentials failure never selects stale Files.
The canonical job stays compatible with the publisher's Disable-only UI;
customer deletion progress is in the separate private journal.

Database erasure normalizes BSON `Long` deletion counts with the same decoder
used for stored records. It still requires `acknowledged:true`, a safe integer
count between zero and the selected page size, and a fresh read proving absence.
If the immediate verification still returns any selected record, it retries
only the read after 100, 300 and 1,000 ms
(at most four reads and 1.4 seconds of added delay per page). This tolerates
transient read-after-delete visibility lag without replaying the DELETE or
accepting a record that remains present. Read failures still propagate.
Invalid or unsafe counts and
records that remain present retain the job, execution lease and ownership claim.
This avoids treating a successful delete with an SDK BSON count as an unknown
outcome and repeatedly waiting another 12 minutes.

For `tenant.deletion.cleanup_failed` with `DATABASE_ERASURE_UNCONFIRMED`, worker
logs include `erasureReason`, `erasureCollection` and, for failed provider
requests, a validated `erasureUpstreamStatus` when available. Reasons distinguish
missing/draining controls, missing fences, invalid pages or delete results,
unacknowledged requests and records still present. No raw provider error or
customer record is logged. `RECORD_STILL_PRESENT` also logs `erasureDeletedCount`
(zero through the selected page size) and boolean `erasureIdentityMatched`,
`erasureRevisionMatched` and `erasureDigestMatched` comparisons between the first
remaining record and its selected snapshot. These distinguish
a conditional delete that did not match all selected records, a record changed or returned under
the wrong identity, and a reported successful delete whose absence cannot be
confirmed. They do not prove which provider consistency or concurrent-write
behavior caused the failure; the absence check and safety wait remain unchanged.
The private worker also returns the first failed job's same allowlisted
diagnostics as `data.failure`, alongside the aggregate counters and top-level
`requestId`. It does not return raw errors, customer records or cleanup grants.
This keeps the result bounded to one failure summary even when multiple jobs
fail. If forwarded logs are unavailable, find a failed sweep using
`aio runtime activation list expressuraproxy/tenant-deletion-worker --limit 5`
and inspect it with `aio runtime activation result <activation-id>`.
Runtime can label the invocation successful because the handler returned
normally; use `data.failed` and `data.failure` to identify cleanup failures.
Successful or waiting sweeps omit `data.failure`; inspect the failed activation,
not a subsequent waiting activation.
After deploying a correction, let the same scheduled
job resume or invoke `aio runtime action invoke expressuraproxy/tenant-deletion-worker --result`
once its existing execution lease expires. Do not remove the journal, claims or
fences, or restart consent, to bypass a blocker.

**Consent/retention policy:** `consent:true` authorizes erasing all publisher-held
integration history, pending/quarantined event metadata, evidence and
idempotency records after their producer/outcome safety gates clear. This is not
consent to delete customer Workfront documents/versions/approvals, Express files
or Frame.io assets; those APIs are never invoked by this lifecycle.
The verified Workfront sessionID is encrypted with AES-256-GCM using a
purpose-derived `OAUTH_TOKEN_ENCRYPTION_KEY`, authenticated to the exact
environment/connection/job/deadline. It is never returned, logged, copied to
normal sessions or used for content APIs. It is discarded as soon as managed
subscriptions are removed, or at expiry when the worker next visits the job.
The worker receives this key and the same publisher Database authority as the
other private background actions. No new secret is required.

The 24-hour removal target requires the deployed one-minute rule, available
storage/provider APIs and valid cleanup authority. Do not silently force-delete
ownership records when outcomes or writer permits are uncertain. Set publisher
alerts for `tenant.deletion.cleanup_failed`, `tenant.deletion.sweep_failed` and
`tenant.deletion.overdue`; an overdue or expired-authority job requires publisher
recovery, not repeated customer authorization. Delayed jobs remain fenced and
are not reported physically complete. Re-registration is possible only once the
old binding is safely removed. Closing the UI does not cancel the durable job.

**Explicit reconnection after re-registration:** the updated panel can import a
complete bundle whose membership snapshot and every member receipt remain in
Express. `inspectDocumentAssociation` and `reconnectDocumentAssociation` accept
only individual Bearer requests with an exact previous connection, canonical
saved hostname, group/submission UUIDs and document/version IDs. The current
authenticated registry connection pins the destination. Each read verifies
DOCU/DOCV customer and parent identity, accessible ESM project and current
approval/version context; confirmation rechecks the reviewed current version.
An earlier connection's identifiers are untrusted hints, not access authority.

These operations never upload or mutate Workfront content. Confirmation records
deterministically identified, owner-scoped `reconnected` tracking in the selected
Files or Database authority, without staging/execution reservations. Imported
intents cannot authorize approval creation for an old version. Normal current
requester/permission, version and target-lock checks still govern later actions.
The panel rebuilds one verified group and replaces the whole bundle's local
associations only after every member confirms. Partial backend bookkeeping is
retryable, not reported as partial bundle success. Missing original membership,
receipts or document access block recovery; erased tenant history is not
recreated speculatively. This does not restore old idempotency journals, webhook
evidence, credentials, subscription registrations or approval-template settings.

After completion only a token-free receipt remains for **30 days**: version,
environment, organization ID, host, a customer-binding digest, job UUID and
completion/expiry timestamps. It contains no subject, tenant/connection IDs,
subscription IDs, tracking history, encrypted grants or secrets. Expired
receipts are denied/deleted on lookup; the private
`tenant-deletion-receipt-cleanup` action also sweeps 20 entries per invocation
every 15 minutes using a durable cursor. Monitor sweep failures/backlogs; physical
expiry cleanup is scheduled, not a storage TTL guarantee. Incomplete journals
and uncertainty fences have no automatic expiry: erasing them would destroy
the evidence required for safe recovery. No new backup copies are created.
Runtime/provider activation retention and infrastructure/immutable backups
remain governed by the publisher/platform retention procedure; this operation
does not claim immediate immutable-backup erasure. A production rollout must
verify that procedure and the coordinated backend deployment separately.

All verification here is offline with fake Files, Database and Workfront
services. Outstanding writers, unknown outcomes, missing ownership evidence or
provider/Database failures are genuine incomplete-cleanup blockers. Do not
report a blocked job as removed, or relax its guards to make progress appear
complete. Deploying or performing live deletion requires separate authorization.

### Experimental offboarding job and admission fence

The publisher UI offers Disable, not deletion. A separately authorized backend API starts one
durable job for one immutable connection:

- `POST /offboarding` requires both `customers:read` and `customers:offboard`,
  `Content-Type: application/json`, and exactly
  `{ imsOrgId, tenantId, connectionId, revision, idempotencyKey }`.
  Use the selected row's identifiers/revision and a fresh UUIDv4 request key.
  The logical body is limited to 2 KiB; unknown fields and mixed query/body
  inputs are rejected.
- `GET /offboarding?imsOrgId=...&tenantId=...&connectionId=...&jobId=...`
  requires `customers:read` and exactly those four identifiers.
- `POST /offboarding/reconcile` requires both permissions and JSON containing
  exactly `{ imsOrgId, tenantId, connectionId, jobId, revision }`. Use the
  existing job and its current status revision, not the pre-start selection
  revision. It fences/drains local admission and saves an assessment; it does
  not authorize remote cleanup or erasure.
- `POST /offboarding/sessions` uses the same permissions and exact JSON
  identifiers/revision as reconciliation. Each call continues a bounded scan
  of Files-backed sessions and conditionally replaces this connection's grants
  with token-free revocation tombstones. Outstanding session-write permits
  block scanning; unknown write acknowledgements do not expire those permits.
- `POST /offboarding/subscriptions` uses the same permissions and exact JSON
  identifiers/revision. It prepares a local, job-bound subscription fence and
  reports `writers_pending`, `operation_pending`, `fenced` or `not_configured`.
  It does not call Workfront or delete subscriptions/secrets.
- All routes repeat all platform, verified publisher identity, org and operation
  checks. The usual bearer/org headers, approved-origin policy and `no-store`
  responses apply; browser-supplied identity does not authorize either route.

The start conditionally writes the job and `state: suspended` into the same
canonical organization record. A stale selection or replaced binding is rejected
without retargeting. The customer claim, subscription records, upload journals
and other connections are not removed. Duplicate/concurrent starts for the
original selection return the same job; repeating the original input after a
lost acknowledgement rediscovers it. Idempotency keys are scoped to one immutable
connection, not a global batch. Reusing the stored key with a different revision
is a conflict; a new key does not replace an existing job.

Start and identical start retries select storage from the durable Files marker.
They apply the same job's verified Database authority
fence before returning. Missing credentials, unavailable Database or an
incomplete authority marker is an explicit error, never a Files fallback. The canonical
job/suspension may already be durable: read status, resolve the failure and
resume the original start input rather than creating a replacement job.

Start returns HTTP 202 with `{ requestId, data }`; status returns HTTP 200.
`data` includes the job ID, exact connection identifiers, registered hostname,
current revision and `status: blocked`, `phase: draining_work`,
`retryAllowed: false`, with an explicit explanation. Retrying the identical
start to recover its acknowledgement is not a cleanup-execution retry. Customer
rows expose only the safe job summary; the UI displays it without enabling
selection, Delete or execution controls.

Fresh canonical checks reject held/cached contexts before new upload allocations,
capabilities, dispatch/worker claims, attachments, version/approval admission,
subscription creation/repair, notification admission and OAuth grant use/return.
Already-issued capabilities and already-sent provider requests can still complete.
Their outcome checkpoints intentionally remain writable so known results are not
lost or replayed. These checks are not a cross-store transaction, provider-token
revocation or proof of draining; encrypted session/checkpoint records may still
arrive after suspension. These publisher fence APIs alone do not authorize
connection erasure; the customer-admin lifecycle above adds the required gates.

**Do not invoke these experimental mutations against production customers.**
These publisher routes do not implement job cancel/reactivate, a complete
automatic drain or customer-authorized remote cleanup/erasure. Without the
dedicated customer-admin lifecycle above, a started connection remains
suspended and the canonical job blocked.
Deploy all changed backend actions together with the publisher action before
allowing any invocation; an extension-only deployment does not update the OAuth,
upload, subscription or webhook admission checks. No new environment settings
are required and existing publisher permissions are not changed automatically.

The job currently lives in the canonical organization record and is rediscovered
through that record/listing. It must not be deleted with customer metadata.
A customer deletion journal/terminal receipt now supplies the separate durable
handoff before canonical-record purge. Publisher fence routes do not create
that consented handoff themselves. See the
local storage decision (`plans/tenant-registry-storage-decision.md`;
not included in a fresh clone).

#### Bounded local drain and reconciliation

Subscription provisioning/check/repair now claims one of eight durable
subscription-write permits in the canonical organization record before any
subscription persistence. Confirmed producers release their permits, including
after suspension; unknown Files write acknowledgements retain nonexpiring
permits. An unconfigured read-only check still writes nothing. Deploy the
subscription-writing backend and publisher actions together; old, untracked
in-flight writers are not covered by a publisher-only deployment.

The subscription preparation POST waits for these writers, then conditionally
fences the exact Files-backed subscription configuration for its existing job.
Missing configuration is reported separately, not created or treated as a
remote-absence proof. Current/retired IDs and encrypted webhook secrets remain
private and intact. A claim tied to a confirmed, released writer may be cleared
as part of this local fence; uncertain provider outcomes remain retained.
Untracked legacy operation claims remain pending even after expiry: elapsed time
does not prove their producer stopped.

Preparation survives a lost fence acknowledgement; GET status and explicitly
resume with the current revision. Reconciliation rechecks the configuration's
same-job fence/no-claim state (or confirmed missing configuration) before
removing `SUBSCRIPTION_DRAIN_UNVERIFIED`. Both storage backends retain
`REMOTE_CLEANUP_AUTHORIZATION_REQUIRED` and `RETENTION_POLICY_REQUIRED`;
`readyForRemoval` remains false. This is local preparation, not remote cleanup.

The explicit reconciliation POST returns HTTP 202. The coordinator uses the selected
repository to fence authority, recover metadata writers, cancel at most 100
unclaimed queued intents per call and query exact connection-scoped counts.
It never assesses historical Files tracking. Registry jobs, encrypted
sessions, subscription configuration, routing markers and binaries remain in
Files; workflow metadata, events and evidence use Database.

It saves the latest assessment in the durable job and
returns it as `data.drain` on reconciliation/status responses. This includes:

- `checkedAt`, observed `capabilityExpiresAt` (or null), and `readyForRemoval: false`;
- counts of queued/cancelled/running/uncertain uploads, pending attachments,
  approvals and version operations (including unresolved target locks);
- retained intents, pending Database events, subscription operation claims,
  uncertain subscription phases and distinct current/previous managed IDs
  **as counts only**, without the IDs or secrets;
- finite blocker codes for outstanding work, capabilities and events, plus
  a session-drain gate until scanning completes with no outstanding writers,
  a subscription-drain gate until local fencing is verified, and mandatory
  remote-authorization and retention-policy gates.

These are **last-observed, nontransactional counts**, not a snapshot or proof of
draining. Workflow/history counts are nonnegative safe integers, not the old
historical Files ledger's lifetime quotas: Database histories can exceed 256 intents/events
or 512 version operations. Binary storage bounds and live admission
quotas remain unchanged. Invalid Database assessments are rejected before
writing canonical job progress.

Expired operation claims/unknown outcomes are not cleared by elapsed
time. Expiry of an observed staging capability removes only that wait reason;
it never authorizes removal. Session draining requires explicit continuations;
local tombstones do not revoke already-issued IMS access tokens or remote grants.
Subscription configuration writers may still checkpoint
late results, and remote authorization/absence has not been verified. All jobs
therefore remain blocked in `draining_work`, with cleanup `retryAllowed: false`.
The list displays the last assessment explanation after Refresh; there are no
new UI execution controls.

Partial local fences survive interruption and are safe to reapply for the same
job. A failed/corrupt source read is an explicit error, never an empty assessment.
A lost assessment acknowledgement may already have committed: GET status first,
then use its current revision for another explicit reconciliation POST. Stale
revisions and concurrent canonical changes are rejected, not silently replayed.
Nothing in this operation deletes private files, registry claims, secrets,
customer documents or approvals. Existing temporary-file retention still applies.

### Scope and remaining gates

This includes access, publisher-controlled disabling and experimental job/fence
APIs, **not the
completed customer administration feature**. There is no browser storage access,
fixture data, deletion workflow or automated removal. Disable has its own
selection/confirmation flow and retains all integration data.

Still required: complete session/subscription draining and provider-outcome
reconciliation, full late-writer protection, customer-authorized remote
subscription cleanup, resumable cleanup
execution and audit history, in-product deletion selection/confirmation flows,
policy-approved retention/backup erasure, and independent-customer
pilot/production storage approvals. Missing customer cleanup authorization must
remain blocked, never reported as successful removal.

No workspace selection, deployment, registration or publication is performed by
these source changes. The active workspace and Production workspace have not
been inspected because their exports contain credentials. An operator must
confirm org/project/workspace and capabilities in Developer Console before any
authorized nonproduction deployment.

Validation:

```sh
npm run check:admin
npm run test:admin
npm run check
npm test
npm run build
```

After authorized nonproduction deployment, use the shell developer URL emitted
by `aio app run`; verify ready/org/token transitions, denied/authorized users and
direct endpoint requests **inside Experience Cloud**, not just on the CDN page.
Authorized and denied shell users have been tested; customer-listing storage,
ordinary-user/outside-org behavior, Exchange distribution and live provider release
prerequisites still require their own verification. There is no standalone auth bypass.

If the UI reports an HTML `502`, `503` or `504` instead of JSON, the request
failed at a delivery gateway rather than returning an application access-policy
decision. Reconnect retries the request; it cannot repair gateway routing or
availability. Inspect the failed request's method, URL, status and response
content type without sharing Authorization headers. Compare a read-only request
to the documented direct Runtime URL to isolate the additional static-CDN hop.
Keep both platform validation and the app allowlist enabled; changing users or
publishing the app is not a demonstrated remedy for a CloudFront origin error.
Activation metadata can establish whether the custom action was reached, without
reading input payloads or recording tokens. The UI reports the HTTP status but
never renders the upstream HTML or private diagnostic payload.

Private publication requires the existing project's Production workspace,
Developer Console submission, and org administrator approval in Adobe Exchange.
Approved apps are documented in the Experience Cloud **App Builder Apps catalog**;
per-user catalog visibility and a separate global-switcher tile are **not**
established by these checks or by App Builder developer product profiles.
An unlisted operator may see a link or public static assets but cannot use the
protected customer APIs. Test administrator, ordinary org member, denied
allowlisted-org member and outside-org behavior before release. Revoke/unpublish
through Exchange if publication/visibility is wrong; redeploy the server policy
to revoke functional access. Do not submit/publish without separate approval.

References: [App Builder security](https://developer.adobe.com/app-builder/docs/guides/app_builder_guides/security/),
[IMS UserInfo](https://developer.adobe.com/developer-console/docs/guides/authentication/UserAuthentication/ims),
[private distribution](https://developer.adobe.com/app-builder/docs/guides/app_builder_guides/distribution).

## Switching App Builder workspaces locally

Download **all** workspace details from Developer Console into this project's
root. Keep the export private and Git-ignored: it contains Runtime credentials
and OAuth secrets. The supported Stage, MultitenantStage and Production export
filenames are ignored, as are `.aio`, `.aio.*` and `.env.*`.

With Node 22 and the AIO CLI available, run:

```sh
npm run workspace:use -- expressuraproxy-27200-MultitenantStage.json \
  --frontend /path/to/express-ura --mode singleTenant
```

Use the actual local frontend directory, not the placeholder path above. This
helper switches an existing configured checkout with `.aio`, `.env` and its
application-specific Workfront settings; it does not bootstrap those settings
from a fresh clone. It uses Adobe's `aio app use` import with merge, workspace confirmation and
**no service synchronization**. CLI output is withheld to avoid displaying
credentials. It does not build, deploy, register subscriptions or commit files.

The helper verifies the selected workspace and Runtime credentials, maps the
exported Web App/SPA clients to `OAUTH_WEB_CLIENT_ID`, `OAUTH_WEB_CLIENT_SECRET`
and `OAUTH_SPA_CLIENT_ID`, and writes only public deployment variables to the
frontend's ignored `.env`. No manual client-ID/secret copying is needed when the
export contains both credentials.

When switching from Stage, its configuration is preserved in private
`.aio.Stage.backup` and `.env.Stage.backup` files. The new workspace gets a
separate encryption key and ownership namespace; legacy deletion tracking is
disabled rather than reusing Stage's webhook token. Existing Runtime files,
uploads, remembered sessions and subscriptions are not migrated. Re-importing
the same workspace preserves its encryption key and ownership prefix.
Files containing credentials and backups are restricted to owner-only access.
Failed imports restore the previous local configuration.

For a new Production workspace, download its export and run the same command
with its filename. Set both OAuth credentials' Express callback allowlists and
required scopes in Developer Console before testing sign-in. Workspace import
cannot change those registrations. These source changes do not establish
production OAuth/customer certification.

To restore the original local Stage setup, restore **both** Stage backup files
and return the frontend to its Stage public configuration; do not treat the
original Stage installation as a fresh namespace and regenerate its keys.
Rebuild/restart the frontend after workspace configuration changes. See the
frontend README for public variables and configuration precedence.

`--mode singleTenant` preserves the current functional integration.
`--mode multiTenant` selects the experimental fail-closed profile described
below; naming a workspace MultitenantStage does not enable that profile by itself.

## Multi-tenant implementation status

The `multi-tenant` branch contains an initial, fail-closed backend boundary, not
a finished public-store service. The default `SERVICE_MODE=singleTenant` preserves
the existing integration. `SERVICE_MODE=multiTenant` is an experimental,
publisher-controlled build setting; clients cannot select or override it.
Do not enable it in the existing deployment expecting a production submission service.

The Workfront action factory resolves **server-owned** identity and connection services:

- `verifyTenantPrincipal(headers)` must validate the individual IMS grant,
  applicable issuer/client/expiry/scopes and authoritative organization membership.
  It returns `{ subject, organizationIds }`. A decoded token, email domain,
  echoed request header or successful legacy validator invocation is not a
  replacement for that evidence.
- `findActiveConnection(organizationId)` may override the default private registry
  reader. It must load the selected organization's
  authoritatively verified connection from an approved registry. It returns
  `{ organizationId, tenantId, connectionId, customerId, host, state: "active" }`, or `null`
  if not configured. IDs must be immutable opaque identifiers of 16–128
  letters/digits/underscores/hyphens. Replacement connections receive new IDs.
  `customerId` must be a Workfront 32-hex-character customer ID.
  The registry must enforce organization/customer/host ownership and one active
  connection per organization; this function is not a customer-supplied lookup.

The Workfront action now defaults to individual IMS client validation and
UserInfo plus same-grant Workfront `currentCustomer` and `/session` verification
against the registered destination. The selected organization header is only a
registry selector, not authorization evidence. Every permitted data read checks
current individual access and the stored customer/organization/host binding.
It does not call IMS organization discovery. The standalone organization-list
operation, sign-in diagnostic and approval action retain their separate
experimental IMS membership provider; this phase does not certify or enable them.
Server-owned principal overrides remain available, including explicit unavailable
providers. External-customer OAuth approval and publisher hosting/distribution
still need certification.

### Read-only organization and administrator preflight

The disconnected panel has **Multi-tenant administrator setup (experimental)**.
The check button is read-only. A separate explicit registration button saves the
verified binding; it never stores an administrator grant, registers subscriptions,
calls URA or enables submissions.

In `SERVICE_MODE=multiTenant`, `workfront-proxy` accepts:

- `{"operation":"listTenantOrganizations"}` with primary IMS Bearer authorization.
  No organization header is needed. The token is validated by
  `/ims/validate_token/v1` against a configured Web/SPA client, then UserInfo
  verifies the individual. `/ims/organizations/v6` supplies membership; the
  expected response is `orgs[]` with canonical `orgRef` values. Only organization
  IDs are returned, not names, profiles or subjects. Decoded token fields only
  route token validation; decoded memberships are never trusted.
- `{"operation":"checkTenantSetup","host":"company.my.workfront.adobe.com"}`
  requires no organization header. The primary individual grant is validated
  against the configured OAuth clients and UserInfo before Workfront access.
  The candidate must be a
  single-label Workfront hostname ending in `.my.workfront.adobe.com` or
  `.my.workfront.com`; arbitrary URLs, custom domains, ports and paths are rejected.
  The fixed `/attask/api/unsupported/cust/currentCustomer?fields=imsOrgID` GET
  supplies exactly one canonical customer ID and Adobe `imsOrgID`; response names
  and unrelated fields are not exposed. This is the only setup-specific alternate
  API-version route and callers cannot select its path, version or query.
  The fixed `/attask/api/v21.0/session` GET must return one `data` object with
  canonical `userID` and `customerID`, and boolean `isAdmin=true`. Its customer
  must match `currentCustomer`. Per the user-supplied Workfront contract, an
  inactive user is rejected with HTTP 401; no separate `isActive` field is
  expected. Session credentials and unrelated response fields are never returned
  or logged. The generic REST transport continues to reject session routes.
  The authenticated `currentCustomer` response is the customer/organization
  binding source. No additional standard `CUST/<id>` GET or `isIMSEnabled`
  field is required: v21 CUST metadata lists no standard operations and marks
  the object `ASP_ONLY`. Supplied user/customer IDs or administrator claims
  are rejected.

The successful setup report is explicitly `verificationOnly: true`,
`connectionActivated: false`, `submissionAllowed: false` and
`deliveryStatus: "unverified"`. It returns the resolved `organizationId` and
`customerId`, with `workfrontAccess: "verified"` rather than claiming general
Adobe organization membership. The panel uses this hostname-first operation,
not `listTenantOrganizations`; it needs no additional organization scopes.
The standalone IMS-list operation is not certified by this check. Registered
Workfront reads use product-specific verification as described above.
Other Workfront requests are fixed GETs using API v21,
at most five seconds each, without redirects, cookies, retries or writes.
Failures retain explicit proxy errors. Logs omit identifiers, and reports omit
tokens, subjects and user/access-level identifiers. `singleTenant` rejects these operations with
`MULTITENANT_MODE_REQUIRED` and otherwise preserves the existing integration.
Upstream setup-read failures name the failed step (current customer or authenticated
session) and the
upstream HTTP status when available. The response and safe summary log include
`setupStage`. Network failures do not invent an HTTP status; raw response bodies
are not exposed. HTTP 422 is a non-retried `WORKFRONT_INVALID_REQUEST`, not a
service-unavailable error.

Contracts were checked against the [Adobe IMS SDK](https://github.com/adobe/aio-lib-ims/blob/master/src/ims.js),
[UserInfo reference](https://developer.adobe.com/developer-console/docs/guides/authentication/UserAuthentication/ims),
[Workfront query wildcards](https://experienceleague.adobe.com/en/docs/workfront/using/reporting/reports/report-elements/understand-wildcard-filter-variables)
and the public [API Explorer](https://developer.adobe.com/workfront/api-explorer).
The Explorer's v21 metadata exposes `USER.customerID`, `USER.accessLevelID`,
`ACSLVL.isAdmin`, `ACSLVL.customerID`, `CUST.imsOrgID` and `CUST.isIMSEnabled`.
Field metadata alone does not establish a callable GET operation; the live
preflight confirmed HTTP 422 on the removed standard CUST GET after the current
customer, active-user and administrator checks succeeded.
The IMS SDK establishes the standalone organizations endpoint, **not** its response
schema or scopes. The current Workfront credentials produced `invalid_scope` for
that operation. The user supplied and approved the `unsupported` current-customer
route; a credential-free probe returned HTTP 401. Authenticated customer lookup,
wildcard behavior under this exact IMS grant and administrator/customer
permissions still need live confirmation.
Unexpected contracts are rejected, not guessed or silently accepted.

OAuth popup success does not imply that Workfront setup succeeded.
The resolved customer and organization appear after all checks pass, without an
organization picker. Failed IMS calls report their stage (token validation
or organization discovery), HTTP status and a whitelisted OAuth error code where
available. Raw upstream descriptions, profiles and token values are never returned.
The panel also shows the safe error code and UUID request reference.
The Workfront-based setup establishes product-specific customer access through
authenticated server reads, not decoded token memberships or caller-supplied IDs.

For a live check, the publisher must set `SERVICE_MODE=multiTenant` in the new
workspace, build/deploy its actions, rebuild/reload the frontend, then sign in
using **Sign in and check administrator setup** after entering the Workfront
hostname. A denial or response-contract error is reported explicitly; no
unapproved scope or fixed-organization validator fallback is used.
No local service-mode change, backend build/deployment or customer mutation was
performed by implementing this slice.

### Persistent registration and registered-user access

The Workfront proxy accepts these multiTenant-only operations with
primary IMS Bearer authorization and no required organization header:

- `{"operation":"registerTenantConnection","host":"company.my.workfront.adobe.com"}`
  freshly verifies the individual, same-grant customer and session, requires
  boolean `isAdmin=true`, then reserves and activates the matching immutable
  registry binding. Browser-supplied organization/customer/connection IDs and
  administrator assertions are rejected. Registration is explicit consent to
  save a shared organization binding, not permission to submit documents.
- `{"operation":"connectTenant","host":"company.my.workfront.adobe.com"}`
  verifies the individual's own customer/session without requiring admin rights,
  then requires an already-active matching registry connection. It cannot
  provision, repoint, suspend or resume a connection.
- `{"operation":"connectTenantOrganization","host":"company.my.workfront.adobe.com"}`
  is explicit administrator consent to complete both registration (including
  Database enrollment) and managed deletion-subscription setup with the same
  fresh individual grant. No connection is returned until both finish. Partial
  setup is retained for explicit reconciliation with a fresh sign-in, never
  rolled back or blindly recreated.

All return `{ requestId, data: { serviceMode: "multiTenant", registered: true,
tenantId, connectionId, imsOrgId, workfrontHost, submission } }`. The `submission`
descriptor always has `allowed:false` and `deliveryStatus:"unverified"`.
Registry `state:"active"` means the binding/claim is registered, not that
subscription provisioning or submission readiness is complete.

An explicit repeat of registration reuses the reserved identity, including after
an uncertain acknowledgement; no automatic retry or rollback occurs. Failures
remain visible with their reconciliation flag. Suspended or conflicting
connections require administrator resolution, not setup replay. No user or
administrator grants are persisted in registry records.

The panel first offers **Sign in to registered instance** and optional
tenant-bound remembered sign-in. Missing registration is classified only after
live customer/session verification: administrators receive `TENANT_NOT_CONFIGURED`
and one **Connect organization** action; ordinary users receive
`TENANT_SETUP_ADMIN_REQUIRED` and contact-administrator guidance. The supplied
hostname is displayed as text, with an explicit way to change instance/account.
The old separate preflight/register/provision controls are not shown.
Panel-only setup uses fresh SPA PKCE and keeps tokens in memory. Submission
admission is still checked separately; sign-in alone never starts a submission.
Normal Connect and the single-tenant workflow are unchanged.

### Automatic deletion subscription setup (experimental)

After registering the connection, a system administrator can explicitly run
`{"operation":"provisionTenantSubscriptions","host":"company.my.workfront.adobe.com"}`.
The panel exposes **Sign in and set up deletion subscriptions**. This changes
Workfront subscription configuration, not documents. It is not run by registration,
ordinary-user sign-in or project search.

The backend freshly validates the individual grant, customer/organization binding
and `/session` administrator status against the active immutable registration.
The user confirmed that the same-grant session response includes `data.sessionID`.
Only that backend response supplies the Event Subscription API's documented
`sessionID` header. The credential stays in invocation memory; it is never
persisted, returned or application-logged. No browser cookie, password, pasted
session ID or stored administrator fallback is used.

The managed pair is organization-wide **DOCU/DELETE** and **DOCV/DELETE**, without
object-ID or field filters. Provider requests use the fixed registered host and
`/attask/eventsubscription/api/v1/subscriptions`. Each slot has a durable
conditional create intent before POST. Competing administrators cannot acquire
the same intent. A lost acknowledgement is reconciled by exact managed callback
URL and authoritative subscription GET; it is never permission to replay POST.
A documented definite 400/401/403 create rejection releases that slot for an
explicit later attempt. A create that was never sent after an uncertain storage
acknowledgement can require publisher reconciliation rather than an unsafe retry.
Unrelated subscriptions are never altered or deleted.

Authoritative GET must confirm provider ID, customer, exact callback, object/event,
unfiltered coverage, v2, masked authentication-token suffix, and explicit null
health fields. Live Workfront GET responses use `objId:""` for all objects and
`subscriptionUrl.disabledAt` / `frozenAt`; the documented `objId:null` and
`subscription_url.disabled_at` / `frozen_at` format also remains supported.
If both health formats appear, every supplied status must confirm enabled/unfrozen
state; one healthy alias cannot hide a disabled one. Missing fields are not
interpreted as healthy. Non-empty object IDs and filters remain forbidden.
Where returned, `base64Encoding` must be false, `ownerType` must be `ADMIN` and
`userId` must be null; encoded payloads and user-limited coverage are rejected.
Only an otherwise matched, app-owned v1 subscription is
upgraded using the documented single-subscription version endpoint and reread.
Verification failures name each failed field and a safe category (missing, null,
unexpected type or masked-token mismatch) in the panel error and Runtime
`subscriptionChecks` log field, with `setupStage` identifying DOCU or DOCV.
No actual provider field values, tokens or callback URLs are included. These
diagnostics do not relax validation or authorize a replacement create.
The full webhook token is not returned by Workfront; its masked suffix is the
available configuration check, not independent proof of end-to-end authentication.
Unknown list envelopes or inconsistent pagination fail explicitly without another
create. The current bounded reconciliation reader supports bare arrays and paged
`data` arrays with `page`, `limit`, `page_count`, and `total_count`; live response
compatibility still requires testing.

Each subscription has an independent random 32-byte webhook token. Recoverable
tokens are AES-256-GCM encrypted in a separate private, environment/connection-scoped
Files record, using the existing protected `OAUTH_TOKEN_ENCRYPTION_KEY` and
purpose/environment/route/object-specific authenticated data. Verification uses
only token digests and constant-time comparison. The Workfront action now receives
that key as a final Runtime default; no key or token enters generated JSON config.
Do not rotate that key or change the callback destination without a planned
recovery: automatic secret rotation/replacement is not implemented.

The publisher callback base is generated from `AIO_runtime_namespace` (or the
existing namespace-valued `WORKFRONT_OWNER_NAMESPACE`) at build time:

```text
https://<namespace>.adobeioruntime.net/api/v1/web/expressuraproxy/workfront-delete-events/<connection-route>/<DOCU-or-DOCV>
```

Clients cannot select it. Deploy the updated receiver and Workfront action
together before using the button. The receiver has `provide-api-key:true` for
private Files configuration access, `final:true`, and activation logs disabled.
Both profiles use the managed connection-bound receiver.

Tenant ingress validates the exact route, per-subscription secret, active registry
identity/claim, customer, subscription ID and strict v2 DELETE schema for the
entire batch before writing. Database durably commits minimal ID
digests/type/source times before 200. No Files event inbox, fire-and-forget worker
or self-ping is used. The
3.5-second cancellation budget covers ingress storage transports; real Runtime
cold-start/credential-initialization performance must still be measured
against Workfront's five-second requirement.

Accepted unmatched events remain in Database without age expiry. Replay/older
events do not replace newer evidence. Non-durable writes return non-2xx for
Workfront retry; full deleted-object payloads are not retained. Bounded background
processing matches only exact server-confirmed attachments and retains immutable
evidence. Restoration/gap handling and live production capacity/retention
verification remain release gates.

A successful response reports `registrationStatus:"registered"`, both
`subscriptions[]` with `checkedAt`, `deliveryStatus:"unverified"|"observed"` and
nullable `firstObservedAt`, and **`submissionAllowed:false`**. These delivery
fields reflect read-only archived subscription observations; new accepted events
are recorded in Database, not the Files inbox. An old observation does not prove
ongoing health. Provider
registration is reread on each explicit setup/recheck; there is no unattended
administrator grant or background health/repair service yet.

### Authenticated deletion-registration health and explicit repair

The multiTenant Workfront proxy provides four strict operations:

- `{"operation":"getTenantSubscriptionStatus"}` is the silent login/status
  operation for all connected users. Input accepts **only** `operation`.
  The current same-grant Workfront session, not browser roles or IMS membership,
  determines `isAdmin`; current customer/host must match the immutable registered
  connection. It returns `{requestId,data:{tenantId,connectionId,imsOrgId,
  workfrontHost,isAdmin,submissionAllowed,health?}}`. Ordinary users receive only
  this compact decision, never health diagnostics, subscription details or
  timestamps, and make no provider subscription-management requests.
  Administrators automatically run the read-only check below using their current
  ephemeral same-grant Workfront `sessionID`, without another OAuth popup.
  Successful and failed check attempts share a durable per-connection 60-second
  rate window; explicit check/repair remains available independently.
  Healthy and stale-admissible admins receive no `health` field. An administrator
  with a failed verification receives `health` even when the previous verified
  condition still permits ordinary-user uploads. Blocked administrators also
  receive the full report described below. An absent subscription record
  returns `not_configured` without creating records, secrets or subscriptions.
  A concurrent check/repair returns the safe saved decision; session/identity,
  binding, storage and unexpected failures remain explicit errors.
- `{"operation":"getTenantSubscriptionHealth"}` requires a freshly verified
  same-grant Workfront system administrator (`403 WORKFRONT_ADMIN_REQUIRED` for
  ordinary users). It returns saved health and delivery observations without
  querying the Event Subscription API. Input accepts only `operation`.
- `{"operation":"checkTenantSubscriptionHealth","host":"company.my.workfront.adobe.com","tenantId":"<exact registered ID>","connectionId":"<exact registered ID>"}`
  freshly verifies the administrator with the same individual grant, host and
  immutable tenant/connection IDs before subscription access. It only GETs
  Workfront; uncertain creation can be reconciled to an exactly verified owned
  provider ID locally, but checking never creates, enables or upgrades subscriptions.
- `{"operation":"repairTenantSubscriptions","host":"company.my.workfront.adobe.com","tenantId":"<exact registered ID>","connectionId":"<exact registered ID>"}`
  uses the same fresh-administrator binding. It completes managed setup, safely
  reconciles uncertain creation and replaces a missing managed registration only
  after provider 404 **and** an exhaustive bounded exact-callback scan.
  At most ten pages of 100 entries are scanned; malformed or incomplete lists,
  permissions failures and timeouts never establish absence. An empty first page
  with consistent zero totals accepts either zero or one total pages. This does
  not relax the provider-404 prerequisite for replacement.
  Listing supports the observed Workfront response
  `{subscriptions:[...],meta:{page,limit,page_count,total_count}}`, the earlier
  `data` envelope and bare-list responses. Paged envelopes must have consistent
  totals across pages and the exact expected row counts. A full final page ends
  at its verified page count rather than requiring an out-of-range extra request.
  A callback found on any page prevents absence-based replacement.

The three detailed administrator operations return
`{requestId,data:{tenantId,connectionId,imsOrgId,workfrontHost,
monitoringMode:"authenticated",maxAgeMs:86400000,status,submissionAllowed,
possibleGapSince,subscriptions}}`. Overall `status` is `healthy`, `stale`,
`not_configured`, `attention_required`, `unavailable` or `unknown`. Each of the
two ordered DOCU/DOCV DELETE entries contains only `objCode`, `eventType`,
`status`, nullable `checkedAt`, nullable `lastHealthyAt`, a safe `message`,
nullable `firstObservedAt`/`lastObservedAt`, and `repairStatus`
(`idle`, `required` or `unknown`). Entry status additionally distinguishes
`missing`, `disabled`, `frozen` and `mismatch`.
Failed attempts can also contain an optional strict `diagnostic`:
`{stage,code,httpStatus,reason}`. `stage` identifies `lookup`, `list`,
`verification`, `create` or `upgrade`; `httpStatus` is the response status or null.
Codes/reasons are fixed allowlists describing HTTP rejection, unreadable JSON,
error envelopes, unrecognized lists, inconsistent pagination, transport failure,
configuration verification or scan limits. No provider response body/message,
credential, token, request URL or headers are retained in diagnostics. Successful
verification clears the diagnostic. Older health records without it remain valid.

The UI must check status silently: show no health UI to ordinary users and only
a generic ask-administrator configuration message when blocked. An administrator
with any configuration or verification problem sees only the actual problems,
safe request diagnostics and recovery controls, with all submission forms/data
hidden. The UI distinguishes confirmed upload-blocking problems from inconclusive
checks that still allow ordinary-user uploads. Healthy/stale-only administrators
see no health UI. A healthy check merely in progress does not become a failed
verification; previous failure diagnostics remain visible during a recheck.
**Check again** explicitly rechecks using the current same-grant administrator
session and bypasses the quiet 60-second rate window without opening a new OAuth
popup; explicit repair still requires fresh administrator sign-in.
The status role/decision is **not** repair authorization: repair independently
revalidates the current administrator and exact immutable connection IDs.
Ordinary-user status is saved connection-shared evidence, not a live privileged
provider check. Ordinary grants cannot be assumed to have subscription API
access. No administrator credential is retained or impersonated, no unattended
monitoring is claimed, and a later provider failure is discovered on an
authorized administrator check rather than by a background administrator token.

**Twenty-four hours is an overdue-warning threshold, not an access expiry.**
Previously verified setup remains admissible when stale or when a later check
is unavailable/permission-denied. No daily administrator sign-in is required.
The store keeps the last authoritative condition separately from the latest
attempt, so a failed read cannot clear a known disabled, frozen, missing or
mismatched registration. Absent initial verification and unresolved mutation
uncertainty also block new submissions. The same persisted decision gates
submission context, upload allocation/continuation, worker admission and new
document/version/approval claims. Status/evidence reads, confirmed-operation
reconciliation, tracked-group persistence and independently authorized requester
recall remain usable. `submissionAllowed` covers deletion prerequisites and the
experimental submission policy only, not project permissions or other services.
Successful checks of unchanged bindings do not invalidate in-flight upload
readiness revisions merely because their verification timestamps changed.

Expected provider check failures return HTTP 200 health reports after durable
persistence; identity, binding, concurrent-claim, storage and unexpected failures
remain explicit errors on detailed operations (silent status alone handles
concurrent-claim conflicts by reading the saved decision). Per-connection ETag
claims serialize setup/check/repair.
Deploy the updated Workfront proxy and frontend together for the expanded strict
status/diagnostic contract. No new environment setting or secret is required.
Other existing health readers remain compatible with the optional retained field.
Mutation uncertainty is saved **before** POST or the supported v2 upgrade PUT.
Lost acknowledgements never authorize a blind duplicate POST. Disabled/frozen
or mismatched registrations require manual recovery unless the already-supported
exact-owned v1-to-v2 upgrade applies; no guessed enable/recover endpoint is used.
Unrelated subscriptions and customer documents are never changed.

Replacement retains the same connection-bound webhook secret and bounded prior
provider IDs, so already-authenticated old deliveries can still be accepted and
matched to retained tracking during/after repair. Receipts, evidence and upload
tracking are not erased. `possibleGapSince` conservatively retains the earliest
known interruption or overdue-verification boundary; successful repair does not
recover missed notifications or establish continuous coverage. Notification
inactivity never causes failure, and delivery observations never establish
provider health.

Legacy saved registrations retain their actual verification timestamps; no
fresh defaults are synthesized. Legacy numeric inbox delivery values represent
only the first observation, with last observation remaining null until a genuine
new authenticated delivery. Deploy the updated Workfront action **and receiver
together**: new readers accept old records, but older readers do not understand
the new observation/repair fields. This is authenticated, administrator-triggered
verification/repair, not unattended monitoring: no renewable administrator grant,
new environment setting or new secret is introduced. Live provider/list
compatibility and Runtime storage behavior still require explicit deployment
validation; local tests perform no cloud mutations.

Local tests/builds do not certify live subscription creation, challenge-message
compatibility, provider list schema, external-customer authorization or production
storage. No subscription creation, document mutation or cloud deployment is
performed as part of local implementation. The publisher owns deployment and
the explicit live administrator test.

### Read-only sign-in diagnostic

`workfront-proxy` accepts `{"operation":"diagnoseSignIn"}` with an individual
IMS Bearer authorization header. It retains exact CORS origins, POST/JSON,
raw-platform-field and request-size restrictions. No other body fields are
accepted, including tokens, hostnames, URLs or organization overrides.
Unlike ordinary requests, this narrow operation can check Adobe individual
identity before requiring the configured organization header.

The frontend uses its existing panel-only SPA PKCE exchange, not the remembered
Web App/session flow. The action verifies the grant at the fixed Adobe
`/ims/userinfo/v2` endpoint. It returns no subject, profile, tokens, project
records, session capability or connection credentials. It does not save/revoke
sessions, create connections, register subscriptions or change customer data.

The HTTP 200 diagnostic report is explicitly `diagnosticOnly: true` and contains
`serviceMode`, `organizationScope`, and three checks (`adobeIdentity`,
`organizationAccess`, `workfrontAccess`). Each has an explicit
`verified`, `unverified`, `failed`, or `notChecked` status, code and bounded static
message. Check failures are reported, not converted into a connected state;
transport/input errors retain ordinary error responses.
Logs contain request IDs and check statuses, not identity/profile/token values.

- In `singleTenant`, organization scope means **configured-backend authorization**
  through the existing validator, not discovery or proof of external membership.
  A different/missing organization header leaves it unverified.
- In `multiTenant`, membership must come from the trusted principal provider and
  match the individual verified by UserInfo. Missing providers remain unverified.
  Unauthorized organizations never reach registry lookup. Verified membership
  with a missing/unavailable connection remains distinct from failed membership.
- Workfront is queried only after organization authorization and destination
  resolution. The action sends one GET to fixed `PROJ/search` with `fields=ID`,
  `$$LIMIT=1`, `$$FIRST=0`; it uses the primary sign-in token, rejects redirects,
  bounds the probe to at most five seconds and never retries. The reported
  `workfrontHost` is the configured or resolved destination, never caller input.
  This is not an administrator, URA, webhook or submission-readiness test.

This source must be deployed before the new frontend button can report results.
It does not enable unfinished multi-tenant operations or weaken ordinary gates.

### Persistent connection registry

The experimental service now has a private, Files-backed registry. It stores
bounded organization records and matching Workfront customer claims under
environment-qualified hashed keys, without the global development upload index.
After verified membership, connection lookup uses this registry unless a trusted
server adapter is supplied.

Server-side onboarding can reserve an immutable identity with `beginConnection`,
then use `activateConnection` after actual identity/admin/ownership verification.
These remain private library methods; the narrow `registerTenantConnection`
operation invokes them only after server-side administrator/customer verification.
Activation requires a matching customer claim; concurrent setup cannot create
two active connections for one organization or assign the same customer to two
organizations. Active connections cannot be repointed to another host/customer.
`suspendConnection` retains the record and claim and prevents setup replay from
reactivating it.

Conditional writes use `If-None-Match` and ETags. Multi-record activation is **not
a transaction**: incomplete reservations and claims survive failures. Unknown
acknowledgements are explicit errors, and an explicit retry reconciles the same
identity rather than generating another connection or automatically rolling back.
Missing/corrupt claims or unavailable storage never become an active connection.

This is a provisional registry implementation, not a complete production data
plane. Live storage guarantees, capacity/residency/cost approval, paginated
offboarding/retention, replacement connections, job/asset stores and secret
management remain separate work. Existing single-tenant sessions/uploads are
untouched, and submission permission remains blocked.

The Workfront boundary, with its default product-specific verifier or a trusted
server-supplied adapter:

- Validates the individual before registry access and verifies same-grant
  Workfront customer access before exposing a connection or reading projects.
  Custom membership adapters retain their prior membership-before-registry flow.
- Restricts destinations to canonical tenant Workfront hostnames and retains
  individual user authorization, fixed API paths, redirect rejection and limits.
- Supports ESM project search, document/version reads and tenant-owned upload
  status/temporary-file cleanup. It rejects broader generic REST actions and
  SessionID access.
- Requires the same signed-in individual IMS grant for invocation and Workfront
  access; separate-grant identity binding is not implemented.
- Derives versioned resource ownership from service environment, tenant,
  connection, organization and verified individual, without reinterpreting old
  ownership hashes.
- Supports `{ "operation": "getTenantContext" }` on `workfront-proxy`, using the
  ordinary IMS authorization and selected-organization headers. The sanitized
  response includes tenant/connection IDs, `imsOrgId`, `workfrontHost`, and
  `submission: { allowed: false, code, message, deliveryStatus: "unverified" }`.

This bootstrap descriptor deliberately does not grant submission permission.
The separate `getTenantSubmissionContext` operation checks the approved
experimental policy below. Arbitrary generic document mutations remain blocked;
the connector is not certified for commercial multi-tenant use.
Legacy remembered-session, upload/worker and deletion
lookup paths remain unavailable instead of reading/writing shared development
records. The multi-tenant webhook accepts only its separate authenticated
connection/object routes and durable Database event records, never the legacy receiver
contract or deletion-proof namespace.

### Experimental reuse of the existing approval connector

The publisher approved using the same user-authenticated connector as the working
singleTenant integration for experimental multiTenant testing. `approval-proxy`
now enables `listTemplates`, `getTemplate` and `getApproval` with the existing
request/response contracts and normalizers. The destination is always the
verified registered customer's host, never the configured legacy host or a
caller-supplied URL.

Primary IMS authorization and `X-Workfront-Access-Token` must be the same grant.
The default verifier uses the same configured-client IMS validation/UserInfo,
fixed Workfront currentCustomer/session reads and active immutable registration
as project search. Ordinary-user access is sufficient; no administrator token,
technical account, extra OAuth scope or organization discovery is introduced.
Provider denials remain explicit errors without alternate credentials, hosts or
automatic retries.

Deploy the updated **approval-proxy** and **workfront-proxy**, then reload the
updated add-on. In registered-instance access, sign in or explicitly resume,
click **Load registered-instance approval templates**, and choose a template to
check detail access. The publisher confirmed live template listing/detail loading
on the current registered instance. These controls only read data. The separate
guarded experimental submission path below now enables first submissions.

Commercial approval is a release gate, not a reason to redesign this working
experimental user-token route. The current
[official OpenAPI source](https://github.com/AdobeDocs/workfront-apis/blob/main/static/unified-approvals-connector.json)
documents template listing and multi-stage workflows through a distinct public
gateway, but its technical-account-only, same-IMS-org authorization is not
interchangeable with this per-user integration. No gateway/technical-account
fallback is implemented.

Offline validation passed backend syntax checks and 159 targeted backend
regressions, including real default identity flow, two registered tenant hosts,
same-grant/binding rejection, explicit connector denial and preserved write
guards. Frontend typecheck, 97 related tests and the hardened build also passed.
This describes the earlier read-routing milestone, not live submission evidence.

### Guarded experimental first submissions

The publisher approved `experimental-registration-v1`: fresh individual/customer
binding plus both saved, confirmed managed DOCU/DELETE and DOCV/DELETE
registrations. Build configuration enables this policy only in `multiTenant`.
It does not check ongoing provider health, require a synthetic delivery probe or
claim that a previously registered subscription is still healthy.

- `getTenantSubmissionContext` returns the immutable tenant/connection/org/host,
  policy and registration check timestamps, and upload `maxBytes`/`contentTypes`.
  An optional boolean `includeUploadConcurrency: true` adds
  `upload.concurrency: { perUser, perTenant }` without changing older responses.
  The frontend compares the immutable binding and checks it again before export.
- Public `prepareUpload`, `refreshUpload` and `finishUpload` use only the scoped
  service. The readiness revision binds policy, environment, connection,
  receiver, upload settings and both subscription identities/checks.
- `attachTenantDocument` accepts only `uploadId` and `projectId`. It verifies
  ownership and project access using the same fixed v22.0 ESM metadata API as
  project search, journals intent before its only DOCU POST and
  returns only confirmed `{ ID, currentVersionID }`. No browser-supplied DOCU,
  DOCV or upload handle can enroll tracking.
- Tenant `createApproval` requires that same individual's retained confirmed
  attachment, submission UUID and exact version. A conditional journal claim
  records the template/path digest before POST. Success requires provider
  confirmation and a durable `confirmed` journal record.
- A definite provider rejection permits only the same request to be retried;
  the UI continues automatically only for explicit Frame.io readiness rejection.
  Concurrent attempts, changed request digests, unknown writes and lost storage
  acknowledgements cannot authorize another POST. Confirmed and unknown journals
  survive temporary-file cleanup.

Rebuild/deploy the Workfront action, private upload worker and approval action
with the existing MultitenantStage configuration, then reload the frontend.
Complete subscription setup if necessary, sign in as an ordinary registered
user, and explicitly open the experimental form. A publisher-authorized Submit
test should confirm the Workfront attachment/template and integrated Frame.io
review. No deployment or live document mutation was performed by the assistant.

Version groups/recall were outside that initial slice and are now connected in
the following section. Proof-driven receipt cleanup, continuous health/repair,
cross-tenant retention coordination and commercial/external-customer certification
remain open. Legacy stores and arbitrary generic writes stay inaccessible.

### Guarded experimental tenant version updates and recall

Only ESM projects are supported. Version status reads request
`currentVersion:esmVersionID` in the existing document GET and display the
nonnegative integer ESM index plus one; missing or invalid indices remain
unreported. This document read uses API v22.0 because v21.0 does not expose
`esmVersionID` and rejects that explicit selector with 422. Uploads and DOCU/DOCV
writes retain the configured API version. There is no legacy version-label fallback. Neither upload path sets
a version label or number; Workfront controls numbering. ESM synchronization may
briefly report a stale index immediately after upload; a later status refresh
reads the updated value without adding polling to this lookup.

Under the existing experimental policy, the Workfront proxy now routes
`getVersionContext`, `recallApproval`, `attachVersion`, `getVersionOperation`,
`getSubmissionGroup` and `saveSubmissionGroup` through the verified customer
connection. Every request uses the signed-in individual's matching grant.
Responses bind the result to tenant/connection/org/host; the frontend rejects
substituted or unscoped responses.

The existing version coordinator is reused with a tenant-only adapter, never
the legacy version store. Groups, operation journals and target locks are
independent connection-scoped Database records, without the old Files ledger's
lifetime group/intent count limits.
Groups/operations are individual-owned; document locks coordinate the whole
connection. Per-record fingerprints plus conditional Database revisions protect
concurrent revisions without an organization-wide index or listing customers.
Retained records survive temporary binary cleanup; lifecycle reclamation remains
production work and capacity exhaustion rejects explicitly.

Only current-user, server-confirmed attachments may be enrolled in groups or
targeted for version operations. Exact submission/document/version/project
associations are checked against verified Database tracking. Untracked external heads,
superseded versions, foreign owners/connections and browser destination overrides
fail closed. New first submissions use this coordinator to create tracked DOCUs;
version updates create DOCVs on the same target. Project ESM checks and
document reads selecting `esmVersionID` use v22; uploads and document/version
writes keep the configured API version.

Recall requires the exact pending approval, editable access and the verified
current requester, rechecked immediately before DELETE. Pending/unknown states
block version writes. Durable operation/target claims precede mutations;
confirmed returned attachment IDs are journaled before secondary reads and
enrolled in Database attachment tracking before completion. Lost storage
acknowledgements can reconcile server-confirmed results without another POST.
Unconfirmed provider writes remain unknown and cannot authorize replay.

The frontend reuses the established page mapping, fixed project/format/scope,
group recall, added/excluded page behavior and partial-update recovery.
Customer-bound group references use a v2 envelope at the existing Express
metadata key; old clients reject it without overwriting. Legacy unbound links
are not silently migrated. Explicit group-link removal changes shared Express
metadata only, not remote assets, approval state or retained operation journals.
Tenant history never calls the legacy deletion-proof cleanup path.

Rebuild/deploy all workflow consumers together, including the Workfront
proxy, private upload worker and approval proxy, then rebuild/reload the panel and
Document Sandbox. No new environment settings, secrets or subscriptions are
required. The publisher should test a new first submission, pending-approval
blocking, confirmed requester recall, an edited new version on the same DOCU,
new approval/Frame.io review, and persistence after reopening Express. No
deployment, upload or recall was performed by the assistant.

Deploy while uploads/submissions are idle; older backend readers reject the new
tracking fields, so rollback requires compatible readers rather than deleting
tracking. Offline validation passed 138 targeted backend tests, backend syntax
checks, 186 frontend tests, typecheck and the hardened build. Existing bundle-size
warnings remain.

### Tenant deletion evidence and explicit shared-link removal

The publisher confirmed the first experimental end-to-end live submission
succeeded. The next slice adds `getTenantDeletionEvidence`, accepting 1-20 strict
`{ submissionId, documentId, documentVersionId }` triples. Normal individual/
customer verification resolves the immutable connection. No browser host,
organization, owner or enrollment override is accepted.

Processing is bounded and on demand in this authenticated lookup, not in the
3.5-second webhook ingestion path. Database retains events and exact matching
evidence, with unattended bounded matching and recovery. Only server-confirmed
attachments can match; early events remain retained until tracking is confirmed.
DOCU matches that document's tracked versions; DOCV matches only the exact version.
Pre-attachment events are not adopted. Unknown attachment outcomes stay untracked.

For matched assets, immutable evidence and the latest event time/type are
checkpointed on the retained Database intent before the accepted job completes.
CAS retries preserve concurrent events. Failed
or uncertain commits never return successful evidence or discard uncommitted
tracking. Matched evidence survives temporary binary cleanup. Unmatched events
are not expired by age and do not use the old 256-entry Files inbox. No global
or legacy deletion archive is consulted.

Responses include the verified tenant/connection/org/host, historical event
times and reasons only for the current owner's exact triples. They always state
`automaticCleanup:false` and `restorationStatus:"unverified"`. The publisher
explicitly chose preserving links and requiring confirmation when restoration
cannot be established. No 404, permission error or old DELETE event proves current
deletion. The old tenant `getDeletionStatus` route remains blocked.

New frontend receipts use a compact v2 connection table under the existing
metadata key, without duplicating whole collections. Legacy links stay unverified
and are not silently migrated. Saved-link removal remains an explicit,
root/document-bound, exact-identity metadata edit; it never mutates Workfront.

Rebuild/deploy the backend actions together (including consumers of the shared
workflow store such as the private upload worker and approval proxy), and rebuild/
reload the frontend. Older backend/client readers intentionally fail closed on
new metadata fields/versions. No new secrets or environment changes are needed.
Publisher testing should use new v2 receipts and only intended real deletions.
No live mutation or deployment was performed by the assistant.

Authoritative restoration/coverage detection, automatic proof-driven pruning and
continuous health remain release work; historical evidence does not complete those gates.

### Experimental tenant upload and trusted attachment foundation

The internal `createTenantUploadService` reuses sealed streaming without the
legacy global upload index. Each immutable environment/tenant/connection binding
has its own Database workflow records and Files staging/sealed objects. Conditional
Database claims reserve bytes and a retained submission identity, with resumable
reservation recovery; the live limit is 50 allocations, not 256 lifetime intents
or a shared 512 KiB history ledger. Execution admission uses
the configured per-individual/per-connection limits (new-build defaults: 3/6).

Private workers reconstruct the active registered binding from their own
individual IMS grant, verify ownership before claiming, and recheck identity and
readiness before transferring sealed bytes. Tokens are never saved in upload
metadata. Dispatch uncertainty, changed source bytes and unknown remote outcomes
retain references rather than authorizing another transfer.

The internal attachment coordinator records creation intent before its only
document POST and durably records the exact returned DOCU/current-DOCV IDs before
reporting tracked success. Browser-supplied document/version IDs cannot enroll
tracking. Missing version identity, provider errors (including definite
rejections) and uncertain acknowledgements conservatively require reconciliation,
not another POST. Retained intent/status survive temporary-file deletion.

`getUploadStatus` and `deleteUpload` use this scoped store after normal
individual/customer verification without requiring new-submission readiness.
The guarded submission operations above now route to the same service. Its
default experimental admission provider checks the saved registration pair;
without the exact enabled policy, internal mutations still fail closed.

Known-connection cleanup can remove at most ten eligible allocations per call,
after capability/worker windows, without deleting retained tracking. The existing
scheduled upload-cleanup action remains disabled in multiTenant: a durable
cross-tenant cleanup coordinator, retained-intent lifecycle, namespace-wide
admission, production storage evidence, event matching/restoration and usable
deletion proofs remain production prerequisites. This foundation and the new
submission wiring add no deployment, live document mutation or new secrets.

Validation passed all backend syntax checks and 127 focused backend tests,
including 14 new tenant-upload cases using real conditional-store code and a
synthetic blob transport. Coverage includes 60 independent connections,
competing reservations/attachment attempts, worker identity/readiness changes,
source sealing, lost acknowledgements, partial returned IDs and retained replay
protection after cleanup. This is offline evidence, not cloud-storage or live
Workfront certification.

Remaining prerequisites include supported cross-organization/admin authorization
and Workfront ownership binding, an approved transactional/paginated registry and
job store, production session key rotation and external-customer Web App
certification, a supported commercial URA adapter,
external-customer certification and lifecycle/health/rotation for the experimental automatic
DOCU/DOCV deletion subscription provisioning. Setup instructions must
require a Workfront administrator; onboarding may collect a canonical Workfront
hostname and must verify the signed-in administrator's actual permissions.

The confirmed readiness policy allows the first submission after authoritative
registration checks succeed for both subscriptions and the remaining tenant
services are ready. Delivery initially stays “unverified”; it is tracked separately
from submission readiness as genuine Workfront notifications arrive. A quiet
subscription does not by itself block submission. Missing/disabled subscriptions,
lost authorization, receiver/storage failures or known coverage gaps still block.
No manual subscription fallback or test-document mutation is introduced; a
self-ping or registration response must never be labeled verified delivery.
Public release remains blocked by the unfinished services above, not by the
absence of a synthetic pre-submission delivery test.

## Prerequisites

- Node.js 22 and npm.
- Adobe I/O CLI v11 or newer (`npm install -g @adobe/aio-cli`).
- App Builder entitlement and Developer/System Administrator access to the
  intended organization, Developer Console project and workspace.
- An Adobe IMS login for deployment (`aio login`). Runtime namespace credentials
  alone do not authorize `aio app deploy` with CLI v11+.

Use your own organization's App Builder project and a dedicated workspace for
each environment. Deployment identifiers are required build-time settings, not
source constants or caller inputs. Each deployment targets one configured
organization and Workfront tenant in `singleTenant` mode. Experimental
`multiTenant` mode uses verified per-organization registrations instead; it is
not certified automatic public-store onboarding.

Do not set `AIO_CLI_ENV=stage` just because your workspace is named Stage:
a workspace name is not Adobe's separate staging CLI environment.

## Project credentials and services

Create or obtain the following in
[Adobe Developer Console](https://developer.adobe.com/console/). Keep development
and production credentials separate. A workspace export supplies deployment
configuration; it does not by itself create the OAuth registrations below.

| Item | When needed | Configuration |
| --- | --- | --- |
| App Builder workspace with Adobe I/O Runtime namespace | Always | Export the intended workspace and import it with `aio app use`. The CLI supplies the Runtime namespace, API host and namespace authentication in local configuration. |
| OAuth **Web App** user-authentication credential | Persistent `oauth-session` sign-in | Set `OAUTH_WEB_CLIENT_ID` to the frontend's Web App client ID. Store its client secret only in backend `.env` as `OAUTH_WEB_CLIENT_SECRET`. Request the scopes and redirect documented below. |
| OAuth **Single Page App** user-authentication credential | Separate `oauth-code-exchange` flow | Set `OAUTH_SPA_CLIENT_ID` to the frontend's SPA client ID. Use authorization code + PKCE. This action uses no client secret and does not provide persistent refresh sessions. |
| Independent token-encryption key | Persistent `oauth-session` sign-in | Generate 32 cryptographically random bytes, encoded as 64 hex characters; store as `OAUTH_TOKEN_ENCRYPTION_KEY`. This is application-generated, not a Developer Console credential. |
| App Builder Files access | Sessions, file staging, versioning and deletion records | The Files SDK obtains access through Adobe's Token Vending Machine using Runtime credentials. No separate Azure/S3 keys or external storage account are configured by this app. Verify Files access in the target workspace. |
| Workfront deletion webhook token | Optional deletion cleanup only | Generate a separate 32-byte random token, encode as 64 hex characters, and store as `WORKFRONT_DELETE_WEBHOOK_TOKEN`. Pair with `WORKFRONT_CUSTOMER_ID` and register the two subscriptions described below. |
| I/O Management API with OAuth Server-to-Server credential | Optional unattended deployment/CI or an appropriately authorized server-side invocation caller | Follow Adobe's CI/CD guide for workspace export, credential context and deployment scopes. This is separate from the user OAuth flow and is **not** a Workfront technical-account fallback. |

The current manifest builds/deploys both OAuth actions, so both public client ID
settings are required for a build, even if the frontend uses only one flow.
The Web App secret and encryption key are required when invoking the session
action, not for offline tests or building configuration.

### Register the user OAuth credentials

In the Console project/workspace, add the API/service needed for your integration
and select **OAuth User Authentication**, then **Web App** or **Single Page App**
as appropriate. Available credential types/scopes depend on the selected API and
your organization's entitlements; confirm the credential's **Scopes** tab rather
than assuming every API offers the same choices.

For the Web App session flow, the authorization request must use:

```text
additional_info.roles offline_access additional_info.projectedProductContext profile openid
```

The backend sends and validates this fixed scope set. `offline_access` is needed
for refresh tokens. Do not use a SPA credential's client ID/secret in the Web App
flow, and do not add arbitrary scopes without updating the backend's scope policy.
The Web App credential must be authorized for the intended Workfront users and
organization; a successful Adobe login alone does not grant Workfront access.

Use the Express SDK callback as the default redirect URI:

```text
https://express.adobe.com/static/oauth-redirect.html
```

Configure the Console redirect pattern narrowly for that callback. The backend
also accepts exactly `https://new.express.adobe.com/static/oauth-redirect.html`
for legacy SDK callers; register it only if your frontend uses it. No arbitrary
redirects are accepted. The OAuth redirect is **not** the Runtime action URL or
the add-on iframe origin. CORS allowlists separately contain the iframe origin.

The SPA exchange must use the SPA registration and its registered redirect/PKCE
parameters. It returns an access token only, not a refresh token or session.
Use the Web App session flow when persistent sign-in is required.

Deployment login (`aio login`), Runtime namespace authentication, the caller's
Adobe IMS invocation token, and the user's Workfront token are different
credentials. Never put namespace authentication or the Web App client secret in
the frontend. Ordinary proxy requests supply user tokens at request time;
there is no static Workfront API key, username/password or technical account to
configure in `.env`.

### Import your workspace: `.aio` and `.env`

1. Select the intended organization, App Builder project and workspace in the
   Console. Download its workspace JSON using **Download all** on the workspace
   overview. Treat that export as a secret even if some fields are just metadata.
2. Keep the export outside the repository, preferably in an access-controlled
   local directory. From this application's root, run:

```sh
npm ci
aio login
aio app use /secure/local/path/to/your-workspace.json
aio where
```

3. If prompted to merge existing `.aio` and `.env`, preserve application settings
   that belong to this environment and use the newly selected workspace's
   deployment credentials. Check `aio where` before any build/deploy. Do not
   carry secrets from an unrelated workspace into the new one.
4. Append the application settings below to the generated `.env`. Use
   `.env.example` as a reference, **not** as a replacement for the generated file.

The CLI manages these local files:

| File | Purpose | Handling |
| --- | --- | --- |
| `.aio` | Selected project/workspace, organization, service and credential metadata. The current structure includes `project.id`, `project.org.ims_org_id`, `project.workspace.id` and `project.workspace.details`. Future exports can include sensitive credential details. | Let `aio app use` generate it; do not commit it or transplant individual IDs from another project. |
| `.env` | Generated `AIO_runtime_namespace`, `AIO_runtime_apihost`, `AIO_runtime_auth`, plus this app's private and public settings. | Preserve generated values; append application settings privately. Never print the full file in logs or paste it into tickets/chat. |
| Workspace JSON export | Recreates the selected workspace configuration; can contain Runtime authentication and OAuth secrets. | Keep outside Git and store a protected backup. Renaming it does not make it safe. |

Importing an export does not necessarily populate this app's custom
`OAUTH_WEB_CLIENT_SECRET` variable. Copy the secret for the **matching Web App
registration** into that variable manually in a private editor. Never infer
that a secret from a different exported OAuth credential is interchangeable.

The existing `.gitignore` excludes `.aio`, `.env`/`.env.*` (except `.env.example`),
the project's Stage/Production export filename patterns, generated action
`config.json` files, manifests, `dist/` and dependencies. Arbitrarily named
workspace exports are not all covered, so keep them outside the checkout.
Before sharing, verify exclusions without displaying file contents:

```sh
git check-ignore -v -- .env .aio
git status --short --untracked-files=all
```

Do not use `git add -f` on private configuration. Ignore rules do not protect files
already tracked; if credentials ever enter Git history, remove the exposure and
rotate them. Restrict local file access, and use an approved secret store for
workspace backups or CI reconstruction of these files.

### Configure the application in `.env`

Append settings like these, replacing placeholders with your environment's
details. The placeholder example is documentation, not a file to deploy unchanged:

```dotenv
WORKFRONT_HOST=your-tenant.my.workfront.adobe.com
IMS_ORG_ID=<your-24-hex-IMS-organization-id>@AdobeOrg
OAUTH_WEB_CLIENT_ID=<your-Web-App-client-id>
OAUTH_SPA_CLIENT_ID=<your-SPA-client-id>
# New installation: use its Runtime namespace; existing installation: KEEP its original prefix.
WORKFRONT_OWNER_NAMESPACE=<stable-ownership-namespace>
ALLOWED_ORIGINS=https://localhost:5241,https://your-add-on-id.wxp.adobe-addons.com
WORKFRONT_PROXY_ALLOWED_ORIGINS=https://localhost:5241,https://your-add-on-id.wxp.adobe-addons.com
OAUTH_ALLOWED_ORIGINS=https://localhost:5241,https://your-add-on-id.wxp.adobe-addons.com
WORKFRONT_API_VERSION=21.0
UPSTREAM_TIMEOUT_MS=8000

# Required only for persistent Web App sessions:
OAUTH_WEB_CLIENT_SECRET=<your-Web-App-client-secret>
OAUTH_TOKEN_ENCRYPTION_KEY=<independent-64-hex-character-key>

# Optional deletion cleanup: leave BOTH empty to disable it.
WORKFRONT_CUSTOMER_ID=
WORKFRONT_DELETE_WEBHOOK_TOKEN=
```

Generate the encryption key privately with a cryptographically secure generator,
such as `openssl rand -hex 32`, and save it directly using a private local
workflow/password manager; do not include its output in a shared transcript.
Generate a different value for the optional webhook token. Never reuse the client
secret as either key. Key changes invalidate existing encrypted sessions.

Optional upload quotas, retention, file types and deadlines are listed in
`.env.example` and [WORKFRONT_UPLOADS.md](../WORKFRONT_UPLOADS.md).

#### Publisher Server-to-Server credential

Use feature-neutral names for the publisher's backend OAuth Server-to-Server
credential. Private diagnostics, maintenance and recovery actions consume these
aliases through final Runtime default inputs; public actions use protected Runtime
credential injection instead of public alias defaults. Setting them does
not provision a database, move customer metadata, change individual OAuth
authentication, or activate a Database-backed submission/webhook path.

```dotenv
ADOBE_S2S_CLIENT_ID=
ADOBE_S2S_CLIENT_SECRET=
ADOBE_S2S_SCOPES=
AIO_DB_REGION=amer
```

Use the selected workspace's S2S credential with **App Builder Data Services**
enabled. Copy its client ID, secret and complete scope list from Developer Console,
not the Web App/SPA credentials or user-login scope list. Use the existing
`IMS_ORG_ID` for the publisher organization; no separate feature-specific
organization, technical-account ID or JWT private key is needed for this OAuth
client-credentials setup. `amer` is the selected United States database region.
Use one S2S credential per workspace; do not share MultitenantStage's credential
with Stage or Production.

`EXPRESS_REVIEW_*` and `SERVICE_API_KEY` are not consumed by the current action
code/build hook. Existing review-prefixed S2S values may be moved to the generic
aliases only if they belong to the selected workspace and have the required API
access; otherwise use the newly enabled workspace credential. The old review
variables can then be removed from local configuration. This does not enable or
depend on native Express review synchronization.

Keep all S2S configuration backend-only. Do not copy it into the Express frontend,
public generated JSON or source control. Leave CLI-generated `AIO_*` workspace
credentials, `OAUTH_WEB_CLIENT_ID`, `OAUTH_WEB_CLIENT_SECRET`,
`OAUTH_SPA_CLIENT_ID`, `OAUTH_TOKEN_ENCRYPTION_KEY` and
`WORKFRONT_OWNER_NAMESPACE` unchanged.

##### CLI credential mapping

The installed Database CLI and Runtime credential-injection implementation use
`IMS_OAUTH_S2S_*`, not this application's feature-neutral aliases. Map these
**in the command's environment**, without adding duplicate secrets to `.env`:

| CLI setting | Application source |
| --- | --- |
| `IMS_OAUTH_S2S_CLIENT_ID` | `ADOBE_S2S_CLIENT_ID` |
| `IMS_OAUTH_S2S_CLIENT_SECRET` | `ADOBE_S2S_CLIENT_SECRET` |
| `IMS_OAUTH_S2S_ORG_ID` | `IMS_ORG_ID` |
| `IMS_OAUTH_S2S_SCOPES` | JSON-encoded array from `ADOBE_S2S_SCOPES` |
| `AIO_RUNTIME_NAMESPACE` | Generated `AIO_runtime_namespace` |

For `aio app db` commands, the installed CLI also accepts the client secret as a
JSON-encoded single-element array. For deployment/Runtime credential injection,
use the literal client-secret string; do not inject that JSON array as the secret.
Use a dotenv-aware Node launcher, not `source .env`, because application settings
can contain JSON or values that are not equivalent shell syntax. Never print
credentials, use verbose/debug output, or paste full failed activation records.

Deploy only `application` with `--no-web-assets --no-publish` when working on this
backend; this leaves the separately developed publisher administration extension
and its web assets out of that deployment. Verify MultitenantStage and `amer`
before provisioning. Index setup is explicit; provisioning/deployment alone does
not migrate a connection.

#### Database-only enrollment and authority

New multi-tenant registrations are Database-first. After authenticated Workfront
administrator/customer verification, `registerTenantConnection` reserves the
immutable connection as `pending`, initializes empty Database authority and
an immutable Files routing marker, then activates it. Missing Database credentials,
missing indexes, changed bindings or unconfirmed storage prevent activation:
there is no new-tenant Files fallback. Resume registration with the same reserved
connection after resolving the failure; do not delete its partial setup.

`actions/database/enrollment.js` uses one durable enrollment identity and
conditional writes so competing/retried setup converges. Only never-active,
empty pending connections use this path; no execution drain or history migration
is necessary. Both deployment profiles now require Database tracking. Legacy
Files-backed tenant tracking and its migration implementation have been removed,
based on the operator's confirmation that all existing tenants are migrated.

New connections still require the existing managed deletion subscription setup
before submission. Webhook events are stored in Database. Archived subscription
delivery observations may be read without mutating old inbox records. Registry, OAuth sessions,
subscription configuration, routing markers and export binaries still use Files.
Database-first registration reuses the deployed publisher credential and indexes;
it neither provisions a separate Database per customer nor grants frontend
Database access.

The actual public upload, approval, version/group and
deletion-evidence routes, private upload worker and authenticated webhook use
Database persistence. They reject missing/mismatched authority or an
unavailable/incompatible Database rather than selecting Files. All existing
completed routing markers and Database identities remain valid and unchanged.
No upgrade step deletes historical stored records.

Implemented source:

- Pinned `@adobe/aio-lib-db` 1.1.0 and the smaller
  `@adobe/aio-lib-core-auth` 1.2.0 dependency rather than the entire SDK.
  The build hook records only non-secret publisher identity, namespace, scopes
  client-ID digest and region in an ignored action-private configuration. It rejects partial
  S2S configuration and any configured Database region other than `amer`.
  Missing S2S configuration fails the build in both profiles.
- A private Node.js 22 read-only status action. It binds the credentials to the
  configured publisher organization/client/scopes and the executing Runtime
  namespace, passes explicit `amer`/namespace to the SDK, verifies the resulting
  SDK binding, closes its client, and returns sanitized failures. It rejects
  local-development and custom Database endpoint overrides. It never accepts a
  caller's access token, exposes credentials, provisions, creates indexes,
  mutates customer records, or marks `cutoverReady: true`.
- Explicit `ensureIndexes(client)` / `inspectIndexes(client)` helpers in
  `actions/database/schema.js`, **not** a deployment hook. Independently
  addressable `tenant_{controls,intents,uploads,groups,operations,targets,events,evidence}_v1`
  collections, plus independently stored metadata-write journals, have scoped identity indexes; intents add unique owner/submission
  and document/version lookup indexes, events add a pending-work index, and
  evidence adds a submission index. Readiness rejects TTL indexes, sparse/partial
  replacements and incompatible unique/key definitions.
- Low-level `TenantMetadataRepository` primitives, not a workflow adapter.
  Point operations and bounded keyset pages include environment, tenant,
  connection, organization, customer, host and owner binding. Document target
  claims/events/write journals are connection-wide; groups/operations/intents/evidence are
  owner-scoped. Inserts retain stable retry identities. Competing revision
  writes use a single conditional `findOneAndUpdate`, not transactions or
  atomic-bulk assumptions. Lost acknowledgements cannot grant a new external
  write; unknown operations are terminal, and evidence is immutable.
  No API deletes or age-expires durable records.
- Historical Files intent/group/operation/target count ceilings do not apply to
  Database histories. Live binary-byte, staging-allocation and execution quotas
  remain enforced.

`actions/database/routing.js` checks the immutable Files cutover pointer and the
matching verified scoped Database authority. Missing or incomplete markers reject
admission; no environment flag or browser field fabricates authority. The persisted
`migration`/`migrationId` field names are retained only for compatibility with
completed installations, not as an executable migration facility.
Public actions consume Runtime-injected S2S credentials; aliases are not public
default inputs and caller overrides are rejected. Private maintenance/recovery
actions use final inputs or Runtime injection. No S2S secret enters frontend JSON.

##### Database-backed tenant workflow integration

`actions/database/workflows.js` now supplies a real
`createDatabaseTenantWorkflowStore(config, context, { client, files, fetch, registry })`
entrypoint. It checks all required indexes, the exact verified connection and an
existing scoped `controls/authority` record declaring Database authority with a
migration identity. It does **not** create that authority record or provide a
configuration flag to fabricate authority. Production routing always selects this
adapter after verifying the existing marker and Database control. A missing/incompatible authority record fails closed, never falls back
between stores.

`createDatabaseTenantWorkflowServices(config, context, dependencies)` constructs
that checked store and returns working `uploads`, `versioning` and
`recoverUpload` entrypoints with the verified individual dependencies supplied
by the backend. Neither factory is selected by an environment flag or a browser
request.

After verified cutover, routing injects this store
into the existing `createTenantUploadService(config, context, { store, ... })`.
The existing approval hooks (`claimApproval`/`recordApproval`), attachment service,
private upload `runWorker`, and `createTenantVersioningService` then use Database
point operations. This is the same guarded coordinator as the Files path, not a
second reimplementation of provider mutations or an all-history read/edit adapter.

Implemented behavior:

- Each `intents` record owns one submission's durable tracking plus its temporary
  upload metadata, allowing transfer and attachment state to change in one
  conditional write. Submission, document/version and job lookups are indexed;
  groups, version-operation journals and connection-wide document claims are
  separate records. The Database adapter deliberately rejects `read()`/`edit()`
  historical-ledger calls. Existing migrated upload IDs can be found through the
  owner/submission index without deriving replacement IDs.
- A bounded control record contains **only up to 50 live byte/execution quota
  reservations**, never historical uploads, groups or evidence. Allocation and
  execution journals persist before cross-record reservations. Retrying the
  same original identity reconciles lost quota acknowledgements. Completed
  transfers release execution slots; confirmed binary cleanup journals and
  releases byte reservations without deleting durable outcomes.
- Dispatch has its own conditional `prepared -> dispatching -> confirmed`
  journal. A crash while still prepared can resume safely. An uncertain
  dispatch claim/attempt cannot acquire a second dispatch authorization.
  Tokens remain invocation-only and are not stored in Database records.
- `recoverUpload(uploadId)` resumes reservation/release checkpoints without
  issuing provider calls. `cleanupUploads()` inspects only the bounded live
  reservation set and removes at most ten eligible binary allocations. Unknown
  outcomes survive binary cleanup and block submission-identity recycling.
- Approval binding, owner/connection checks, project/ESM checks, readiness
  revision checks, single-worker claims and configured per-user/per-connection execution
  admission still apply. The version coordinator journals provider confirmation
  before enrolling its attachment; `getVersionOperation` repairs a crashed
  enrollment/completion checkpoint without repeating DOCU/DOCV creation.
- New writes require active canonical and Database connection state. Existing
  outcome checkpoints can continue while the exact same connection is draining
  or suspended; purged/replaced bindings fail closed. Each domain mutation first
  registers a bounded writer permit, stores its independently addressable journal,
  and atomically advances the permit before dispatch. Recovery can reapply only
  the same conditional metadata write, never a provider request. Preparing permits
  can be fenced after the execution window; their late producer cannot advance.
  Existing publisher offboarding suspends canonical admission, fences Database
  authority, cancels unclaimed queued work and counts retained work/events through
  scoped queries. Unknown outcomes, proofs and data are not erased; existing remote
  cleanup authorization/retention blockers and `readyForRemoval:false` remain.

Offline tests exercise 260 complete prepare/transfer/attach/cleanup lifecycles
and their retained version operations, 55 groups, competing writers, quota
reservations, dispatch and provider acknowledgement loss, restart recovery,
DOCV/recall, approval ownership and in-flight completion during suspension.
Public-route tests additionally exercise 260 prepare/cleanup lifecycles, 55 group
saves and real approval/evidence routing under verified Database authority.
Crash/authority/offboarding tests cover absent/lost metadata acknowledgements,
immutable marker mismatches, archived delivery observations, authenticated ingress,
a 366-day outage, exact DOCV and
multi-version DOCU matching, late enrollment and bounded 50-event fanout.

##### Durable deletion processing

Accepted Database events have **no TTL**. Authenticated deliveries persist before
the webhook acknowledges, with a 3.5-second whole-ingress acknowledgement deadline. A bounded
multi-event delivery is one small durable job; private processing expands it into
independent event jobs, avoiding fifty sequential writes on ingress. Retries use
stable identities. `database-delete-worker` privately processes an exact scoped
job; `database-recovery-sweep` runs every minute and scans bounded pending/expired
leases plus attachment-matching outboxes. Neither requires Workfront credentials,
an IMS user session, browser activity or a publisher-admin login.
The sweep also uses an indexed, bounded writer-recovery scan, including connections
with no event/outbox records; an abandoned upload admission does not require a
browser/admin session to release its fenced metadata permit.

The same private timer now cleans abandoned Database staging: its indexed scan
selects at most 25 connections with live reservations and inspects at most ten
reservation slots per connection. A persisted cursor rotates slots across owners;
owners come only from verified, scoped reservation metadata, never action inputs.
Admitted passes advance the cursor/schedule before binary I/O, and binding failures receive
independent durable backoff, so an unavailable first page cannot starve another
connection. This never scans historical intents or requires a user/Workfront grant.
Suspended connections defer staging cleanup without changing event pause counts.

Cleanup preserves capability expiry, active-worker/unknown-outcome safety windows,
attachment-use fences and terminal retention. The conditional deletion claim
rechecks capability/state timestamps against concurrent refresh or dispatch.
Partial Files deletion is safely retried: both exact staging/sealed objects must
be confirmed absent before releasing the reservation and byte quota. Durable
intent identities, unknown outcomes, attachment tracking, groups and proofs remain.
Monitor `cleanupConnectionsPending`, `cleanupInspected`, `cleanupPaused`,
`stagingDeleted`, `stagingFailed`, `reservationsReleased` and `reservedBytesReleased`.
Explicit index setup includes `staging_cleanup_v1`; run the private schema operation
when installing these source changes. Pre-cutover Files and singleTenant cleanup
remain unchanged.

Matching commits immutable evidence and the scoped intent proof before completing
the event job. Matching and enrollment wake compare full event seconds/nanoseconds
against millisecond attachment time: an earlier same-second deletion cannot
invalidate a restored attachment. Failed jobs back off and quarantine after ten processing failures;
the private operator can explicitly retry them. An unmatched successful scan may
classify an event unrelated after its enrollment grace, then retains it for another
24 hours. Each sweep conditionally disposes at most 25 eligible unrelated records,
using an indexed enrollment recheck and a short attachment-enrollment fence.
Concurrent wake/reclassification wins through revision checks. An unconfirmed
delete retains its fence; recovery invalidates the old delete revision before
releasing admission. Confirmed provider/other metadata checkpoints remain writable.
Completed event-write journals redact their redundant notification payloads;
bounded sweep recovery also redacts orphaned completed journals. No TTL applies
to pending, processing, quarantined or matched events, durable tracking or proofs.
Later attachment enrollment wakes unrelated records within retention. Outage age does not silently expire
pending work. Suspended connections pause jobs; their retained outboxes/jobs are
rescheduled without blocking active connections. Pre-processing binding failures
receive conditional scheduling-only backoff and quarantine after ten failures,
without altering the accepted event or its provider outcome. Sorting by retry
schedule prevents a failing first page from starving other tenants. Monitor
`admissionQuarantined`, `journalQuarantined`, `schedulingFailed` and `failureCodes`;
explicit scoped retry preserves the original acceptance identity.
Evidence continues to report
`automaticCleanup:false` and `restorationStatus:'unverified'`: historical deletion
does not prove current nonexistence or authorize receipt/metadata cleanup.

Release prerequisites, in order:

1. An authorized operator must verify the selected workspace's App Builder Data
   Services entitlement, refreshed S2S scope grant and provisioned Database in
   `amer`. No provisioning/deployment/live Database write was performed for this
   change. Provisioning is not automatic in the manifest.
2. Review and explicitly run index setup in an authorized isolated maintenance
   context. Index setup is a write and is not exposed by `database-status`.
   The private status action can inspect indexes after an operator-controlled
   deployment, but successful status does **not** certify an individual
   connection's Database authority.
3. Perform an isolated live SDK smoke test: validate index response shapes,
   unique owner/submission collisions, conditional-update return shapes,
   competing writers, lost acknowledgements and bounded cursors. Offline mocks
   and import/syntax checks are not a live Database compatibility claim.
4. Verify deployed Runtime credential injection, private action authorization,
   scheduler delivery and webhook acknowledgement latency in that isolated
   workspace. Deploying the backend `.env` alone does not deploy these source
   changes, provision Database, create indexes or cut over a connection.
5. Migrate an explicitly selected active connection using the private protocol
   below. Preserve provider bindings and unresolved outcomes. No flag toggle or
   stale Files fallback is a safe rollback after new Database writes.

##### Explicit operator protocol

Use an authorized Runtime operator, not a new administration UI. Invoke
`expressuraproxy/database-maintenance` privately with JSON-equivalent inputs:

Before fencing customer data, invoke `{ "operation": "probe" }`. It verifies
actual SDK insert acknowledgements, unique indexes, competing conditional claims,
stale revisions, exact and absent-record reads, and bounded cursors using temporary records in
`express_ura_sdk_probe_v1`, then removes those records. Any verification or cleanup
failure stops the protocol; no customer records are used by this probe.
Single-record reads use a bounded `find` cursor: the live Database service can
report an unsuccessful HTTP 200 response for a missing `findOne` result instead
of returning `null`. Cursor failures and invalid response shapes remain errors;
only a verified empty result is treated as absence.
The SDK also retains 64-bit BSON integers as `Long` instances (which appear as
`{low,high,unsigned}` in JSON diagnostics). Read and conditional-update results
normalize these with the official BSON library before validating timestamps and
record digests. Unsafe integers are rejected rather than rounded; ordinary JSON
objects with similar field names remain unchanged. The probe checks zero/false/empty values and a real millisecond
timestamp through reads, conditional claims and cursors.
For read-only connection discovery, invoke `operation:"connection"` with the
customer's exact `organizationId` and canonical `host`. It verifies the active
registry binding and Database authority, and returns its IDs plus Database
retained-intent, staging-allocation and in-flight counts
without fencing or changing customer records. Do not fence during active uploads.

1. `{ "operation": "schema" }` explicitly creates/verifies indexes. This is a
   Database write, never a deploy hook. Read-only `database-status` does not do it.
2. Verify the existing connection with `operation:"connection"` and inspect
   Database status, subscription health and normal application behavior.
3. Monitor private sweep aggregate `pending`, `quarantined`, `failed` and recovery
   counts, and verify Runtime rules. Migration operations `begin`, `step` and
   `status` are not supported. Never manufacture authority markers or delete
   retained records to bypass a failed verification.

Private maintenance accepts `operation:"backlog"` or
`operation:"recoverWriters"` with the exact organization/tenant/connection (no
migration ID). `operation:"retry"` additionally requires the retained quarantined
`jobKey`; it requeues rather than erases the original accepted job. The private
`database-delete-worker` accepts `operation:"process"` with that same exact
connection and job key. All failures are sanitized; accepted records remain.

Keep existing staging binaries, encrypted sessions and tenant/subscription
registry in Files. Historical archived inboxes are not an active tracking source.
Observe Workfront delivery/retry health; unacknowledged remote notifications are not a complete-coverage
claim. Entitlement/provisioning, live SDK compatibility, deployed injection and
latency, rule operation and isolated cutover evidence are still operator gates,
not completed or certified by offline tests.

**Remote-request outcome caveat:** installed `aio-lib-core-auth` 1.2.0 has no
AbortSignal parameter for cold token generation, and `aio-lib-db` 1.1.0 exposes no
supported AbortSignal on connect/CRUD/close. SDK initialization uses the supported
`{token, region:"amer", ow:{namespace}}` contract. The handler returns a bounded
retryable failure, cancels supported Files fetches, and checks cancellation after
setup and before every subsequent Database operation. Offline stalled-token,
Files, late-insert and stalled-close tests verify the actual ingress contract:
no success acknowledgement before durable commit; no delayed application
callbacks starting subsequent metadata writes or processing; and a 3.5-second
retryable response even while connection close is unresolved.

An already-received remote insert can commit after a 503, just as a Files PUT
can. This is ordinary distributed outcome uncertainty, not a requirement to
cancel or roll back the server's accepted request. The late-commit/duplicate-retry
test verifies that the same authenticated notification converges on one stable
event identity, recovery finishes the original writer journal, and private
processing commits one immutable proof. Repeated retries preserve the accepted
timestamp and completed outcome. Strict server-side quiescence is not required
and unsupported remote cancellation is not, by itself, a cutover blocker.
Isolated live latency, SDK response/conditional-write contracts and Runtime
deadline/credential/scheduler behavior still require verification before
activation. No global transport patch or detached event processor is used.
Connection-close failures are sanitized errors, including an additive cleanup
warning on a primary failure.

Offline checks (Node 22; none runs the build hook):

```sh
node --test test/database*.test.js test/tenant-uploads.test.js test/tenant-subscriptions.test.js test/tenancy.test.js
npm run check:database
```

The installed Database SDK loads `dotenv/config` at import time and may prefer a
manifest region over its explicit init option. Keep SDK imports lazy inside the
private Runtime connector; do not casually import it from local scripts that
could load private environment files. The connector checks the effective SDK
region before connecting. The application build hook itself loads `.env`, so
an ordinary `aio app build` is not a no-private-config offline validation step.

Contract references:
[Database/authentication](https://developer.adobe.com/app-builder/docs/guides/app_builder_guides/storage/database),
[Runtime operations](https://developer.adobe.com/app-builder/docs/guides/app_builder_guides/storage/db-runtime-actions),
[compatibility limits](https://developer.adobe.com/app-builder/docs/guides/app_builder_guides/storage/db-mongo-compatibility),
[index setup](https://developer.adobe.com/app-builder/docs/guides/app_builder_guides/storage/db-post-deploy-setup),
and [SDK source](https://github.com/adobe/aio-lib-db).

The pre-build hook validates public configuration and generates ignored JSON
bundled into the actions. Missing/invalid host, organization, either client ID,
or ownership namespace stops the build rather than selecting another deployment.
Host, identifiers, origins, API version and timeout are **not
caller-overridable Runtime inputs**. The Web App secret, encryption key and
optional webhook token are instead deployed as protected action default inputs
through `app.config.yaml`; keep `final: true`. Rebuild/redeploy after changes.
Missing Web App secrets fail closed when using the session action; they are not
required just to build the public configuration.

- `WORKFRONT_HOST`: DNS hostname only, with no scheme, port, credentials or path.
- `IMS_ORG_ID`: the Console organization's 24-hex identifier ending in
  `@AdobeOrg`, not the Workfront customer ID or numeric Console organization ID.
- `OAUTH_WEB_CLIENT_ID` / `OAUTH_SPA_CLIENT_ID`: public IDs for the two distinct
  registrations; the backend uses the configured value in actual IMS requests.
- `WORKFRONT_OWNER_NAMESPACE`: stable ownership-hash prefix, 1-256 ASCII letters,
  digits, underscores or hyphens. For a new installation, use its Runtime
  namespace. For an existing installation, retain the exact original prefix
  even if deployment moves to a differently named Runtime namespace.
- `ALLOWED_ORIGINS`: comma-separated exact origins. The existing code's one supported suffix
  rule, `https://*.wxp.adobe-addons.com`, matches exactly one DNS label over
  HTTPS, without a port, path or trailing slash. It temporarily trusts other
  Adobe-hosted add-ons, not just yours. Prefer the exact-origin configuration
  shown above instead of that broad default.
- `WORKFRONT_PROXY_ALLOWED_ORIGINS` and `OAUTH_ALLOWED_ORIGINS`: independent
  exact HTTPS origin lists; no wildcard support. Configure all three lists for
  the frontend you actually deploy.
- `UPSTREAM_TIMEOUT_MS`: integer 100-8000 ms, applying to each Workfront fetch,
  including response consumption, except document creation through
  `workfront-proxy`, which has a fixed 30000 ms limit. IMS validation has a
  separate 5000 ms limit.

Browser requests must have an allowed origin. Requests without an Origin
header are supported for authenticated server-to-server callers; CORS is
not an authentication mechanism. `"null"` and arbitrary origins are rejected.
No wildcard `Access-Control-Allow-Origin` or credentialed-cookie CORS is used.

### Validate before deployment

```sh
npm run check
npm test
npm run build
```

The build requires the Adobe CLI on `PATH`. Tests are offline/mocked; a passing
build is not proof of OAuth registration, tenant permissions, Files CORS or
successful live Workfront integration. Deploy only after confirming the target
workspace and the identifier settings below.

## Identifier privacy and portability

Client IDs, IMS organization IDs, tenant hostnames, workspace/project IDs and
Runtime namespace names are **identifiers, not passwords**. They do not need
rotation just because they appear in source. They can still disclose deployment
relationships, and some are security boundaries. The configuration follows
these rules:

| Identifier | Recommendation |
| --- | --- |
| Tenant hostname and example URLs | Committed documentation uses placeholders and tests use synthetic data. Set the required `WORKFRONT_HOST` in ignored `.env`; there is no original-tenant fallback. |
| IMS organization ID | Set required `IMS_ORG_ID` in ignored `.env`. The build validates its format, and the Workfront proxy compares incoming organization headers exactly with that configured value before any upstream call. Adobe's IMS validator still verifies access. |
| Web App and SPA client IDs | Set required `OAUTH_WEB_CLIENT_ID` and `OAUTH_SPA_CLIENT_ID` in ignored `.env`, coordinated with each registration's secret, redirect, scopes and frontend. They are public by OAuth design, not passwords. Request JSON cannot override them. |
| Project/workspace/namespace identifiers | Keep real values in CLI-generated `.aio`/`.env` and private deployment records. Use deployment-reported URLs. Private implementation notes under `plans/` are excluded from Git. Private upload dispatch uses Runtime's supplied `__OW_NAMESPACE`, not an embedded namespace. |
| Workfront `customerID` and add-on origins | Set per environment in ignored `.env`; they are not authentication secrets. Keep webhook tokens secret and origin allowlists exact. `customerID` is not the IMS organization ID. |

**Existing-installation migration:** copy the previously used host, organization,
client IDs and ownership prefix into these new `.env` settings before rebuilding.
Keep existing client secrets, encryption keys and origins unchanged. With the
same values, ownership hashes and session bindings remain byte-for-byte compatible;
no stored records are rewritten. Do not replace the original ownership prefix
merely because you imported a different workspace.

Changing the ownership prefix changes which records belong to a user. Changing
host, organization or client can invalidate sessions and separate other storage
namespaces. Treat those changes as an explicit migration with fresh sign-in and
a stored-data plan, not a mass text replacement or an authorization bypass.
The separate Express frontend must use matching clients, organization, action
URLs and origins. Changing `.aio` alone does not update these application settings.

## Guarded submission versioning

The existing `workfront-proxy` also supports `getVersionContext`, `recallApproval`,
`attachVersion`, `getVersionOperation`, `getSubmissionGroup`, and `saveSubmissionGroup`.
These operations require Bearer authentication. Existing generic REST and SessionID
new-submission behavior remain available; direct non-GET DOCV aliases are reserved
for guarded version attachment.

Attachment consumes a completed owner-bound upload whose submission ID equals its
operation ID. Existing documents receive `POST DOCV` with `documentID`, `handle`, and
`fileName`; added pages receive `POST DOCU`. Confirmation retains the parent document
ID and records the exact new version ID before secondary read-back. The attachment
budget is 30 seconds; ordinary reads keep their configured budget.

Pending overall statuses or active/pending stages block versioning, including a
needs-work decision while another stage is still reviewing. Recall checks the exact
current version, approval GUID, editable capability and requester. The requester is
the approval `creatorId`, compared exactly to IMS userinfo `sub` fetched with the
actual Workfront Bearer token. `realCreatorId`, document ownership and caller-supplied
identity are not substitutes. DELETE must return 204 and read-back must show no workflow.
Recall-first is this add-on's policy, not a claim that Workfront universally prohibits
all version uploads during approval.

Private records use hashed tenant-scoped keys under `workfront-versioning/v1/`:
per-group revisions, per-operation results and per-document write guards. Conditional
storage writes reject concurrent progress changes. Only the operation's verified owner
can inspect its result. Group metadata is shared with callers who can read its Workfront
project; newly introduced document references must be accessible in that project.
Every actual document/version/approval operation remains separately permission-checked.
Historical excluded documents are not dereferenced on every group read/save, so their
later deletion does not prevent unrelated updates.

Unknown writes retain guards. A saved attachment ID can be reconciled by an exact
current-version read; a lost recall can be reconciled only when the expected current
version has no workflow. No filenames, version numbers or timeout guesses establish
success. There is no automatic replay of ambiguous attachment or approval writes.
These guards coordinate add-on calls, not external Workfront clients: the connector
does not document an atomic approval-GUID precondition on DELETE.

Deploy this backend before the corresponding frontend. Existing Files access is reused;
no new secrets/actions or runtime-version changes are needed. Versioning metadata is
durable and currently has no automatic retention/pruning job. Operators must retain
unresolved records and establish a targeted archival policy before broad rollout;
existing temporary-upload cleanup does not delete these records. New-version correlation
is in the journal/receipts, without overwriting human-edited document descriptions.

## Deletion-confirmed shared-link cleanup (optional)

This is the first, single-instance implementation, not automatic multi-organization
onboarding. Once per Workfront instance/environment, an administrator configures
two subscriptions to a deployed receiver. End users do not register subscriptions
at sign-in. Existing OAuth and ordinary submission work without enabling cleanup.

### Configure privately, then deploy

Add these values to this backend's existing ignored `.env`, preserving its other
settings. Do not put the token in the Express add-on, generated JSON, source
control, or chat; only the non-secret customer ID is included in generated backend config.

```dotenv
WORKFRONT_CUSTOMER_ID=<32-hex Workfront customerID>
WORKFRONT_DELETE_WEBHOOK_TOKEN=<private 64-hex-character random token>
```

`customerID` is the Workfront tenant identifier, **not** the IMS organization ID.
An authorized administrator can read it on the current Workfront user, for example
with `GET /attask/api/v21.0/USER/me?fields=customerID`. Generate the token privately,
for example with `openssl rand -hex 32`, then save it in `.env` and a trusted
password manager. Do not print or paste the value into commands stored in history.
Both values must be valid together; leave both empty to disable cleanup. Rebuild
and redeploy after configuration changes. The webhook token is a protected
(`final: true`) Runtime input; it is not exposed by the browser proxy.

Run the validation/build/deploy commands in this README. All eight actions use
Node 22. The receiver's public raw endpoint is:

```text
https://<RUNTIME_NAMESPACE>.adobeioruntime.net/api/v1/web/expressuraproxy/workfront-delete-events
```

### Register once in Workfront

1. As an administrator with organization-wide coverage, open **Setup > System >
   Event Subscriptions**. Inspect existing subscriptions first to avoid duplicates.
2. Create **Document (`DOCU`) / DELETE**, without limiting it to a particular
   document ID. Set its URL to the receiver above and its authentication token
   to the same private token. Leave optional payload base64 encoding **off**.
3. Create **Document Version (`DOCV`) / DELETE** with the same settings. Use the
   current v2 event/subscription format. Neither subscription should send CREATE,
   UPDATE, proof, or approval events to this deletion-only receiver.
4. Record the two subscription IDs privately and check that both are active.
   Configuration cannot be edited in place in the Workfront UI; recreate a
   subscription if its URL/token changes. Monitor disabled/frozen delivery states.

Use the [Workfront UI setup guide](https://experienceleague.adobe.com/en/docs/workfront/using/administration-and-setup/manage-wf/manage-event-subscriptions/configure-event-subscriptions-in-workfront).
The [Event Subscription API](https://experienceleague.adobe.com/en/docs/workfront/using/adobe-workfront-api/event-subscriptions/event-subs-api)
also supports registration/list/delete at `/attask/eventsubscription/api/v1/subscriptions`,
but documents `sessionID` authentication. This app deliberately does not assume
its existing IMS credential can register subscriptions. Non-admin subscriptions
can have limited visibility; do not claim tenant-wide cleanup without confirming
their actual coverage. Subscription setup is separate for each environment.

### Delivery and acceptance checks

The receiver accepts POST JSON (a v2 DELETE object or batch of up to 50 events,
at most 1 MiB) authenticated by the private token in `Authorization`, either
as the raw token or `Bearer <token>`. Runtime's raw body encoding is separate
from Workfront's optional payload encoding. It validates the whole batch and
its customer ID before persisting any proof. Unsupported/malformed messages
are rejected, never interpreted as deletion. The public delivery guide mentions
validation messages but does not publish their payload schema: if your tenant
sends a distinct validation challenge during setup, obtain its sanitized schema
before enabling the subscriptions; do not bypass authentication or acknowledge
unknown content as a deletion.

Workfront requires a 2xx response within five seconds. The receiver performs
only small conditional Files writes, with a 3.5-second fetch budget, and returns
200 **after** durable persistence, never fire-and-forget serverless work.
Storage failure returns non-2xx for Workfront retry; duplicates/out-of-order
events retain the latest proof. Files initialization/signing and Runtime cold
starts are outside that fetch budget, so verify real delivery latency in the
target namespace rather than treating local tests as a five-second guarantee.

Before relying on cleanup:

1. Submit a disposable Express file, then delete only that test attachment in
   Workfront. Verify successful delivery; reopen the add-on or select **Refresh
   status**. Only its corresponding saved relationships should disappear.
2. Separately test a DOCV deletion with a disposable multi-version document:
   sibling-version receipts must remain. Verify the actual delivered shape.
3. With a different user who cannot read the project, check an **existing**
   document: the link must remain, with an unavailable/access status, not deletion.
4. Test disabled delivery and read-only Express metadata: links must be kept and
   errors/notices visible. Restore working delivery and confirm idempotent retry.

No live subscription is created by configuration/build, and no deployment or
delivery validation has been performed for this feature.

### Storage, lookup and limitations

Files stores only a tenant-qualified hash of each DOCU/DOCV ID, its type, and
source event timestamp under `workfront-deletions/v1/`. It does not retain names,
reviewers, tokens, full payloads or document contents in those records.
There is no enrollment registry: other Workfront document deletions can create
minimal proofs, but only IDs in the current Express file's receipts are queried
and matched. Runtime activation inputs can still contain full Workfront event
payloads, subject to Adobe's platform retention/access policies; trust the
namespace administrators and account for that in organizational setup.

The existing IMS/org-protected `workfront-proxy` accepts
`{operation:"getDeletionStatus",receipts:[{documentId,documentVersionId}]}` (1-20
pairs), without a Workfront token. Its `{enabled,deleted:[{documentId,
documentVersionId,reason:"document"|"version"}]}` response proves only captured
deletions, not visibility or current approval status. A missing proof is **not**
evidence that a Workfront object exists or is deleted. Proofs are isolated by
IMS organization, configured host and Workfront customer ID. Storage failure is
an explicit error, never a successful empty deletion result.

The panel prunes matching shared metadata only while open/refreshing, using
document/root guards and exact receipt identities. It cannot edit a closed
Express file. Status 404/403 and original uploader identity never trigger
automatic pruning. Users can explicitly remove an unavailable link after a
shared-effect confirmation, without deleting Workfront content.

Proofs have no automatic expiry, so older Express files can still be cleaned.
This stores minimal proofs for all received document/version deletions, not
only add-on uploads. Establish an organization-approved storage/retention policy
before production. Restoring a deleted Workfront object does not invalidate
its proof or recreate an Express relationship; automatic restoration is out
of scope. Events missed before setup or after retry exhaustion cannot be
backfilled from permission-bound 404s; use explicit link removal instead.

## Deploy

Use the [current deployment walkthrough](../README.md#6-build-and-deploy) for
credential mapping and explicit deployment scopes. In particular:

```sh
aio login
aio where
aio_workspace app deploy --no-publish
```

`aio_workspace` is the local shell helper defined in that walkthrough, not an
installed CLI command. Confirm the selected project and intended workspace.
The current manifest includes both the backend application and the publisher
Experience Shell extension, with web assets and one- and fifteen-minute timers.
Use `--extension application --no-web-assets --no-publish` for a backend-only
deployment. The separate Express add-on is never built or deployed here.

Use the URL reported by `aio app deploy`. The expected Runtime URL is:

```text
https://<RUNTIME_NAMESPACE>.adobeioruntime.net/api/v1/web/expressuraproxy/approval-proxy
```

No deployment was performed as part of implementation.

## OAuth code exchange

The add-on cannot POST directly to Adobe IMS `/ims/token/v3` from its iframe:
the observed successful IMS response lacks the required browser CORS permission.
The separate `oauth-code-exchange` action performs that exchange server-side.
It is **not** a generic HTTP, token, refresh, or credential proxy.

Expected URL after deployment:

```text
https://<RUNTIME_NAMESPACE>.adobeioruntime.net/api/v1/web/expressuraproxy/oauth-code-exchange
```

Configure `OAUTH_ALLOWED_ORIGINS` with comma-separated **exact HTTPS iframe origins**.
The default is `https://localhost:5241`. Add the exact hosted add-on origin before
distribution; parent Express origins, null origins and wildcards are not allowed.
This setting is independent of both other proxies and is bundled at build time.

POST `application/json`, without an invocation/Workfront token or cookies:

```json
{
  "code": "<one-time authorization code returned by the Express SDK>",
  "codeVerifier": "<matching 43-128 character PKCE verifier>",
  "redirectUri": "https://express.adobe.com/static/oauth-redirect.html"
}
```

The legacy `new.express.adobe.com` SDK redirect page is also accepted, but no other
redirects, query strings, paths or origins. The action pins the IMS token endpoint
and `authorization_code` grant in source, and the registered client ID at build time. Callers cannot supply
an alternate client, destination, scopes, secret or grant. Only the code, verifier
and exact SDK redirect are forwarded as form parameters. No incoming auth headers
or cookies are forwarded. The request limit is 8 KiB and upstream response limit
32 KiB. Upstream redirects are not followed.

Success is `{requestId,data:{access_token,token_type,expires_in}}`. Refresh tokens,
ID tokens, identity metadata and raw provider errors are never returned. Errors use
the other actions' `{requestId,error:{code,message,retryable,reconciliationRequired}}`
envelope and retain exact-origin CORS. No code exchange is automatically retried:
a rejected, timed-out, lost or malformed exchange requires a fresh sign-in/code.

This action deliberately has **no IMS invocation-token requirement**: it bootstraps
that token. Authorization remains enforced by Adobe's one-time code, fixed client,
registered redirect and PKCE verifier. CORS is not authentication; non-browser
callers can forge Origin. Apply gateway rate limiting/abuse controls before public
distribution. Existing Workfront and approval actions retain their IMS/org checks
and are not relaxed.

**Credential retention:** the action retains up to 10 MB of credential-safe
application logs per activation; see Connection error diagnostics above.
Application logging never includes input bodies or tokens. The log allowance
does **not** prevent Runtime activation input/result retention.
The activation can contain the temporary code/verifier and returned access token.
Restrict namespace deployment and activation-reader access, and verify Adobe Runtime
retention controls before production use. The browser keeps the returned token only
in memory; no client secret or refresh-token storage is introduced.

To change the OAuth registration, update `OAUTH_SPA_CLIENT_ID` in the ignored
backend `.env` and the add-on deployment configuration together, then rebuild.
Build and deploy this action before testing the add-on's OAuth button.

## Persistent OAuth Web App sessions

The separate `expressuraproxy/oauth-session` raw web action uses the confidential
Web App client configured by `OAUTH_WEB_CLIENT_ID`, not the SPA client.
The existing `oauth-code-exchange` action and independent Workfront/approval
authentication remain unchanged. Runtime is **`nodejs:22`**.
The exchange/resume/disconnect contract below describes `singleTenant`.
The separate tenant operations are documented immediately below.

### Experimental tenant-bound remembered sessions

In `multiTenant`, the same action accepts only these distinct operations
(plus credential-free preflight):

```json
{"operation":"exchangeTenant","host":"company.my.workfront.adobe.com","code":"<one-time-code>","codeVerifier":"<PKCE-verifier>","redirectUri":"https://express.adobe.com/static/oauth-redirect.html"}
{"operation":"setupTenant","host":"company.my.workfront.adobe.com","code":"<fresh-one-time-code>","codeVerifier":"<PKCE-verifier>","redirectUri":"https://express.adobe.com/static/oauth-redirect.html"}
{"operation":"resumeTenant","host":"company.my.workfront.adobe.com","sessionId":"<opaque-capability>"}
{"operation":"disconnectTenant","host":"company.my.workfront.adobe.com","sessionId":"<opaque-capability>"}
```

Legacy operations are rejected in multiTenant; tenant operations are rejected
in singleTenant. The confidential Web App client, fixed scopes/IMS endpoints,
final secret defaults and exact origin restrictions are unchanged. No caller
can supply the organization, customer, subject, tenant/connection IDs or secrets.

Exchange validates the returned token against this deployment's Web App client
and authoritative UserInfo subject, then reuses the same fixed Workfront
currentCustomer/session reads as registered-user connection. The user's own
grant must match an active immutable registry binding; system-administrator
rights are not required and no administrator grant is used. Responses add
`connection` containing the existing sanitized registered-tenant descriptor;
`connection.submission.allowed` remains false.

`setupTenant` is the explicit administrator onboarding variant, not an automatic
fallback from exchange. It requires a freshly verified Workfront administrator,
completes registration/enrollment and managed subscription setup, then applies
normal tenant/owner/session checks before persisting the encrypted remembered
session. A setup failure never reports a connected session. Reconciliation uses
a new OAuth authorization; the original code is never replayed. Its publisher
setup configuration is generated alongside the Workfront proxy configuration,
and its public action receives Runtime-injected IMS Database credentials rather
than browser-supplied aliases.

Each encrypted v2 record authenticates its version, opaque-capability digest,
state, expiry, user ownership digest, immutable tenant/customer/organization/host
binding and key identifier. Its origin/client/environment binding is checked
before decryption. Files point records live under
`oauth-session/v2/<environment-hash>/`, separate from legacy `oauth-session/v1/`.
No global index or cross-record transaction is added. Existing conditional
single-writer refresh claims, terminal unknown grants, durable commit before
return, concurrent disconnect protection and absolute 30-day expiry are reused.

Even a cached-token resume revalidates the individual's current Workfront access
and active registry binding before returning access. Rotation checks registration
before spending the grant and revalidates the fresh identity afterward. Replaced
connections, wrong users/customers/hosts, suspension and unavailable verification
cannot yield a connected response. Disconnect can revoke a matching saved session
even after the registered organization is suspended; it does not disconnect the
organization, remove subscriptions, revoke Adobe consent or delete content.

The private existing cleanup action now processes only this environment's v2
records in multiTenant, retaining exhaustive hash-directory subdivision and
conditional expiry/abandoned-refresh removal. It never cleans legacy records or
another environment. This is provisional reuse of the bounded session store,
not production retention/capacity approval for all tenant data. The key identifier
versions the authenticated envelope, not a rotation keyring: changing the key
requires fresh sign-in. Managed key rotation remains a production gate.

The panel exposes opt-in remembered registered-user access and explicit
previous-account confirmation before resume. It never auto-activates that account
on reload. Only the opaque capability and connection metadata are saved in
workspace/client/host-qualified browser storage; access tokens remain in memory
and refresh tokens stay encrypted server-side. The existing short-lived token
exposure to panel proxy requests is retained, not replaced with server-only
credential resolution.
Deploy **oauth-session** and **oauth-session-cleanup**, rebuild/reload the frontend
and test ordinary-user exchange, close/reopen/explicit resume, project search and
disconnect. No new secrets or Runtime actions are needed. External-customer
OAuth certification and live refresh/retention validation remain outstanding.
The publisher has confirmed ordinary-user sign-in, project search, explicit
resume after reopening and disconnect for the current registered connection;
that confirmation is not evidence of long-lived refresh certification.

### Single-tenant configuration and contract

Configure these values manually in this backend's ignored `.env`:

```dotenv
OAUTH_WEB_CLIENT_SECRET=<confidential Web App secret>
OAUTH_TOKEN_ENCRYPTION_KEY=<independent 64-hex-character AES-256 key>
OAUTH_ALLOWED_ORIGINS=https://<exact-add-on-id>.wxp.adobe-addons.com
```

Generate a key yourself in a private terminal using
`node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`.
Do not paste the key or client secret into chat, frontend settings, source,
build configuration JSON or version control. The key must be independent of
the client secret. Missing/invalid secrets fail closed on POST; builds need
only public configuration. Changing the key invalidates existing sessions;
remove their old encrypted records through retention cleanup.

`app.config.yaml` references the two secret environment variables as **action
default inputs**, not build-time source constants. Adobe Runtime encrypts default
parameters and decrypts them only for execution. Its **`final: true`** annotation
prevents callers overriding these defaults, including web callers. Never remove
that annotation or move the defaults to caller JSON. Query/path parameters and
unknown JSON fields are rejected as defense in depth. See Adobe's
[current default-parameter and final-parameter documentation](https://developer.adobe.com/app-builder/docs/guides/runtime_guides/creating-actions).
The hook writes only public host, organization, ownership namespace, exact origins, timeout and client
ID into ignored `actions/oauth-session/config.json`. Rebuild after public
configuration changes. Namespace/deployment administrators remain trusted.

After deployment, the endpoint is:

```text
https://<RUNTIME_NAMESPACE>.adobeioruntime.net/api/v1/web/expressuraproxy/oauth-session
```

POST `Content-Type: application/json` from the exact allowed HTTPS iframe
origin, with **no cookies or existing invocation token required**:

```json
{"operation":"exchange","code":"<one-time-code>","codeVerifier":"<PKCE-verifier>","redirectUri":"https://express.adobe.com/static/oauth-redirect.html"}
```

The only other accepted redirect is exactly
`https://new.express.adobe.com/static/oauth-redirect.html`. The approved scopes
are fixed: `additional_info.roles offline_access additional_info.projectedProductContext profile openid`.
The backend sends both the Web App secret and PKCE verifier to the fixed Adobe
IMS token endpoint; callers cannot select endpoints, clients, scopes or secrets.
The authorization step must request these scopes with the Web App client.
Exchange and refresh require a usable refresh token. Adobe's
[official IMS API reference](https://developer.adobe.com/developer-console/docs/guides/authentication/UserAuthentication/ims)
omits `scope` from both successful token response examples. When absent, the
backend uses only its fixed server-known requested set (or the previously
approved set on refresh), as RFC 6749 §5.1 permits when scope is unchanged.
This is not a fallback to caller scope claims or unsigned token contents.
An explicitly returned scope list must still contain every required scope,
including `offline_access`; comma and whitespace delimiters are accepted.
The documented IMS identity scope `AdobeID` is allowed as a provider-added
scope only; it is never added to authorization/refresh requests. All other
unexpected scopes, malformed scope values, and explicitly reduced grants fail
closed. The existing verified user/org checks and frontend read-only permission
checks remain required.

Exchange and resume both return exactly:

```json
{"requestId":"<uuid>","data":{"sessionId":"<opaque-base64url-credential>","sessionExpiresAt":1802592000000,"access_token":"<short-lived-token>","token_type":"Bearer","expires_in":3600}}
```

`sessionExpiresAt` is an absolute **Unix timestamp in milliseconds**, no later
than 30 days after session creation. It and `sessionId` never change on resume.
`expires_in` is integer seconds, conservatively capped by absolute session expiry.
Resume with `{"operation":"resume","sessionId":"<saved-credential>"}`. Access
tokens with at most 60 seconds remaining are refreshed server-side. A cached,
still-valid token may be returned otherwise. Only the opaque session credential
may be saved in Express `clientStorage`; keep access tokens in memory, and never
save refresh tokens in the browser. The credential itself is sensitive bearer
authentication: possession permits acting as its bound user until expiry or
disconnect. It does not follow a subsequent Express account switch; the client
must disconnect/clear it on account changes.

Before creating or rotating a session, the server verifies the returned access
token and pinned organization with the existing Adobe shared IMS validator,
then verifies the individual subject using the fixed Adobe `/ims/userinfo/v2`
endpoint. It never trusts decoded unsigned JWTs. Refreshed identities must match
the original verified owner. Sessions are bound to that user, the pinned IMS
organization, original iframe origin, fixed client and configured Workfront host.
They do **not** bypass Workfront permissions: the frontend still performs its
existing read-only permission checks on a new connection, and both proxy actions
still perform their own independent invocation/token authorization.

Disconnect with `{"operation":"disconnect","sessionId":"<saved-credential>"}`.
Success is `{"requestId":"<uuid>","data":{"disconnected":true}}`, including an
already-disconnected, expired or missing session. Clear local storage only after
success, or explicitly warn that server disconnect could not be confirmed.
Wrong-origin/host binding still fails rather than invalidating another session.
Disconnect removes persisted tokens but does not revoke already-issued Adobe
access tokens or provider grants; any previously delivered access token can
remain valid until its provider expiry.

**Concurrency and uncertainty:** private App Builder Files records contain only
a hash of the random 256-bit session credential. Token payloads use AES-256-GCM,
unique random 96-bit IVs, authenticated metadata and a separate encryption key.
Direct internal Azure reads and ETag compare-and-swap writes avoid stale CDN
frontdoor reads. Before a refresh request, the winner durably replaces encrypted
tokens with a token-free `refreshing` marker. Other tabs receive `SESSION_BUSY`;
they must wait for the in-flight call and explicitly resume, never exchange the
same code again. A marker is never reclaimed for another rotating grant.
Ambiguous refresh failures invalidate the session, even after a process crash.
A returned rotated token must be committed before success; commit failures are
explicit errors. Disconnect writes a token-free tombstone; a late refresh cannot
overwrite it because the ETag changed. No provider token operation is retried
automatically, and no refresh token is returned to the browser.

**Errors:** all use `{requestId,error:{code,message,retryable:false,reconciliationRequired:false}}`.

| HTTP / code | Client handling |
| --- | --- |
| `400 INVALID_INPUT`, `413 REQUEST_TOO_LARGE`, `415 JSON_REQUIRED`, `405 METHOD_NOT_ALLOWED` | Fix caller; never retry the code automatically. |
| `403 ORIGIN_NOT_ALLOWED`, `SESSION_BINDING_MISMATCH` | Correct configuration/origin/account; do not reuse another origin's credential. |
| `409 SESSION_BUSY` | Wait for the other tab's request; explicitly resume later. No automatic provider retry occurs. |
| `401 SESSION_INVALID`, `OAUTH_TOKEN_REJECTED` | Clear the stale local credential; start fresh sign-in. |
| `403 SESSION_IDENTITY_MISMATCH` | Session invalidated; fresh sign-in is required. |
| `502 OAUTH_RESPONSE_INVALID`, `503 OAUTH_OUTCOME_UNKNOWN` | Fresh sign-in; never retry the authorization code or refresh token. |
| `502 OAUTH_REFRESH_TOKEN_MISSING` | Verify this is the Web App credential with `offline_access` requested and consented to; fresh sign-in. |
| `502 OAUTH_SCOPE_MISSING` | The explicit returned grant omitted required scopes listed in the sanitized message; correct credential/scopes/consent and sign in again. |
| `502 OAUTH_SCOPE_UNSUPPORTED` | Provider scope data was malformed or contained unsupported additional scopes; investigate credential configuration, then sign in again. Raw provider scope values are never echoed. |
| `503 SESSION_COMMIT_FAILED`, `SESSION_STORAGE_UNAVAILABLE`, `SESSION_UNAVAILABLE` | Storage outcome is not confirmed; fresh sign-in, never retry refresh. |
| `500 CONFIGURATION_ERROR` | Administrator must configure final secret defaults/key. |
| `INVOCATION_*`, `IMS_PRINCIPAL_UNAVAILABLE` | Provider token/org/individual verification failed; fresh sign-in or administrator investigation. |

**Retention:** active sessions expire absolutely at 30 days, regardless of access
token lifetime. This is a maximum, not a guarantee of provider-grant lifetime:
Adobe documents refresh tokens as expiring in 14 days by default. Early provider
expiry/revocation requires fresh sign-in; rotation does not extend the session's
absolute 30-day limit. Resume deletes expired records. Disconnect and failed refresh
immediately remove token payloads; token-free tombstones remain until absolute
expiry. The private `oauth-session-cleanup` action runs every 15 minutes to remove
expired records and abandoned refresh markers (30 seconds). Hash-directory
subdivision handles the Files SDK's 1000-object listing page limit. Scheduled
cleanup is best effort, not a hard physical deletion SLA: monitor cleanup
activations and storage usage, especially during outages or large backlogs.
Never use `public/` Files paths. Provider grants, storage backups/versioning and
Adobe activation retention have independent lifecycles.

**Activation retention warning:** the session action retains up to 10 MB of
credential-safe application logs; this does not restrict activation **inputs/results**.
Runtime activation records can include secret
defaults, code/verifier, the opaque session credential and returned access token.
Restrict namespace administrators and activation readers, verify Adobe retention
controls before production and never export unredacted activations. Application
logs contain only the allowlisted diagnostics described above. Local build/deployment metadata is
also sensitive: keep `.env`, `.aio`, generated manifests and `dist/` ignored,
restrict local permissions, and do not publish configuration snapshots.
No deployment or live authenticated/provider-write validation is part of the
offline tests.

## Public Workfront REST proxy

The new `expressuraproxy/workfront-proxy` action is separate from the approval
connector. Its host, API version, timeout and IMS organization are baked into
the bundle, not caller-overridable action inputs. Configure these explicitly in
your ignored `.env` (the hostname below is a placeholder, not the source default):

```dotenv
WORKFRONT_HOST=your-tenant.my.workfront.adobe.com
WORKFRONT_API_VERSION=21.0
UPSTREAM_TIMEOUT_MS=8000
WORKFRONT_PROXY_ALLOWED_ORIGINS=https://localhost:5241
```

`WORKFRONT_PROXY_ALLOWED_ORIGINS` deliberately has a separate name from
`ALLOWED_ORIGINS`: the approval action's existing temporary suffix policy is
preserved, but **this action accepts only exact HTTPS origins**. Append your
exact hosted add-on iframe origin once known, separated by a comma. No wildcard,
null, parent Express origin, paths, credentials or trailing slashes are allowed.
Changing configuration requires rebuilding and redeploying. API versions must
be explicit numeric versions such as `21.0`; none is selected automatically.
The add-on's dedicated `searchEsmProjects` operation and tenant attachment's
fixed project-access preflight use v22.0 to read ESM storage metadata.
Versioning document reads also use v22.0 for `esmVersionID`. Generic
`apiRequest`, uploads and versioning writes retain the configured API version.
Requests without `Origin` are supported for authenticated server/CLI callers.
Every response includes a server-generated UUID `requestId` and `Vary: Origin`.

Send POST JSON with:

| Header | Value |
| --- | --- |
| `Authorization` | `Bearer <ADOBE_IMS_INVOCATION_TOKEN>` |
| `x-gw-ims-org-id` | `<IMS_ORG_ID>` matching the configured organization |
| `X-Workfront-Access-Token` | Raw existing Workfront token, without a prefix |
| `Content-Type` | `application/json` |

OPTIONS preflight needs no credentials. Every actual POST invokes the existing
Adobe shared validator before contacting Workfront. The IMS token is never
forwarded to Workfront. `tokenType` must explicitly be `Bearer` (forwarded as
`Authorization: Bearer ...`) or `sessionID` (forwarded as `SessionID: ...`).
There is no token guessing, alternate transport retry, cookie forwarding,
technical-account fallback or token acquisition/refresh.

### Safe project search

The Express project picker uses this POST JSON body with the headers above:

```json
{
  "operation": "searchEsmProjects",
  "tokenType": "Bearer",
  "query": "express video"
}
```

Set `tokenType` to match the actual connection. The operation reads
`ID,name` from v22.0 `PROJ/search`, using case-insensitive partial-name
matching and ascending name order. It adds `esmID_Mod=notnull` to filter for
ESM projects directly in Workfront, with `$$LIMIT=20` and `$$FIRST=0`.
`storageMode` is not searchable and is not used as a filter. There is no local
filtering or extra pagination. Failed searches return explicit errors, never
an unrestricted fallback. Names must contain 2-256 trimmed characters.
Callers cannot override the version, route, fields, filters or pagination.

The field and enum values can be inspected in
[v22 project metadata](https://testdrive.testdrive.workfront.com/attask/api/v22.0/project/metadata).
Rebuild and redeploy `workfront-proxy` before using the updated picker. Keep
`WORKFRONT_API_VERSION=21.0` for other operations. Connection verification still
uses an unrestricted, configured-version project query and does not require an
ESM project to exist.

For general project searches at the configured API version, use `apiRequest`:

After deployment, use the action URL reported by the CLI (not static hosting):

```sh
curl --request POST "$WORKFRONT_PROXY_URL" \
  --header "Authorization: Bearer $ADOBE_IMS_INVOCATION_TOKEN" \
  --header "x-gw-ims-org-id: $IMS_ORG_ID" \
  --header "X-Workfront-Access-Token: $WORKFRONT_ACCESS_TOKEN" \
  --header "Content-Type: application/json" \
  --data '{
    "operation": "apiRequest",
    "tokenType": "sessionID",
    "method": "GET",
    "path": "PROJ/search",
    "query": {
      "name": "express video",
      "name_Mod": "cicontains",
      "fields": "ID,name,status",
      "ID_Sort": "asc",
      "$$FIRST": 0,
      "$$LIMIT": 100
    }
  }'
```

Set `tokenType` to match the actual acquisition flow; this example is not proof
that an OAuth bearer token is a Workfront session. Do not paste real tokens
into source files or command transcripts.

Successful `apiRequest` always returns HTTP 200:

```json
{
  "requestId": "<SERVER_UUID>",
  "upstreamStatus": 200,
  "delivery": "inline",
  "data": [{ "ID": "<PROJECT_ID>", "name": "Express video", "status": "CUR" }]
}
```

Workfront's `data` envelope is unwrapped once; objects, arrays, scalar values
and null are retained. A genuine successful empty response or 204 returns
`data: null` in this same JSON envelope. Documented bare count/report results
and ID-matching single-object GET results are also supported; other nonempty
unknown envelopes fail explicitly. Documented numeric count/pagination fields
outside `data` are preserved in optional `meta`; no pagination is invented.
Partial bulk results retain successful items and sanitized item errors with
`meta.partial: true`. Check those errors rather than treating every item as
successful.

### General resource requests and limits

- `method` selects the upstream `GET`, `POST`, `PUT` or `DELETE`.
- `path` is decoded and relative, for example `task/task-id/move`,
  `project/project-id/calculateTimeline`, `DOCU`, or `hour/report`. There is no
  feature-specific resource/field allowlist. The pinned HTTPS base is
  `/attask/api/v21.0/` by default.
- `query` and non-GET `body` are objects of decoded public API parameter names
  and values. Strings stay strings; objects/arrays are JSON-serialized once.
  Bodies use `application/x-www-form-urlencoded`, including JSON `updates`.
  A DOCU creation can pass an existing valid upload handle in `body.updates`;
  this action does not obtain a handle yet.
- Keys retain their case and Workfront modifier/custom-field syntax. Conflicts
  between query/body and case-insensitive duplicates are rejected.
- Credential fields and `method`/`Umethod` tunneling are forbidden at the
  transport parameter boundary. Legitimate credential-named search fields
  must be inside structured `filters`; nested business `updates` are not
  recursively prohibited.
- Traversal, pre-escaped paths, full URLs, host/header/configuration overrides,
  credential/internal/alternate API routes and nested batch transports are
  rejected. Binary upload/download routes require a separate verified adapter.
  Public Planning/Fusion gateways and the URA connector are not routed here.
- Request metadata is limited to **64 KiB** UTF-8, encoded URI to **8892 bytes**,
  and upstream JSON to **512 KiB**. Oversized responses return
  `RESPONSE_TOO_LARGE` with pagination guidance, never truncation or a guessed
  download URL. The final normalized/redacted result is additionally bounded
  at 768 KiB to remain below Runtime's 1 MiB result limit.
- One search call is one page: explicitly send `$$FIRST`, `$$LIMIT` (maximum
  2000) and stable sorting. Bulk `updates` arrays are limited to 100 objects.
- All requests disable redirects and automatic retries. The 100-8000 ms
  Workfront deadline covers response consumption, except `POST DOCU` (or
  `POST document`), which has a fixed 30-second budget because attachment
  creation can outlast eight seconds. IMS has its separate 5-second deadline.
  Unknown/named GET actions are conservatively mutation-capable.

Errors use `{requestId, error: {code, message, upstreamStatus?, retryable,
reconciliationRequired, retryAfterSeconds?}}`. Permission, authentication,
missing-resource and HTTP-200 business errors are never empty success.
Timeout/connection/malformed-response failures for mutations or unverified GET
actions return `WORKFRONT_OUTCOME_UNKNOWN` and require reconciliation using
resource identifiers. Known GET search/count/report/metadata failures use
`WORKFRONT_TIMEOUT`, `WORKFRONT_UNAVAILABLE`, `WORKFRONT_HOST_NOT_FOUND` (DNS
name not found) or `WORKFRONT_RESPONSE_INVALID`.
Rate limits preserve only a validated `Retry-After` delay (at most one day);
it is not permission to repeat an uncertain mutation.

Caller HTTP libraries **must not automatically retry this proxy's POST**.
There is no generic write idempotency, cross-user caching or exactly-once
guarantee. Do not repeat successful DOCU creation if later approval creation
fails; reconcile the existing document/version instead.

### File staging and streaming uploads

The five storage operations are implemented. See
[the exact upload caller contract](../WORKFRONT_UPLOADS.md) for every request,
response, browser PUT headers, polling, cleanup, configuration and deployment
requirements. A private worker seals the staged object with a source-ETag
conditional copy and streams it to Workfront. The caller still creates DOCU
through `apiRequest` and keeps URA calls on the approval proxy.

Authorized synthetic live probes verified browser PUT **201**, exact-origin
preflight **200**, matching read-back, expired-write rejection **403**, targeted
DELETE **202** followed by missing-object **404**, conditional metadata writes,
and immutable private copying with an internal source URL. Probe objects were
deleted. No live Workfront upload or new deployment was authorized/performed.

The initial **100 MiB deployment policy** is not an Adobe/Workfront size limit.
Files' 200 GB storage ceiling is not an end-to-end transfer guarantee. The
worker's real Workfront behavior, throughput, user token acquisition/scopes and
Runtime input-retention controls still require separately authorized validation.

### Express caller migration

This task does not modify the Express add-on:

- Replace direct resource fetches with POST `apiRequest` to this action.
- Keep upstream method/path/filter/field semantics; consume the proxy's `data`
  and optional `meta`, and branch on its structured errors.
- Add the correct explicit `tokenType` and separate invocation/Workfront tokens.
- Disable automatic POST retries and serialize dependent writes.
- Add the exact hosted iframe origin to `WORKFRONT_PROXY_ALLOWED_ORIGINS`.
- Keep URA requests on `approval-proxy`. Replace direct multipart uploads with
  the staged upload contract after deploying/validating the new worker. Direct
  multipart add-on calls are not automatically compatible with this proxy.

## Invocation authentication and CORS

Every POST requires:

| Header | Value |
| --- | --- |
| `Authorization` | `Bearer <ADOBE_IMS_TOKEN>` for invoking this action |
| `x-gw-ims-org-id` | `<IMS_ORG_ID>` for the App Builder organization |
| `X-Workfront-Access-Token` | `<WORKFRONT_TOKEN>` without a Bearer prefix |
| `Content-Type` | `application/json` |

Use your deployment's exact `IMS_ORG_ID` setting for `<IMS_ORG_ID>`.
The CLI deployment login must
also have access to that organization and the selected project/workspace.

The Workfront token is **not** proof of permission to invoke the action.
Before any Workfront request, the action invokes Adobe's existing
`/adobeio/shared-validators-v1/headless-v2` IMS/organization validator through
the Runtime API and requires a confirmed successful validation. Only the IMS
authorization and organization headers go to that validator. Only the
Workfront token goes to the tenant connector as `Authorization: Bearer ...`.
No browser cookies or arbitrary caller headers are forwarded.

This is an intentional difference from the scaffold's automatic
`require-adobe-auth` annotation: that CLI wrapper drops `web-custom-options`,
and a failing sequence validator can prevent consistent JSON/CORS errors.
The manifest instead enables custom OPTIONS and performs the **same Adobe
validation explicitly in code**, without an anonymous POST path or fallback.
Do not remove the code-level validation or add the automatic wrapper back
without revalidating browser preflight and error handling.

`provide-api-key: true` supplies `__OW_API_KEY` and `__OW_API_HOST` in Runtime's
execution environment for invoking the shared validator. These are never
caller parameters or bundled credentials. Missing Runtime credentials fail
closed with `CONFIGURATION_ERROR`; no new custom secret is required.

The Adobe validator requires organization access and `read_organizations`.
If a server-to-server caller lacks that scope, configure the I/O Management
API and an appropriate OAuth credential in the Console. A Runtime-only workspace
export does not supply an invocation token. This server-to-server invocation
setup is separate from the session action's fixed user OAuth scope set; do not
silently add scopes or change the Workfront authentication model.

Allowed-origin OPTIONS succeeds without bearer credentials, permits POST
and the four headers above, and returns JSON. Responses include `Vary: Origin`
and, for an allowed origin, the exact matched `Access-Control-Allow-Origin`.
Application errors, including IMS failures, receive the same CORS policy.
Platform errors before the action runs are outside this error contract.

Safe read example (placeholders only):

```sh
curl --request POST \
  'https://<RUNTIME_NAMESPACE>.adobeioruntime.net/api/v1/web/expressuraproxy/approval-proxy' \
  --header 'Origin: https://localhost:5241' \
  --header 'Authorization: Bearer <ADOBE_IMS_TOKEN>' \
  --header 'x-gw-ims-org-id: <IMS_ORG_ID>' \
  --header 'X-Workfront-Access-Token: <WORKFRONT_TOKEN>' \
  --header 'Content-Type: application/json' \
  --data '{"operation":"getApproval","documentVersionId":"<CURRENT_VERSION_ID>"}'
```

## Request and response contract

Only POST JSON objects are accepted. No query parameters, path suffixes,
upstream URLs/hosts or arbitrary request headers can be supplied in the body.
Responses use `{ statusCode, headers, body }`, with a JSON object body.
Every response contains a proxy-generated UUID `requestId`.

| Operation | Required JSON fields in addition to `operation` | Success |
| --- | --- | --- |
| `listTemplates` | None | 200, `data.templates`: IDs and names only |
| `getTemplate` | `templateId` | 200, `data.template`: workflow fields without identity/presentation enrichment |
| `getApproval` | `documentVersionId` | 200, version ID, `approvalExists`, available readiness/access context, and existing approval ID/template/status |
| `createApproval` | `documentVersionId`, `templateId`, `submissionId`, `paths` | 201 only after one successful write and a confirming approval-details read |

`getApproval` determines existence from `approvalGuid`, not `isApprovalActive`.
The latter describes whether the document version is current. Nullable
`frameSyncStatus` and nullable/absent access fields remain distinct; there are
no invented context defaults. Template stages, structure, participants, config,
triggers and deadlines are projected while preserving optional absence.

Example creation body:

```json
{
  "operation": "createApproval",
  "documentVersionId": "<CURRENT_VERSION_ID>",
  "templateId": "<TEMPLATE_ID>",
  "submissionId": "<CALLER_GENERATED_UUID>",
  "paths": [{
    "pathId": "submission-path-1",
    "name": "Review",
    "stages": [{
      "stageId": "submission-stage-1",
      "name": "Design",
      "parentIds": [],
      "participants": [{
        "participantId": "<WORKFRONT_USER_ID>",
        "participantType": "USER",
        "participantRole": "approver"
      }]
    }]
  }]
}
```

Angle-bracket values above must be replaced; they are not valid identifiers.
The caller supplies creation-ready paths and stable path/stage IDs.
Only `{ templateId, paths }` is forwarded upstream, never `operation` or
`submissionId`. The action does not invent reviewers or calculate deadlines.

Supported stage fields: `stageId`, `name`, `pathId`, `parentIds`, `participants`,
`config`, `triggers`, `deadlineDate`, `deadlineBusinessDays`,
`deadlineTimeOfDay`, `customMessage`. Config supports boolean `autoLockEnabled`,
`isPrivate` and `readOnlyOnApply`, nonnegative safe-integer `deadlineCalculateOn`,
and nullable `decisionRules: "onlyOneDecisionRequired"`. The three additional
tenant fields were verified in captured Workfront template and approval-creation
requests; their values are preserved without interpreting or recalculating the
deadline policy. Template reads and approval writes use the same validation.
Unknown config fields and invalid types remain rejected. Triggers support
`activation` with `onCreate` or `onStagesComplete`, and documented stage IDs
and allowed decisions. Each path must be a connected sequential chain;
dependencies/triggers cannot refer to other paths, self, or future stages.
`onCreate` applies only to a first stage.

Participants accept only IDs, `USER`/`TEAMOB` types and
`approver`/`reviewer` roles. Teams are rejected for this ESM-only workflow;
the caller must expand them into users. Response-only status, decisions,
audit fields, identity metadata and Frame-generated `stageMetadata` are not
accepted as creation inputs.

### Bounds and completeness

- JSON request body: **64 KiB** of UTF-8 bytes, inclusive.
- Upstream Workfront response: **512 KiB**; oversized responses are explicit errors.
- IDs: 1-128 ASCII letters, digits, underscores or hyphens.
- Proxy limits: 50 paths, 100 stages total, 100 participants per stage,
  1000 participant entries total; path/stage names at most 256 characters.
- Custom messages: at most 500 characters (upstream limit).
- Deadlines: valid UTC ISO timestamps; nullable business days 0-3650;
  nullable time-of-day with integer hours 0-23 and minutes 0-59.

These proxy bounds are deliberately stricter where the public schema provides
no numeric cap. No deadline values or optional arrays are synthesized.

The observed list query uses `cursor=0&limit=1000`, but the current public
specification defines neither cursor continuation nor a stable no-templates
404 business code. Lists at 1000 entries, or indicating more results, return
`TEMPLATE_LIST_INCOMPLETE`. All 404s remain errors until a tenant-specific
no-templates condition is verified. A real `200 {"templates":[]}` is empty.
This avoids silently truncating results or treating a missing route as success.

### Safe creation and reconciliation

Creation reads current context first and rejects superseded versions,
existing approvals, insufficient edit/license access and non-ESM assets.
It attempts creation even when `frameSyncStatus` is `false` or `null`; that flag
is not a local creation prerequisite. It never waits or retries writes.
Only an explicit upstream `FRAME_ASSET_NOT_READY` rejection with HTTP 400/409
allows the caller to poll for synchronization and retry. Ambiguous writes still
require reconciliation before another attempt.
After writing, a single approval-details read confirms the ID and actual status.
No claim is made about email delivery.

There are **no automatic retries**. A timeout, connection loss, ambiguous write
failure, or failed/mismatched verification returns `APPROVAL_OUTCOME_UNKNOWN`
with `reconciliationRequired: true` and the caller's `submissionId`.
Call `getApproval` before considering another submission. Do not re-upload the
document because approval creation failed.

`submissionId` provides correlation, not durable idempotency. Stable IDs and
read-before-write reduce duplication but are not an atomic concurrency guarantee:
another creator can race between the read and write, and the upstream POST can
modify an existing approval. The caller must serialize submissions for a version.

## Errors

All application errors have:

```json
{
  "requestId": "<PROXY_UUID>",
  "error": {
    "code": "FRAME_ASSET_NOT_READY",
    "message": "The document is still synchronizing with Frame.io.",
    "retryable": true,
    "reconciliationRequired": false
  }
}
```

`upstreamStatus` is included only for an upstream response; sanitized business
codes appear as `upstreamCode`. No complete upstream response, HTML login page,
token, cookie or stack trace is returned. Existing-approval errors include
only a minimal `error.approval` summary. Numeric Retry-After seconds are retained.

| Code | HTTP | Safe to repeat? |
| --- | --- | --- |
| `INVALID_INPUT`, `UNSUPPORTED_OPERATION`, `INVALID_PREFLIGHT` | 400 | No; fix request |
| `JSON_REQUIRED`, `REQUEST_TOO_LARGE`, `METHOD_NOT_ALLOWED` | 415 / 413 / 405 | No |
| `ORIGIN_NOT_ALLOWED` | 403 | No |
| `CONFIGURATION_ERROR`, `INTERNAL_ERROR` | 500 | No |
| `INVOCATION_AUTH_REQUIRED`, `INVOCATION_AUTH_FAILED` | 401 | No; fix IMS auth |
| `INVOCATION_PERMISSION_DENIED` | 403 | No |
| `INVOCATION_AUTH_UNAVAILABLE` | 503 | Yes; no Workfront write attempted |
| `WORKFRONT_TOKEN_REQUIRED`, `WORKFRONT_TOKEN_INVALID` | 401 | No; fix Workfront auth |
| `UPSTREAM_PERMISSION_DENIED`, `APPROVAL_EDIT_NOT_ALLOWED` | 403 | No |
| `TEMPLATE_NOT_FOUND`, `DOCUMENT_VERSION_NOT_FOUND` | 404 | No |
| `DOCUMENT_VERSION_SUPERSEDED`, `WRONG_ASSET_CONTEXT`, `APPROVAL_ALREADY_EXISTS` | 409 | No |
| `TEAM_NOT_ALLOWED_ON_ESM` | 400 | No |
| `FRAME_ASSET_NOT_READY` | 409 | Yes, after synchronization |
| `UPSTREAM_RATE_LIMITED` | 429 | Yes, after backoff |
| `UPSTREAM_TIMEOUT`, `UPSTREAM_UNAVAILABLE`, `UPSTREAM_RESPONSE_INVALID` | 504 / 503 / 502 | Reads/pre-write checks only |
| `TEMPLATE_LIST_INCOMPLETE` | 502 | No; resolve completeness |
| `UPSTREAM_REJECTED` | Upstream 4xx or 502 | No |
| `APPROVAL_OUTCOME_UNKNOWN` | 502 | No; reconcile first |

`retryable` means repeating the operation is safe, not merely that a network
problem is temporary. Once a write might have applied, reconciliation wins over
all ordinary retry hints.

## Verification status

Automated tests use mocked Workfront, Files metadata, streams and Adobe
validator responses. Deletion tests also cover tenant/auth checks, version-specific
matching, durable acknowledgement, replay, conditional conflicts and malformed storage.
No real project, document, approval or storage allocation is created by tests.
Syntax checks and `aio app build` cover all Runtime actions.
A separate safe live check confirmed that the Adobe
shared validator rejects an invalid IMS token with `401`; it did not contact
Workfront. These checks do not establish live tenant integration success.

Still requiring deployment/live validation: successful IMS/organization
validation using this Runtime environment, credential-free browser OPTIONS,
the tenant connector's actual template/detail/write shapes, no-template 404
semantics and pagination. No Workfront token was supplied for live testing.
The tenant-hosted endpoint's supportability remains distinct from the public API.
The REST action's successful IMS invocation and real tenant wire responses are
not live-verified. Files browser writes/CORS and sealed copying are live-verified;
successful IMS UserInfo ownership and the streaming worker remain mock-verified.
No new action code was deployed by this task.

## Project structure

- `app.config.yaml`: backend and publisher extension manifests, Node 22 actions,
  Database region, and private scheduled-job alarms/rules.
- `actions/approval-proxy/index.js`: CommonJS Runtime entry point, operations,
  CORS, sanitized responses and SDK logging.
- `actions/approval-proxy/validation.js`: strict input and configuration checks.
- `actions/approval-proxy/authentication.js`: explicit Adobe IMS validation.
- `actions/approval-proxy/transport.js`: bounded response consumption.
- `actions/workfront-proxy/index.js`: generic authenticated REST and staging
  operations, reusing approval authentication/transport.
- `actions/workfront-proxy/validation.js`: exact CORS configuration, pinned
  resource-path validation and public parameter encoding.
- `actions/workfront-proxy/identity.js`: remote IMS UserInfo ownership hashing.
- `actions/workfront-proxy/storage.js`: object capabilities, atomic metadata
  commits, conditional copying and targeted deletion.
- `actions/workfront-proxy/uploads.js`: allocation/job lifecycle and streaming.
- `actions/workfront-proxy/worker.js` / `cleanup.js`: private Runtime entries.
- `actions/workfront-deletions/index.js` / `validation.js` / `storage.js`:
  private-token-authenticated receiver, strict deletion parsing and hashed
  conditional deletion proofs; no Workfront mutation or Express editing.
- `scripts/configure-action.js`: builds immutable, non-secret configuration.
- `test/approval-proxy.test.js`: Node's built-in test runner and mocked services.
- `test/workfront-proxy.test.js`: generic routing, auth/CORS, wire encoding,
  boundaries, sanitized errors and reconciliation.
- `test/workfront-uploads.test.js`: ownership, staging, streaming, atomic
  transitions, uncertainty, deadlines and cleanup.
- `test/workfront-deletions.test.js`: deletion authenticity, durability,
  permissions-independent lookup, tenant isolation and exact version matching.
- `package.json` / `package-lock.json`: minimal dependency and reproducible install.
- `.aio` / `.env`: local workspace configuration generated by the CLI.
- `.env.example` / `.gitignore`: configuration guidance and secret exclusions.

No separate `manifest.yaml`, `.aioroot`, webpack configuration, React app,
Workfront UI extension, or full `@adobe/aio-sdk` dependency is needed here.

## Official references

- [Developer Console user OAuth credential types, redirects and scopes](https://developer.adobe.com/developer-console/docs/guides/authentication/UserAuthentication/implementation)
- [App Builder workspace import and private CI/CD configuration](https://developer.adobe.com/app-builder/docs/guides/app_builder_guides/deployment/cicd-custom)
- [App Builder configuration](https://developer.adobe.com/app-builder/docs/guides/app_builder_guides/configuration/configuration)
- [App Builder deployment](https://developer.adobe.com/app-builder/docs/guides/app_builder_guides/deployment/deployment)
- [App Builder authentication and security](https://developer.adobe.com/app-builder/docs/guides/app_builder_guides/security/)
