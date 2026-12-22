# Workfront staged upload caller contract

Implemented in `expressuraproxy/workfront-proxy`, with private
`expressuraproxy/workfront-upload-worker` and `workfront-upload-cleanup`.
New code must be deployed before calling these operations. Use the web-action
URL reported by your deployment; there is no public worker URL.

## Supported deployment profiles

Fresh self-hosted (`singleTenant`) and publisher-hosted (`multiTenant`) use the
same connection-scoped Database upload/version/approval engine. Fixed setup must
be fully ready first. Both profiles require verified Database workflow authority;
legacy Files-backed tenant tracking and its migration commands are not supported.

Both individual OAuth options receive a real verified connection binding. Use
the common `getTenantSubmissionContext` capability response: worker attachment,
concurrency, content types and inline ceiling are negotiated, not assumed.
Individual Workfront grants equal the invocation bearer; manual/sessionID
connections below are legacy low-level contracts, not supported product sign-in.
Default caps remain three executing uploads per individual and six per connection
(validated 1 <= perUser <= perTenant <= 50). Database removes legacy lifetime
256-intent/50-group limits, not live byte/reservation quotas, request/metadata
limits or ordinary per-document Express metadata limits.

The complete UTF-8 inline JSON, including base64/target fields, must fit 64 KiB.
Larger requests stage binaries and use worker attachment with document-confirmed
completion. Unknown inline/provider outcomes never cause staged fallback/replay.
Uninstall preparation fences new work but retains durable outcome/event recovery
and all local tracking. See [fixed setup/cleanup contracts](docs/REFERENCE.md#fixed-installation-contracts).

## Authentication and identity

Every control-plane operation is POST JSON with:

```http
Authorization: Bearer <ADOBE_IMS_INVOCATION_TOKEN>
x-gw-ims-org-id: <configured-IMS_ORG_ID>
Content-Type: application/json
```

Only `finishUpload` additionally requires:

```http
X-Workfront-Access-Token: <RAW_WORKFRONT_TOKEN>
```

Its JSON `tokenType` is explicitly `Bearer` or `sessionID`; the worker forwards
exactly that transport. There is no fallback, renewal or service-account
elevation. Workfront never receives the IMS token. Staging never stores either
token in Files metadata.

After the existing organization/invocation validator succeeds, staging calls
the fixed Adobe IMS `https://ims-na1.adobelogin.com/ims/userinfo/v2` endpoint.
The token must include **openid** scope and yield an individual `sub`.
Only a SHA-256 owner hash bound to the organization and configured stable
`WORKFRONT_OWNER_NAMESPACE` prefix is stored. Preserve that prefix when upgrading
an existing installation; changing it changes ownership identities. Private
worker dispatch uses Runtime's actual `__OW_NAMESPACE` independently of that prefix.
An unverified JWT, client user ID or organization membership is never ownership.
An unavailable/invalid UserInfo response returns `IMS_PRINCIPAL_UNAVAILABLE`;
the proxy does not silently choose a different identity.

OPTIONS preflight is credential-free. Control-plane CORS allows only exact
configured origins, initially `https://localhost:5241`. Add the actual hosted
iframe origin to `WORKFRONT_PROXY_ALLOWED_ORIGINS` before production use.
Authenticated callers without Origin are supported. Action CORS and Files
storage CORS are separate.

Every response contains a server-generated `requestId`. Application errors use
the existing `{requestId, error: {code, message, retryable,
reconciliationRequired, jobId?, retryAfterSeconds?}}` envelope.

Server-side storage reads, conditional metadata writes, property checks, sealing
and deletion use Files `urlType: internal`, which resolves to the direct Azure
blob endpoint rather than the external Files front door. Fresh metadata and ETags
are required for compare-and-swap updates; a stale front-door response can otherwise
produce repeated conditional-write conflicts. Metadata writes still use `If-Match`
or `If-None-Match` and retain three bounded attempts. No unconditional writes or
client-side transfer retries are introduced. Browser upload capabilities continue
to use the external, object-scoped URL with the existing CORS contract.

`STORAGE_BUSY` means those metadata commit attempts were exhausted. Inspect the
failed operation before choosing recovery: failure of `prepareUpload` occurs
before the client sends file bytes or calls `finishUpload`, although an earlier
allocation step may already have reserved staging space. Do not clear the shared
metadata index or assume that a failed finish/status call permits reuploading.

## 1. Prepare

```json
{
  "operation": "prepareUpload",
  "fileName": "Express export.mp4",
  "contentType": "video/mp4",
  "sizeBytes": 25000000,
  "submissionId": "550e8400-e29b-41d4-a716-446655440000"
}
```

`submissionId` is a UUID v4 generated once per allocation. Filename must be
1-255 UTF-8 bytes without quotes, slash, backslash or controls. Files must be
nonempty. The configured content type and maximum size are enforced.

HTTP **201**:

```json
{
  "requestId": "<SERVER_UUID>",
  "data": {
    "uploadId": "<SERVER_UUID>",
    "fileName": "Express export.mp4",
    "sizeBytes": 25000000,
    "upload": {
      "url": "<OBJECT_SCOPED_WRITE_CAPABILITY>",
      "protocol": "azure-block-blob-put",
      "method": "PUT",
      "headers": {
        "Content-Type": "video/mp4",
        "x-ms-blob-type": "BlockBlob"
      },
      "successStatuses": [201],
      "expiresAt": "<UTC_TIMESTAMP>"
    }
  }
}
```

A repeated matching owner/submission/metadata returns HTTP **200** and the same
allocation, never discarding staged bytes. Different metadata with the same
submission UUID returns `UPLOAD_SUBMISSION_CONFLICT`. Closed or expired
allocations cannot be reopened.

### Opt-in tenant transfer and attachment

Updated tenant callers request `getTenantSubmissionContext` with
`includeWorkerAttachment: true` (alongside `includeUploadConcurrency: true`).
Only that opt-in adds `upload.workerAttachment: true`; older response shapes
remain unchanged. Deploy both backend actions before reloading the add-on.

When advertised, include `attachment` in `prepareUpload`:

```json
{
  "projectId": "<32_HEX_PROJECT_ID>",
  "documentId": "<OPTIONAL_32_HEX_EXISTING_DOCUMENT_ID>",
  "expectedVersionId": "<OPTIONAL_32_HEX_EXISTING_VERSION_ID>"
}
```

Omit both target fields for a new document; supply both for a new version.
The exact target is durably bound into the allocation metadata digest.
Reusing a submission UUID with another target returns
`UPLOAD_SUBMISSION_CONFLICT`. The operation ID is the submission UUID.
Do not call `attachVersion` or `attachTenantDocument` for these jobs.

### Opt-in tiny-file inline transfer and attachment

Request `getTenantSubmissionContext` with `includeInlineUpload: true` to receive
`upload.inlineMaxRequestBytes: 65536`. Older callers receive no additional field.
Eligible tenant callers send one request with the individual Workfront token in
the existing header:

```json
{
  "operation": "uploadInline",
  "tokenType": "Bearer",
  "submissionId": "<UUID>",
  "fileName": "export.jpg",
  "contentType": "image/jpeg",
  "sizeBytes": 3,
  "attachment": { "projectId": "<32_HEX_PROJECT_ID>" },
  "contentBase64": "YWJj"
}
```

`attachment` uses the same optional paired DOCU/DOCV target fields above.
`contentBase64` must be canonical, nonempty and decode to exactly `sizeBytes`.
The **entire serialized UTF-8 JSON request** must be at most 65,536 bytes,
including base64 expansion and metadata. A raw 64 KiB file does not fit; the raw
budget is approximately 48 KiB minus metadata. Do not raise the request ceiling.
Files exceeding this budget, or callers without the capability, use staging.

HTTP **200** returns `{ submissionId, uploadId, jobId, document: { ID, name,
currentVersionID } }` only after the existing guarded operation and tracking
complete. No prepare, storage PUT, finish, worker dispatch or browser polling is
needed on success. Admission caps and reserved-byte quotas still apply.
Submission identity binds the file's SHA-256 digest, metadata and attachment
target; different bytes or targets cannot reuse it. A repeated completed
submission returns its confirmed result without another provider POST.

Inline and staged worker attachments share the same completion coordinator.
Database retains
ordered operation/tracking/target writes, using the original claim revisions
without redundant completion rereads. Ownership and target-lock checks remain
mandatory; completion is never reported from a partial or rejected checkpoint.

Keep the submission UUID and any returned job reference. Concurrent duplicates,
timeouts and unknown outcomes require reconciliation, never a new inline
request, staged fallback or separate attachment. Existing submission/operation
status routes remain the recovery authority; `getUploadStatus` can inspect a
known job but must not trigger another transfer. File bytes remain in invocation
memory and are not saved to application metadata or logs; Adobe Runtime's
activation-input retention policies still apply. Inline transfer is bounded to
30 seconds and the public action allows 120 seconds for the full operation.

Capabilities permit writes to one unpredictable private staging object only.
They contain no namespace key, listing, read or delete grant. Treat the returned
URL as a secret: do not log or persist its query/signature.

## 2. Upload the Blob directly from the browser

Use exactly the supplied URL and headers, not the proxy endpoint:

```js
const prepared = prepareResult.data
const response = await fetch(prepared.upload.url, {
  method: prepared.upload.method,
  headers: prepared.upload.headers,
  body: exportedBlob,
  credentials: 'omit',
  redirect: 'error'
})
if (!prepared.upload.successStatuses.includes(response.status)) {
  throw new Error(`Storage upload failed (${response.status})`)
}
```

Do not send IMS/Workfront tokens, cookies, JSON, base64, `FormData`, a caller-set
Content-Length, block requests or multipart requests to this storage URL.
The browser sets Content-Length for the Blob. This initial adapter uses one
Azure **Put Blob** request, not a large-file block-upload protocol.

Confirmed from a real browser at `https://localhost:5241`: preflight **200**
permits PUT and `content-type,x-ms-blob-type`; PUT **201**; scoped read-back
matches the synthetic file. A storage failure is not successful staging.

An expired write URL returns **403**. Before transfer starts, refresh the
capability below. Rewriting staging before finish is permitted; partial PUTs
must not be treated as complete files. No automatic retry of the control-plane
POST or Workfront transfer is permitted.

## 3. Refresh while staging is open

```json
{"operation":"refreshUpload","uploadId":"<UPLOAD_UUID>"}
```

HTTP **200**, same `data` shape as prepare, with a new short-lived capability
for the same object. Ownership, allocation expiry and open state are checked.
The existing staged object is not deleted. Refresh after finish/delete begins
returns `UPLOAD_CLOSED`; expired allocation returns `UPLOAD_EXPIRED` (410).

## 4. Finish and dispatch

```json
{
  "operation": "finishUpload",
  "tokenType": "Bearer",
  "uploadId": "<UPLOAD_UUID>",
  "transferId": "<CALLER_UUID_V4_GENERATED_ONCE>"
}
```

Requires the raw Workfront token header. Actual stored size must match the
declared size. The stored ETag is bound to this job. Missing file returns
`UPLOAD_INCOMPLETE`; mismatched size returns `UPLOAD_SIZE_MISMATCH`.

HTTP **202** only after private Runtime dispatch is confirmed:

```json
{
  "requestId": "<SERVER_UUID>",
  "data": {
    "uploadId": "<UPLOAD_UUID>",
    "jobId": "<SERVER_UUID>",
    "state": "queued",
    "statusOperation": "getUploadStatus"
  }
}
```

Retain `transferId`, `uploadId` and `jobId`. Duplicate finish with the same
transfer returns HTTP **200** and the existing job when dispatch is confirmed,
not a new transfer. A different transfer UUID returns `UPLOAD_TRANSFER_CONFLICT`.
Concurrent/in-progress dispatch returns `UPLOAD_DISPATCH_UNCONFIRMED` with
`error.jobId`. Ambiguous dispatch returns `UPLOAD_DISPATCH_UNKNOWN` with
`error.jobId` and `reconciliationRequired: true`. Poll that job; **never
automatically redispatch**.

Metadata uses conditional, ETag-protected Files writes, not State get-then-put.
A worker atomically changes queued -> uploading before doing any work. Duplicate
worker activations cannot claim the same job. Metadata contention can return
`STORAGE_BUSY`; that is not permission to restart an uncertain transfer.
This is single-claim protection, not an exactly-once Workfront guarantee.

The worker creates a private sealed copy using an internal object-scoped source
URL and `x-ms-source-if-match`, waits for `x-ms-copy-status: success`, and checks
size. A later client overwrite cannot change the sealed bytes. An overwrite
before/during the copy returns `UPLOAD_CHANGED` or a failed seal, before any
Workfront upload. Never return a copy URL to the browser.

It then uses `Files.createReadStream` and a backpressured multipart stream:
`POST /attask/api/v21.0/upload`, field **uploadedFile**, explicit filename and
content type, exact Content-Length and the selected Workfront token transport.
The field is verified against Workfront's public `workfront-api` 8.1.1 SDK
(`uploadFileContent` / `NodeApi.uploadFromStream`). No internal UI endpoint,
URL-import API or approval creation call is made by the worker.
Legacy jobs only return the upload handle. For opted-in tenant jobs, the same
worker subsequently runs the existing guarded DOCU/DOCV attachment coordinator,
including approval-state reads for existing versions, durable operation/target
claims, currentness/permission checks and tracked confirmation. Startup identity
is reused only within the invocation; fresh pre-write checks remain for both
provider writes.
Validated successful DOCU/DOCV responses supply the attachment identities. The
coordinator writes one completed operation result, then tracks the intent,
without a redundant post-write document GET or intermediate confirmed write.
Older confirmed records remain reconcilable without another provider POST.

## 5. Poll the job

For opted-in jobs, transfer completion alone is reported as `uploading`, without
a handle. `completed` additionally includes `document: { ID, name,
currentVersionID }` only after the exact durable attachment operation completes
and its intent confirms the same document/version.
Known rejection is `failed`; uncertain attachment is `outcomeUnknown`, with the
existing error envelope. A lost final-write acknowledgment is reconciled from
durable completion without another provider POST. A worker interrupted before
confirmation remains pending until polling times out; retain its references and
use the existing version-operation reconciliation flow, never start another
upload or fall back to browser attachment.

```json
{"operation":"getUploadStatus","jobId":"<JOB_UUID>"}
```

HTTP **200**:

```json
{
  "requestId": "<SERVER_UUID>",
  "data": {
    "uploadId": "<UPLOAD_UUID>",
    "jobId": "<JOB_UUID>",
    "state": "completed",
    "handle": "<CONFIRMED_WORKFRONT_UPLOAD_HANDLE>",
    "fileName": "Express export.mp4",
    "sizeBytes": 25000000
  }
}
```

Poll every **2 seconds**, allowing up to **12 minutes** including queueing.
Polling is safe; if it times out, retain identifiers and reconcile, do not
automatically call finish with a new transfer.
Ordinary polls use owner-scoped metadata reads, not ledger-write permits.
Actual stale transitions are conditionally persisted against fresh state;
Database reservation recovery, erasure fences and verified authority guards remain.

States: `queued`, `uploading` (including sealing), `completed`, `failed`,
`outcomeUnknown`. Only completed includes a confirmed handle. Failed/unknown
jobs contain `data.error` with sanitized code/message, `retryable: false` and
the appropriate reconciliation flag. Connection loss, deadline or malformed
response after a possible Workfront write is `outcomeUnknown`, never a fake
handle. A stale queued/worker job is explicitly marked uncertain.

The caller next creates DOCU through `apiRequest` using that handle, then passes
the returned `currentVersionID` to the existing approval proxy. If approval
fails after DOCU succeeds, reconcile the existing document, not another upload.

## 6. Cleanup

```json
{"operation":"deleteUpload","uploadId":"<UPLOAD_UUID>"}
```

HTTP **200** only after staging and sealed objects are confirmed absent:

```json
{"requestId":"<SERVER_UUID>","data":{"uploadId":"<UPLOAD_UUID>","deleted":true}}
```

This never deletes a Workfront document. Active workers return `UPLOAD_ACTIVE`.
While an issued write capability can still create/overwrite staging, delete
closes staging and returns **409** `UPLOAD_CAPABILITY_ACTIVE` with a delay.
Wait until expiry plus the server's clock margin, then retry cleanup, not the
transfer. Refresh is disallowed once deletion begins.

Files has no TTL. Durable metadata retains cleanup ownership until confirmed
deletion; failed deletion is explicit and keeps the record. A private
15-minute alarm processes at most 10 expired/retained allocations per call,
using only their exact staging/sealed keys. No namespace/root deletion occurs.
Stale workers are reconciled only after their hard execution window plus margin.

## Configuration and deployment

Append these non-secret deployment policies to the existing ignored `.env`;
do not replace workspace credentials:

```dotenv
WORKFRONT_UPLOAD_MAX_BYTES=104857600
WORKFRONT_UPLOAD_CAPABILITY_SECONDS=120
WORKFRONT_UPLOAD_ALLOCATION_SECONDS=3600
WORKFRONT_UPLOAD_RETENTION_SECONDS=86400
WORKFRONT_UPLOAD_WORKER_MS=480000
WORKFRONT_UPLOAD_USER_QUOTA_BYTES=209715200
WORKFRONT_UPLOAD_ORG_QUOTA_BYTES=5368709120
WORKFRONT_UPLOAD_CONCURRENCY_PER_USER=3
WORKFRONT_UPLOAD_CONCURRENCY_PER_TENANT=6
WORKFRONT_UPLOAD_CONTENT_TYPES=image/png,image/jpeg,image/webp,video/mp4,application/pdf
```

Initial maximum is **100 MiB**, allocation expiry 1 hour, capability 2 minutes,
retention 1 day, worker deadline 8 minutes with a 10-minute Runtime hard limit.
At most 50 durable allocations fit the shared staging index. Quotas reserve
declared bytes; scoped SAS cannot enforce a hard byte ceiling on a malicious
direct PUT. Actual size is verified before transfer, and unsubmitted staging
is removed after allocation/capability expiry. This is not a physical storage
quota enforcement claim.

For connection-scoped submissions, Database atomically enforces the
configured execution caps (`1 <= per-user <= per-tenant <= 50`); all byte and
allocation quotas remain independent. Existing action configurations without
these fields retain the old 1/user and 2/connection caps until rebuilt.
`getTenantSubmissionContext` accepts optional `includeUploadConcurrency: true`
to add `upload.concurrency: { perUser, perTenant }`. Omit the flag for the
original response shape. Deploy the backend before the updated add-on; future
cap tuning requires only backend configuration/deployment. Tune while idle
because upload-policy changes invalidate existing readiness revisions.
Database conditional updates retain their bounded retries; Workfront writes and
uncertain outcomes are never automatically replayed. Live byte, allocation and
execution quotas remain independent of retained history size.

The 100 MiB limit is a conservative deployment policy, **not a verified
Workfront maximum**. Files documents 200 GB objects; Runtime has 1 MiB
invocation/result limits. Neither implies that Workfront accepts 200 GB or that
one worker can transfer it. Larger/block uploads require a separately verified
adapter and changed deployment policy, not base64 Runtime payloads.

Runtime provides `__OW_API_KEY`, `__OW_API_HOST`, `__OW_NAMESPACE` to the actions.
There are no separate Azure/S3 secrets, service-account Workfront credentials,
token storage or refresh secrets. The SDK exchanges Runtime credentials with
Adobe TVM; temporary credential disk caching is disabled.

**Retention warning:** the private Runtime dispatch contains a Workfront token.
It is absent from Files metadata and worker results, but platform activation
and input diagnostics may retain it. Adobe documents a **7-day activation TTL**.
Exact credential-bearing input retention has not been live-tested. Treat
namespace administrators/activation readers as able to access these inputs;
do not describe them as unrecorded. Worker/cleanup logs are set to 0 MB, no
extra-logging headers are sent, and DEBUG must remain disabled. Confirm platform
retention/access controls before deploying real user tokens.

After authorization and workspace/access confirmation:

```sh
npm ci
npm run check
npm test
aio app build
aio login
aio app deploy
```

This implementation does **not** deploy automatically. Verify the cleanup
alarm/rule is installed/enabled, worker remains non-web, and successful IMS
UserInfo/Workfront transfer with a separately authorized small file before
enabling add-on submission.

## Verification and remaining gaps

Authorized live storage-only probes verified:

- Browser origin `https://localhost:5241`, OPTIONS 200, PUT 201.
- Exact required headers, scoped read-back integrity and expired PUT 403.
- Exact DELETE 202 and missing-object 404.
- Conditional create (duplicate rejected with 409), ETag update 201 and stale
  update 412.
- Stale source-copy rejection 412, internal-source copy 202 -> success, and
  unchanged sealed bytes after staging overwrite.
- Every probe object was deleted; no Workfront request was made.

An external-CDN source copy was accepted but later reported failed/zero bytes.
The supported internal-source copy was verified instead. SDK direct read/delete
from this non-Runtime environment returned `ERROR_BAD_CREDENTIALS`; external
object-scoped read/delete verified integrity/cleanup. Production streaming uses
the SDK inside Runtime, as documented, and still requires live validation.

Mock tests cover ownership, scoped allocation, quotas, expiry, refresh, size,
atomic concurrent finish/worker claims, multipart streams, uncertain outcomes,
deadline cancellation and cleanup. All **52 tests**, syntax checks and the
**four-action App Builder build** pass. Remaining separately authorized checks:
successful real IMS UserInfo, tenant upload permissions/limits/handle response,
actual throughput, Runtime input retention, and deployment/scheduled cleanup.
No document or approval was created and no new action code was deployed.

Sources: [Files SDK](https://github.com/adobe/aio-lib-files),
[IMS UserInfo](https://developer.adobe.com/developer-console/docs/guides/authentication/UserAuthentication/ims),
[Workfront SDK](https://github.com/Workfront/workfront-api),
[Workfront uploads](https://experienceleague.adobe.com/en/docs/workfront/using/adobe-workfront-api/api-notes/uploading-files-api),
[Runtime limits/activation TTL](https://developer.adobe.com/app-builder/docs/guides/runtime_guides/system-settings).
