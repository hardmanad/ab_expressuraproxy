# Express URA Proxy

## What this is for

This is the headless Adobe App Builder backend for an Adobe Express add-on
that connects signed-in users to Adobe Workfront. It bridges browser CORS
restrictions, supports user authentication and persistent sessions, stages
exported files privately, and lets the separate frontend coordinate Workfront
documents, versions and approval workflows.

There is no frontend in this repository. An Express add-on must call these
actions and implement its own UI, sign-in and submission flow. Workfront access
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
organization and Workfront tenant; this is not automatic multi-tenant onboarding.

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
`.env.example` and [WORKFRONT_UPLOADS.md](WORKFRONT_UPLOADS.md). Extra local
variables such as `SERVICE_API_KEY` or `EXPRESS_REVIEW_*` are not consumed by the
current action code/build hook and are not required setup for this backend.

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

```sh
aio login
aio where
npm run deploy
```

Confirm the selected project and intended workspace before deploying.
`aio app deploy` builds and deploys the Runtime package, all five web actions,
private upload/session cleanup actions and their 15-minute cleanup alarms.
No UI, frontend dependencies, extension registration,
event registration, or CDN asset deployment is necessary for this headless app.
The static hosting root is not a web page for this app.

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

**Credential retention:** the action sets `logs: 0` and application logging contains
only request ID, response status and duration, never input bodies or tokens.
However, `logs: 0` does **not** prevent Runtime activation input/result retention.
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

**Activation retention warning:** `logs: 0` prevents action stdout retention,
not activation **inputs/results**. Runtime activation records can include secret
defaults, code/verifier, the opaque session credential and returned access token.
Restrict namespace administrators and activation readers, verify Adobe retention
controls before production and never export unredacted activations. Application
logs contain request ID/status/duration only. Local build/deployment metadata is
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
The add-on's dedicated `searchEsmProjects` operation is the sole exception: it
uses the fixed v22.0 project endpoint to read ESM storage metadata. Generic
`apiRequest`, uploads and versioning retain the configured API version.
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
`WORKFRONT_TIMEOUT`, `WORKFRONT_UNAVAILABLE` or `WORKFRONT_RESPONSE_INVALID`.
Rate limits preserve only a validated `Retry-After` delay (at most one day);
it is not permission to repeat an uncertain mutation.

Caller HTTP libraries **must not automatically retry this proxy's POST**.
There is no generic write idempotency, cross-user caching or exactly-once
guarantee. Do not repeat successful DOCU creation if later approval creation
fails; reconcile the existing document/version instead.

### File staging and streaming uploads

The five storage operations are implemented. See
[the exact upload caller contract](./WORKFRONT_UPLOADS.md) for every request,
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

- `app.config.yaml`: standalone `application.runtimeManifest`, eight Node 22
  actions and the private cleanup alarms/rules.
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
