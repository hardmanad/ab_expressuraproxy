# Express URA Proxy

Adobe App Builder backend for an Adobe Express add-on that connects users to
Adobe Workfront, plus a publisher-only Experience Cloud administration UI.

**Start here for a brand-new project and workspace.** Follow the numbered steps
in order in a nonproduction workspace. This guide covers local setup, credentials,
Database provisioning, compilation, deployment and first-use verification.

## Contents

1. [Choose the installation mode](#1-choose-the-installation-mode)
2. [Create the Adobe project and credentials](#2-create-the-adobe-project-and-credentials)
3. [Install locally and import the workspace](#3-install-locally-and-import-the-workspace)
4. [Configure the application](#4-configure-the-application)
5. [Provision the workspace database](#5-provision-the-workspace-database)
6. [Build and deploy](#6-build-and-deploy)
7. [Initialize and verify the database schema](#7-initialize-and-verify-the-database-schema)
8. [Enable publisher administration](#8-enable-publisher-administration)
9. [Connect the Express add-on and first customer](#9-connect-the-express-add-on-and-first-customer)
10. [Verify before release](#10-verify-before-release)

Also: [Updating and switching workspaces](#updating-and-switching-workspaces),
[troubleshooting](#troubleshooting), [technical reference](docs/REFERENCE.md).

## What gets deployed

| Component | Purpose | Deployed from here? |
| --- | --- | --- |
| `expressuraproxy` Runtime package | OAuth, Workfront REST/approvals, private upload workers, deletion processing and Database maintenance | Yes: `application` |
| `publisher-admin/api` and Experience Shell UI | Publisher-controlled customer listing and access/offboarding controls | Yes: `dx/excshell/1` |
| Adobe Express add-on | User-facing sign-in, export and submission flow | **No: separate frontend repository** |
| Workspace Database | Connection-scoped workflow metadata and durable events/evidence in both profiles | Explicit provisioning and schema setup below |
| App Builder Files | Encrypted sessions, registry, subscription configuration, routing markers and staged binaries | Accessed by Runtime through Adobe's Files SDK |

You do not need to deploy MongoDB, create an Azure/S3 storage account, configure
a database connection string, or install a separate web server.

Workfront operations use the signed-in user's permissions, not the publisher's
Server-to-Server account. The approval proxy uses the tenant-hosted
`/unified-approvals-connector/api/v1` endpoint observed in Workfront's UI; its
supportability is not the same as Adobe's public Unified Approvals gateway.

## 1. Choose the installation mode

| Mode | Use it for | Database requirement |
| --- | --- | --- |
| `singleTenant` (self-hosted, fresh only) | One immutable configured Adobe organization and Workfront host; administrator initialization | Required; complete steps 5 and 7 before administrator setup |
| `multiTenant` (experimental) | Publisher-hosted, individually verified customer connections | Required for **new** customer registration; complete steps 5 and 7 before onboarding |

Set `SERVICE_MODE` explicitly in step 4. A workspace named `MultitenantStage`
does not enable multi-tenant mode. Multi-tenant registration, subscriptions,
submissions and offboarding have implementation and live-release gates:
read the [multi-tenant status](docs/REFERENCE.md#multi-tenant-implementation-status)
before a pilot. Do not interpret a successful deployment as production approval.

Both profiles use the same optimized individual-OAuth upload/version/approval,
Database tracking and managed deletion engine. Internal `tenant*` names mean an
immutable storage binding, not that self-hosted deployments accept other organizations.
Both modes require verified Database workflow authority. Legacy Files-backed
tenant tracking and its migration commands have been removed; all existing
tenants must already be migrated before upgrading. Existing completed authority
markers and Database identities are retained unchanged.

Profiles belong in **separate workspaces**. Changing an initialized mode, fixed
host/organization, Runtime namespace or ownership namespace is rejected. Legacy
single-tenant installations are not upgraded by changing a flag: create a fresh
workspace; no legacy records are imported or discarded.

The S2S credential below is needed for deployment credential injection in the
current manifest even when you are not using Database-backed workflows.

## 2. Create the Adobe project and credentials

### Access and tools you need

- App Builder entitlement in your Adobe organization.
- Developer/System Administrator access appropriate to creating the Console
  project, adding services and deploying to its workspace.
- A Workfront account in the intended tenant; customer setup and subscription
  provisioning in multi-tenant mode require a Workfront system administrator.
- Git, **Node.js 22** and npm. The supported Node range is `>=22 <23`.
- Adobe I/O CLI **v11 or newer**, with `aio app db` commands available.

### Create the project and workspace

1. Open [Adobe Developer Console](https://developer.adobe.com/console/) and select
   the **publisher's organization**.
2. Choose **Create project from template**, then **App Builder**. Set a project
   title and app name, keeping **Include Runtime with each workspace** enabled.
3. Select **Stage**, or create a dedicated development/pilot workspace. Reserve
   **Production** for your release. Each workspace needs its own credentials,
   Runtime namespace, Database and application configuration.
4. Record the organization ID (`24 hex characters@AdobeOrg`), project/workspace
   names, and Runtime namespace. Do not copy IDs from this repository's example
   workspace filenames.

This checkout already contains the application. **Do not run `aio app init` in
it** or regenerate its manifest.

### Add services and three distinct credentials

Configure these in the selected workspace. Credential/API availability depends
on your organization's entitlements; confirm the actual Scopes tab.

| Credential/service | Setup | Used for |
| --- | --- | --- |
| OAuth **Web App** user credential | Register the Express callback below; enable the fixed session scopes below | Persistent user sign-in; supplies `OAUTH_WEB_CLIENT_ID` and backend-only `OAUTH_WEB_CLIENT_SECRET` |
| OAuth **Single Page App** user credential | Register the frontend's redirect and authorization-code + PKCE flow | Access-token-only exchange; supplies `OAUTH_SPA_CLIENT_ID` |
| OAuth **Server-to-Server** credential | Add **App Builder Data Services** for Database access; add **I/O Management API** for provisioning activity logs and authorized deployment/management use | Publisher backend/CLI; supplies the `ADOBE_S2S_*` settings |
| Adobe I/O Runtime and Files access | Verify Runtime is enabled and Files is available to this workspace | Action execution and private storage |

Both user client IDs are required by the build, even if your frontend uses only
one sign-in flow. The Web App and SPA registrations are not interchangeable.
The S2S credential is **not** a Workfront technical-account fallback.

For persistent Web App sessions, enable this exact user scope set:

```text
additional_info.roles offline_access additional_info.projectedProductContext profile openid
```

Register this redirect URI for the Express SDK:

```text
https://express.adobe.com/static/oauth-redirect.html
```

The backend also accepts the exact legacy callback
`https://new.express.adobe.com/static/oauth-redirect.html`; register it only if
your frontend uses it. The redirect URI is **not** the Runtime URL or the add-on
iframe origin. CORS origins are configured separately in step 4.

After adding APIs, use the S2S credential's **complete updated scope list**, not
the user OAuth scopes above. Generate fresh tokens after scope changes.
The I/O Management API provides `adobeio_api` for provisioning activity logs;
without it a Database operation can succeed while logging that activity fails.

Finally, download **all workspace details** from the workspace overview. Store
the JSON export **outside this checkout** in a protected directory: it contains
credentials. Do not use the example exports belonging to another installation.

## 3. Install locally and import the workspace

Run these in a private local terminal. Keep CLI login output and credentials out
of shared transcripts, recordings and CI logs.

```sh
git clone https://github.com/hardmanad/ab_expressuraproxy.git
cd ab_expressuraproxy
npm ci
npm install -g @adobe/aio-cli
aio --version
aio app db --help
aio login
aio app use /secure/local/path/to/your-workspace.json --no-service-sync
aio where
```

Install the CLI only if it is missing or outdated. `aio login` must use an Adobe
account authorized for the chosen project; Runtime credentials alone are not
enough for CLI v11+ deployment. A workspace called Stage still uses Adobe's
normal production services: **do not set `AIO_CLI_ENV=stage`**.

**Checkpoint:** `aio where` must identify your intended organization, project
and workspace before proceeding. If this checkout already has local config,
preserve it and use the [workspace-switching procedure](#updating-and-switching-workspaces)
instead of overwriting it.

The import creates local, ignored `.aio` and `.env` files.
Keep the CLI-generated `AIO_runtime_namespace`, `AIO_runtime_apihost` and
`AIO_runtime_auth`; append application settings to the generated environment
file. **Do not replace it with [`.env.example`](.env.example).**

Restrict access and confirm Git ignores the files without displaying contents:

```sh
chmod 600 .aio .env
git check-ignore -v -- .aio .env
git status --short --untracked-files=all
```

Keep the downloaded export private too. Arbitrary JSON filenames are not
automatically ignored. Never force-add configuration or paste full activation
records; ignore rules do not protect secrets already tracked by Git.

## 4. Configure the application

Use a private editor to append the following to the imported `.env`.
Replace all placeholders; never put real secrets in tracked files.

```dotenv
SERVICE_MODE=multiTenant
WORKFRONT_HOST=your-tenant.my.workfront.adobe.com
IMS_ORG_ID=<publisher-24-hex-org-id>@AdobeOrg
OAUTH_WEB_CLIENT_ID=<web-app-client-id>
OAUTH_SPA_CLIENT_ID=<spa-client-id>
WORKFRONT_OWNER_NAMESPACE=<this-workspaces-runtime-namespace>

ALLOWED_ORIGINS=https://localhost:5241,https://your-add-on-id.wxp.adobe-addons.com
WORKFRONT_PROXY_ALLOWED_ORIGINS=https://localhost:5241,https://your-add-on-id.wxp.adobe-addons.com
OAUTH_ALLOWED_ORIGINS=https://localhost:5241,https://your-add-on-id.wxp.adobe-addons.com
WORKFRONT_API_VERSION=21.0
UPSTREAM_TIMEOUT_MS=8000

OAUTH_WEB_CLIENT_SECRET=<matching-web-app-client-secret>
OAUTH_TOKEN_ENCRYPTION_KEY=<independent-random-64-hex-character-key>

ADOBE_S2S_CLIENT_ID=<this-workspaces-s2s-client-id>
ADOBE_S2S_CLIENT_SECRET=<this-workspaces-s2s-client-secret>
ADOBE_S2S_SCOPES=<complete-comma-separated-s2s-scope-list>
AIO_DB_REGION=amer

WORKFRONT_CUSTOMER_ID=
WORKFRONT_DELETE_WEBHOOK_TOKEN=
```

For the single-tenant installation, change `SERVICE_MODE` to `singleTenant`.
The fixed host and organization settings are still required by the build in
both modes; multi-tenant customer destinations come from verified registrations.

| Setting | Important rule |
| --- | --- |
| `WORKFRONT_HOST` | Hostname only: no `https://`, port, path or trailing slash |
| `IMS_ORG_ID` | Publisher Adobe org ID, not a Workfront customer ID or numeric Console org ID |
| `WORKFRONT_OWNER_NAMESPACE` | For a new installation, use its Runtime namespace. Once data exists, **keep this exact value stable** |
| The three origin lists | Exact HTTPS add-on **iframe** origins, comma-separated. No paths or trailing slash; use neither the Express parent origin nor a wildcard |
| `OAUTH_WEB_CLIENT_SECRET` | From the same Web App registration as `OAUTH_WEB_CLIENT_ID`; import does not necessarily populate this app-specific alias |
| `OAUTH_TOKEN_ENCRYPTION_KEY` | Independently generate 32 random bytes, hex-encoded. Keep stable: it encrypts sessions and multi-tenant subscription secrets |
| `ADOBE_S2S_*` | From this workspace's S2S credential, never Web App/SPA values. Backend-only, including in CI |
| `AIO_DB_REGION` | Must be `amer`; other regions supported by Adobe are **not supported by this application** |
| Legacy deletion settings | Leave **both** empty initially. Multi-tenant subscriptions generate their own per-subscription secrets |

Generate and store the encryption key through a private cryptographic generator
or password-manager workflow (for example, `openssl rand -hex 32` in a private
terminal). Do not expose its output in logs or reuse any client secret as the
key. Back it up securely with the workspace configuration.

Leave all `PUBLISHER_ADMIN_*` settings unset/empty until step 8; administration
then defaults to disabled. Optional upload policies and limits are in
[`.env.example`](.env.example) and [the upload guide](WORKFRONT_UPLOADS.md).

### Make the app's credentials available to the CLI

The app uses `ADOBE_S2S_*`, but the Database CLI and Runtime credential injection
expect `IMS_OAUTH_S2S_*`. Define this **Bash function in your current terminal**,
from the repository root, and use it for the commands below. It reads dotenv
syntax safely, maps credentials only into the child process, and does not print
them or require duplicate secret entries in the environment file.

```bash
aio_workspace() {
  node -e '
const fs = require("node:fs")
const { parseEnv } = require("node:util")
const { spawnSync } = require("node:child_process")
const values = parseEnv(fs.readFileSync(".env", "utf8"))
const required = ["AIO_runtime_namespace", "IMS_ORG_ID",
  "ADOBE_S2S_CLIENT_ID", "ADOBE_S2S_CLIENT_SECRET", "ADOBE_S2S_SCOPES"]
if (required.some(key => !values[key]?.trim())) {
  throw new Error("Complete the workspace and S2S settings in .env first.")
}
const args = process.argv.slice(1)
const databaseCommand = args[0] === "app" && args[1] === "db"
const env = {
  ...process.env,
  ...values,
  AIO_RUNTIME_NAMESPACE: values.AIO_runtime_namespace,
  IMS_OAUTH_S2S_CLIENT_ID: values.ADOBE_S2S_CLIENT_ID,
  IMS_OAUTH_S2S_CLIENT_SECRET: databaseCommand
    ? JSON.stringify([values.ADOBE_S2S_CLIENT_SECRET])
    : values.ADOBE_S2S_CLIENT_SECRET,
  IMS_OAUTH_S2S_ORG_ID: values.IMS_ORG_ID,
  IMS_OAUTH_S2S_SCOPES: JSON.stringify(
    values.ADOBE_S2S_SCOPES.split(/[,\s]+/).filter(Boolean))
}
const result = spawnSync("aio", args, { env, stdio: "inherit" })
if (result.error) throw new Error("Could not start aio; check the CLI installation.")
process.exitCode = result.status ?? 1
' "$@"
}
```

Redefine it after opening a new terminal. It is not a new installed command and
creates no files. Do **not** use `source .env`, shell tracing (`set -x`), or
verbose/debug CLI output with credentials loaded. The Database CLI accepts a
JSON array of secrets; deployment requires the **literal secret string**, which
is why the function treats these commands differently.

## 5. Provision the workspace database

**Both profiles.** Self-hosted setup fails closed without verified Database
indexes and per-connection authority.

App Builder Database is managed by Adobe: there is **one Database per
workspace**, not one per customer. This application uses `amer` (US storage).
The existing [manifest](app.config.yaml) deliberately specifies:

```yaml
application:
  runtimeManifest:
    database:
      auto-provision: false
      region: amer
```

Do not replace the rest of the manifest with this excerpt. Deployment does not
auto-provision a Database or create its indexes with these settings.

After confirming the target workspace, run:

```sh
aio where
aio_workspace app db provision --region amer
aio_workspace app db status --region amer
aio_workspace app db ping --region amer
```

Confirm the namespace and region before accepting the provisioning prompt.
Provisioning can be asynchronous: repeat `status` until **PROVISIONED**, then
require a successful `ping`. Do not continue while provisioning is pending or
failed. The CLI may update the manifest's Database entry; keep its intended
`auto-provision: false` / `amer` configuration.

No separate username, password, database URL or browser Database access is
configured. S2S authentication and the Runtime namespace select the Database.
Files is still required; Database does not replace binary staging or all
application storage.

**Checkpoint:** provisioned Database in the exact workspace and `amer`, with a
successful CLI ping. Runtime credential injection and schema readiness are
separate checks after deployment.

## 6. Build and deploy

### Validate and compile

```sh
npm run check
npm test
aio where
aio_workspace app build
```

This is JavaScript: compilation/bundling is `aio app build`, not `tsc`.
The last command wraps the same build used by `npm run build`, with the S2S
environment mapping required by the current manifest.

The pre-build hook validates settings and generates ignored, non-secret
action configuration. The publisher UI is bundled with the project-local Vite
hook. Do not hand-edit generated action configuration or CLI dependencies.
Build output is under the ignored `dist/` directory.

Syntax checks and tests are offline/mocked. The build reads private workspace
configuration but does not deploy or establish live integration readiness.

### Deploy the complete application without publishing

```sh
aio login
aio where
aio_workspace app deploy --no-publish
```

Deployment rebuilds by default. This deploys backend actions, timers/rules, the
publisher API and its static UI. **`--no-publish` is intentional**: deploying
assets for testing is not authorization to publish or submit to Exchange.
Plain `npm run deploy` runs `aio app deploy` with its normal defaults; use the
explicit command above for first-time setup.

For later targeted deployments:

```sh
# Backend actions and scheduled jobs only
aio_workspace app deploy --extension application --no-web-assets --no-publish

# Publisher API and Experience Shell UI only
aio_workspace app deploy --extension dx/excshell/1 --no-publish
```

Save the action URLs, static-site URL and any developer launch information
reported by the CLI. The expected backend base URL is:

```text
https://<runtime-namespace>.adobeioruntime.net/api/v1/web/expressuraproxy
```

The publisher API is separate:

```text
https://<runtime-namespace>.adobeioruntime.net/api/v1/web/publisher-admin/api
```

The static-site URL hosts publisher administration, **not** the Express add-on
or the backend API. Open publisher administration inside Experience Cloud,
not as a standalone sign-in page.

## 7. Initialize and verify the database schema

**Multi-tenant installations only; run after backend deployment and before
customer registration.** These are private Runtime actions, invoked by an
authorized operator using namespace credentials, not browser/web endpoints.

```sh
aio_workspace runtime action invoke expressuraproxy/database-maintenance \
  --param operation probe --result

aio_workspace runtime action invoke expressuraproxy/database-maintenance \
  --param operation schema --result

aio_workspace runtime action invoke expressuraproxy/database-status --result
```

Run and inspect each result before the next command:

1. **`probe`** must return `verified: true`. It creates temporary probe records
   and a probe index, checks actual SDK/index/conditional-write contracts, and
   removes its records. It does not modify customer records.
2. **`schema`** explicitly creates/verifies the required collections/indexes.
   Expect `indexesReady: true` and an empty `missing` array.
3. **`database-status`** is read-only. Expect `indexesReady: true`, `region:
   "amer"` and no error. It reports `authority: "database"` and
   `cutoverReady: false`; it is **not** a per-connection verification report.

An action can return an `error` object even if the CLI invocation itself exits
successfully. Treat that as failure. Never continue on unverified probe cleanup,
missing indexes, credential binding errors or unknown results.

Indexes are maintained by [the schema helper](actions/database/schema.js),
not by deployment hooks. Do not manually add TTL indexes to durable records.
Re-run schema verification when deploying changes to index requirements.

For **new** multi-tenant customers, administrator registration in step 9
initializes Database authority and Files routing markers before activating the
reserved connection. Migration `begin`/`step`/`status` commands are no longer
supported. Existing migrated connections keep their verified Database authority;
deployment does not rewrite tracking, recreate bindings or delete archived Files
records. A missing or mismatched authority marker fails explicitly, never selects
Files, and must not be bypassed by fabricating a marker.

## 8. Enable publisher administration

Skip this step if you only need the backend. Leaving administration disabled
does not bypass customer authentication or prevent backend setup.

1. Deploy once with administration disabled, as above, to obtain the hosted
   static-site URL. Use its **exact HTTPS origin**, without a path.
2. Add the following in private `.env`:

   ```dotenv
   PUBLISHER_ADMIN_IMS_ORG_ID=<publisher-org-id>@AdobeOrg
   PUBLISHER_ADMIN_ENVIRONMENT=Stage
   PUBLISHER_ADMIN_ALLOWED_ORIGINS=https://<exact-publisher-ui-host>
   PUBLISHER_ADMIN_USERS='[]'
   ```

3. Redeploy the publisher extension with the targeted command in step 6.
4. Launch it through Experience Cloud using the developer launch flow. For local
   development, `aio_workspace app run --extension dx/excshell/1` provides the
   shell developer URL; if using a local iframe origin, add that exact HTTPS
   origin to the publisher allowlist and redeploy its API. Stop the local runner
   with Ctrl+C when finished.
5. On the access-denied screen, select **Show my verified Adobe user ID**.
   The identity helper validates your Adobe login and publisher organization;
   an empty policy grants **no** administration permissions.
6. Copy that verified subject into the private policy, then redeploy:

   ```dotenv
   PUBLISHER_ADMIN_USERS='[{"subject":"<verified-UserInfo-sub>","permissions":["customers:read"]}]'
   ```

Use `customers:read` for read-only access. Grant `customers:offboard` **in
addition to** read only to operators who need the supported organization
disable/enable and experimental offboarding controls. Do not use an email,
decoded JWT, or shell profile guess as the subject. Normal Adobe login and
catalog visibility do not themselves grant publisher API access.

This origin policy is independent of the three Express add-on origin lists.
If a catalog launch stays on the Experience Cloud spinner, verify the deployed
UI completes its shell bootstrap with `runtime.done()`; changing backend origin
allowlists will not dismiss that spinner. Redeploy the publisher extension after
UI changes, then close and relaunch the catalog app to load the new assets.
The customer list does not refresh automatically. Use its Refresh button for
current registrations, session counts and cleanup progress; server-side cleanup
continues even when the displayed list is unchanged.
Read [publisher access and remaining gates](docs/REFERENCE.md#strict-publisher-access)
before enabling customer mutations. Offboarding/deletion implementation notes
are not proof that all remote cleanup, retention and production gates are met.

## 9. Connect the Express add-on and first customer

### Configure the separate frontend

In the Express add-on checkout, configure its **public** deployment values:

```dotenv
EXPRESS_ADDON_PROXY_BASE_URL=https://<runtime-namespace>.adobeioruntime.net/api/v1/web/expressuraproxy
EXPRESS_ADDON_OAUTH_SPA_CLIENT_ID=<spa-client-id>
EXPRESS_ADDON_OAUTH_WEB_CLIENT_ID=<web-app-client-id>
EXPRESS_ADDON_IMS_ORG_ID=<publisher-org-id>@AdobeOrg
EXPRESS_ADDON_WORKFRONT_HOST=your-tenant.my.workfront.adobe.com
```

Follow that repository's setup/build instructions and configuration precedence;
it is not included here. Never copy Runtime authentication, S2S secrets, Web App
secrets or encryption keys to the frontend. Rebuild/reload it after changes.
Once its actual hosted iframe origin is known, add it to **all three** backend
origin lists and rebuild/redeploy the backend before sign-in testing.

### Multi-tenant: onboard the first customer

After Database/schema verification, use a test customer's Workfront administrator:

1. Enter the Workfront customer subdomain and choose **Sign in to registered
   instance**. Already-registered customers sign in normally. An unregistered
   ordinary user is told to contact a Workfront system administrator; an
   unregistered administrator sees **Connect your organization**.
2. Select the single **Connect organization** action and complete fresh
   administrator OAuth. The backend reserves the matching pending connection,
   initializes its Database authority and Files markers, activates it, and
   provisions the managed organization-wide DOCU/DELETE and DOCV/DELETE
   subscriptions. It does not create/delete customer documents. The captured
   hostname is retained; there are no separate customer-facing setup buttons.
3. The panel connects only after all steps succeed, honoring its Remember choice.
   If setup is interrupted, fix the reported failure and explicitly use the same
   action with a fresh sign-in to reconcile; do not delete partial records or
   manually recreate subscriptions.
4. Check subscription health/readiness before submissions. Verified provider
   subscription configuration alone is not proof of end-to-end webhook delivery.
5. Test ordinary-user access and a small authorized submission in an isolated
   project, then verify the resulting document, version and approval state.

The low-level registration-only API still does not provision subscriptions;
the combined onboarding operations explicitly do both. The remembered
`setupTenant` operation uses the same workspace configuration and Runtime-injected
Database credential checks as the Workfront proxy; deploy the updated
`oauth-session` annotations/configuration as well as `workfront-proxy`.
New multi-tenant
connections do not fall back to Files if Database setup fails. Runtime
credentials remain publisher-owned; the customer supplies an individual user
grant, never publisher S2S secrets.

See [registration](docs/REFERENCE.md#persistent-registration-and-registered-user-access),
[subscriptions](docs/REFERENCE.md#automatic-deletion-subscription-setup-experimental)
and [health/repair](docs/REFERENCE.md#authenticated-deletion-registration-health-and-explicit-repair)
for exact contracts and recovery restrictions.

### Self-hosted: administrator initialization and individual sign-in

After explicit Database/index provisioning, a Workfront **system administrator**
uses administrator setup in the paired fixed-mode add-on. No hostname,
organization selector, publisher consent, subscription IDs or webhook secret
are entered in the panel. The backend verifies the individual/customer, reserves
one stable connection, enrolls Database and confirms both DOCU/DELETE and
DOCV/DELETE subscriptions before marking setup ready. Failed setup must reconcile
this same installation; start a new OAuth authorization rather than replaying a code.

Before completion, normal reads, history, uploads, versions, approvals and
remembered sign-in are blocked. Authenticated setup/status/diagnostics are the
only public exceptions. After setup every user signs in individually using
remembered Web App OAuth or panel-only SPA OAuth. Manual tokens/sessionID are not
supported product sign-in paths. Both paths return a real `tenantConnection`.
Keep legacy `WORKFRONT_CUSTOMER_ID` and `WORKFRONT_DELETE_WEBHOOK_TOKEN` empty.
Database S2S credentials never authorize Workfront user operations.

See the [fixed contracts and teardown](docs/REFERENCE.md#fixed-installation-contracts).

## 10. Verify before release

- [ ] `aio where` shows the intended org/project/workspace.
- [ ] Private exports, local configuration and backups are protected and ignored.
- [ ] User OAuth callback/scopes and all iframe origin lists match the deployed frontend.
- [ ] `npm run check`, `npm test` and the configured App Builder build pass.
- [ ] Deployment succeeds with `--no-publish`; deployed URLs use the right namespace.
- [ ] Both profiles: Database is provisioned in `amer`, ping/probe pass, indexes are ready.
- [ ] Files access, browser staging/CORS, session refresh and worker execution succeed live.
- [ ] Multi-tenant: connection registration, subscriptions and authenticated deletion delivery are verified.
- [ ] A test submission and subsequent version/approval operations behave correctly without duplicate provider writes.
- [ ] Publisher UI is tested inside Experience Cloud for both authorized and denied users.
- [ ] Runtime timers/rules execute and failures are visible in the configured logs.

The manifest schedules tenant deletion and Database recovery every minute, and
receipt/session/legacy-upload cleanup every 15 minutes. The legacy upload cleanup
action does not inspect legacy Files in fixed mode;
Database staging cleanup runs in the Database recovery sweep. See
[scheduled diagnostics](docs/REFERENCE.md#scheduled-job-diagnostics) for log
events and interpretation.

Offline tests do not certify live Adobe services, Workfront connector contracts,
customer OAuth eligibility or production readiness. An idle worker invocation
does not prove queued work has finished.

For Production, repeat the setup with its own workspace export, credentials,
encryption key, ownership namespace and Database. Do not transplant Stage's
private configuration or migrate customers implicitly. Private publication
requires the Production workspace, Developer Console submission and organization
approval through Adobe Exchange; follow Adobe's
[distribution guide](https://developer.adobe.com/app-builder/docs/guides/app_builder_guides/distribution).
Publication is a separate, explicitly authorized release step.

## Updating and switching workspaces

The helper writes `EXPRESS_ADDON_SERVICE_MODE` with the public endpoint and
OAuth IDs. Same-workspace selection preserves encryption/ownership values.
Switching clears old S2S aliases rather than reusing another workspace's
credential. A fixed-mode switch without its new complete Database credential
fails validation; import/configure that fresh workspace explicitly first.
The helper never provisions, deploys or publishes.

### Read-only installation and Database compatibility preflight

An existing workspace can have current Database indexes and migrated tenants but
still fail the unified release's immutable installation guard. An incompatible
profile marker, legacy integration Files, or another ownership scope can block
normal operations. A successful deployment or publisher customer listing does
not verify this compatibility.

Use the separate private `installation-preflight` action before upgrading existing
workload actions. It shares the new code's installation, Database binding, index
and tenant authority checks but never creates a missing profile marker, changes
registration state, sets up indexes, or writes/deletes Files or Database records.
It runs inside Runtime with `provide-api-key: true`; local Files access is not
required. Its private S2S defaults must belong to the target workspace.

Use a checkout containing this action. Restore/configure the target workspace's
original complete application environment and Console configuration first;
preserve its mode, ownership namespace, OAuth encryption key and credentials.
For Production, do not reuse Stage values or infer compatibility from Stage
results. Confirm `aio where` explicitly reports the intended workspace.

Keep the source checkout on the candidate branch containing the new checker and
installation rules. Git branches do not select Console workspaces, and ignored
`.env`/`.aio` files do not switch when checking out another branch. Moving only the
checker to an older branch can omit its dependencies or test the wrong rules.

For the most explicit isolation, build its ZIP locally and upload that one
artifact directly through the Runtime action API. Do not run an unfiltered
`aio app deploy` during this preflight.

1. Privately back up the current workspace configuration. Restore the target's
   original working `.env` and `.aio`, or import its Console export without service
   synchronization and restore the original target-specific application settings:

   ```sh
   aio app use /secure/path/to/Production.json --merge --no-service-sync
   aio where
   ```

   Import does not deploy actions, but merging can retain old custom aliases:
   verify Production's complete configuration, not just its Runtime namespace.
   Keep its original ownership namespace and encryption key. Do not copy Stage's
   user OAuth or S2S credentials. Frontend configuration need not change for this
   private CLI check.

2. With target configuration in place, rebuild only the candidate checker:

   ```sh
   aio app build --action installation-preflight --no-web-assets
   ls -lh dist/application/actions/expressuraproxy/installation-preflight.zip
   ```

   This is a local build, not a deployment. The hook may regenerate other ignored
   local configuration files; no existing Runtime action is updated. Do not reuse
   a ZIP built with another workspace's configuration.

3. Confirm the destination again, then securely update exactly one named private
   action, including its target-specific S2S defaults:

   ```sh
   aio where
   npm run preflight:deploy -- --namespace 27200-expressuraproxy
   ```

   Use `--create` only if the checker does not yet exist. The helper reads `.env`
   privately (`--env /secure/path/to/Production.env` selects another file), checks
   its namespace and public configuration against the locally generated build
   configuration, and verifies the Runtime namespace exposed by your existing
   AIO authentication before uploading. It preserves your current CLI credentials
   and login context, pins only the destination namespace, and uses normal
   `aio runtime action update` authentication. It does not replace your CLI
   credentials with `AIO_runtime_auth` from `.env`. Always perform step 2 immediately before
   this step; the helper does not rebuild or validate the contents of an old ZIP.
   It attaches S2S defaults through a temporary mode-0600 JSON file inside a
   private mode-0700 directory, removes both on success/failure, and withholds
   raw CLI output. Secrets are not put into command-line arguments.

   `npm` is only a convenience for starting the helper; it does not authenticate
   or deploy by itself. The equivalent command without npm is:

   ```sh
   node scripts/deploy-preflight.js --namespace 27200-expressuraproxy
   ```

   A bare ZIP upload through `aio` does not attach the manifest's private S2S
   defaults, which is why this helper creates the temporary parameter file.
   `PREFLIGHT_NAMESPACE_LOOKUP_FAILED` identifies the read-only namespace check;
   reproduce that step safely with `aio runtime namespace list --json`.
   `PREFLIGHT_ACTION_UPLOAD_FAILED` identifies the checker upload. Both report
   the CLI exit status or a known executable/timeout error without exposing
   raw action output, which can contain private defaults.

   This command updates only `expressuraproxy/installation-preflight`. It does not
   deploy the manifest, update package configuration, register triggers, publish
   web assets, or replace other actions. Do not run a full application deployment.
   New helper code bundled inside its ZIP is private to that action; it does not
   replace helpers in existing workload bundles.

4. Invoke it against the explicitly expected namespace:

```sh
# Replace this example with the target workspace's exact Runtime namespace.
npm run preflight:installation -- \
  --param expectedNamespace 27200-expressuraproxy
```

The explicit namespace must match both the executing Runtime namespace and the
configuration embedded during build. Configuration overrides are rejected.
The upload does not upgrade existing upload, OAuth, webhook, worker or
administration actions. It does add one private Runtime action;
the inspection itself does not change stored data.

Interpret the returned JSON, not just the CLI exit code:

- `installationCompatible: true`: the exact installation guard permits this
  configuration. An absent marker reports `markerWouldBeCreated: true`, but
  this checker does not create it or test write permissions.
- `installationCompatible: false`: do not upgrade yet. `profile-identity`
  reports mismatched field names; `legacy-files` reports nonempty legacy prefixes
  and counts; `registry-ownership` reports conflicting registry entries.
- `installationCompatible: null`, an error, or no completed result: inconclusive.
  Resolve namespace, credentials, invalid inventories, transport or execution
  failures before proceeding. Do not treat a failed inspection as approval.

- `databaseCompatible: true`: the target Runtime/S2S/Database binding and current
  required indexes were verified, and every non-pending canonical registration
  has a matching customer claim, immutable authority marker, and verified
  Database control record. Suspended/offboarding registrations are included;
  their being Database-compatible does not enable uploads or bypass suspension.
- `databaseCompatible: false`: a definite binding/configuration, index or tenant
  authority incompatibility was found. Inspect `database.error.bindingCheck`,
  `database.missing` and each entry in `database.tenants`. For example,
  `credentials.client`, `credentials.organization` or `credentials.scopes`
  identifies mismatched private defaults without returning credential values.
- `databaseCompatible: null`: Database inspection could not finish reliably.
  Transport/token/SDK errors, invalid inventories and cleanup failures are not
  passes. Fix the reported error and rerun; installation compatibility can
  remain `true` while Database compatibility is `false` or `null`.

`databaseAuthorityInspected` is `true` only after completing the registry
inventory and reaching a conclusive result for every required connection.
`database.tenantCount` includes pending registrations. Each pending entry
explicitly reports `authorityRequired: false` and `authorityVerified: null`:
registration has not completed and no Database authority is required yet.
All other entries require authority verification. A zero-tenant result verifies
only infrastructure; confirm the count matches the connections you expect.
Confirmed failed tenant checks also count as inspected, not as compatible.

Proceed only when both compatibility fields are `true` and the expected
registration inventory is present. No completed JSON result is not approval.
This checker does not test write permissions, session decryption, subscription
health or Workfront provider behavior. Existing `database-status` and
`database-maintenance` actions can still contain older code; their outputs do
not describe this candidate checker. Verify a small end-to-end upload after an
approved upgrade.

Do not bypass the installation guard or delete the profile marker as a
workaround. Inspect a failed result first; cleanup or conversion of stored data
requires a separate, scoped decision.

### Preparing self-hosted uninstall

Use the administrator cleanup UI **before** removing the intended App Builder
project. Explicit confirmation terminally fences new activity and remembered
sessions. Continue the same durable job with fresh individual administrator OAuth.
Unknown provider outcomes and pending activity remain blockers; unrelated
subscriptions, Workfront documents/approvals and all local tracking are preserved.
Only verified absence of the owned DOCU/DOCV callbacks yields
`subscriptionsRemoved: true`. Redeploying cannot undo this terminal state.

Then the operator may remove the intended project/resources manually. Do not
equate subscription cleanup or project deletion with immediate complete data
erasure: verify Database/Files resource ownership, retention and deletion behavior
with current Adobe documentation/support, and perform any separately required
resource cleanup. No project deletion or live cleanup was performed by this change.

### Canonical development and release handoff

Use one source tree per repository and treat `main` as the intended canonical
development branch. Changes remain on the integration branch until paired
frontend/backend validation and **separate release/branch approval**. Inspect
ancestry and use a non-destructive fast-forward or normal merge; never reset or
force-push divergent work. Old mode/production branches are historical references.
Before public release review tracked files, generated bundles **and Git history**
for private credentials, exports, customer data and logs without printing values.
Do not publish, change visibility, delete branches or deploy as an implicit setup step.

- **Same workspace:** preserve the encryption key and ownership namespace, update
  configuration as needed, validate, rebuild/redeploy, and verify schema changes.
- **Another workspace in the same project:** the existing
  [workspace helper](scripts/use-workspace.js) requires an already configured
  checkout and a compatible separate Express frontend. It is **not** the fresh
  clone bootstrap:

  ```sh
  npm run workspace:use -- expressuraproxy-PROJECT_ID-MultitenantStage.json \
    --frontend /absolute/path/to/express-ura --mode multiTenant
  ```

  Unlike the initial import, this helper requires the export **inside the
  checkout and Git-ignored**. Use the real downloaded filename: the
  `expressuraproxy-*-Stage.json`, `expressuraproxy-*-MultitenantStage.json` and
  `expressuraproxy-*-Production.json` patterns are already ignored. For a different
  name, add an exact entry to local `.git/info/exclude` first and verify with
  `git check-ignore`. It verifies the same project, imports
  without service synchronization, preserves private backups, maps Web/SPA
  credentials and updates public frontend settings. Switching generates a
  separate encryption key/ownership namespace; it does not migrate stored data.
- **A different Console project:** use a separate clone and this fresh-install
  guide; the workspace helper rejects cross-project switches.

After **every switch**, verify/reconfigure S2S credentials, Database provisioning,
publisher policy and frontend origins for the destination workspace. The helper
does not map S2S credentials or provision/deploy services. Do not build until the
destination configuration is coherent. See
[workspace switching details](docs/REFERENCE.md#switching-app-builder-workspaces-locally).

## Troubleshooting

| Symptom | Check |
| --- | --- |
| App Builder template or required API is unavailable | Correct Console org, entitlement, role and API availability; resolve access before proceeding |
| CLI rejects deployment despite Runtime credentials | Run `aio login` with an authorized account, then `aio where` |
| Missing `IMS_OAUTH_S2S_*` during build/deploy | Use the `aio_workspace` function; app-specific `ADOBE_S2S_*` aliases alone do not configure CLI credential injection |
| Database authentication/binding failure | Same-workspace S2S credential, complete scopes, Data Services API, publisher org, Runtime namespace and `amer`; refresh tokens after API changes |
| Provisioning reports HTTP 403 while the Database exists | Check `status` before retrying; I/O Management API / `adobeio_api` may be missing for activity logging |
| Database region mismatch | Compare manifest, `AIO_DB_REGION` and provisioned region. Do not delete an existing Database as a quick fix; plan recovery with its data owner |
| `DATABASE_BINDING_INVALID` | Invoke the private `database-status` action. Its credential-safe `error.bindingCheck` identifies the failed Runtime, credential, or Database binding check without returning credential values. Correct the deployment configuration; do not disable binding validation |
| Registration fails after provisioning | Deploy first, run probe/schema/status, inspect the sanitized error and resume the original pending connection |
| Sign-in succeeds but requests fail | Adobe login does not imply Workfront access; verify customer/organization/session and readiness errors |
| Browser CORS failure | Exact iframe origins in the correct independent allowlists; redeploy after changes; never remove authentication to test |
| Publisher UI denies everyone | Configure org/origin, bootstrap verified identity with `[]`, then redeploy an explicit permission policy |
| Publisher UI returns HTML 502/503/504 | Check delivery gateway and direct Runtime URL; do not change the allowlist to mask an upstream outage |
| Private action invocation exits successfully but setup failed | Inspect the returned `error` object, not just the CLI exit code |

## Further reading

- [Technical reference: APIs, authentication, diagnostics and operator protocols](docs/REFERENCE.md)
- [Upload caller contracts and storage behavior](WORKFRONT_UPLOADS.md)
- [Configuration template](.env.example)
- [Application manifest](app.config.yaml)
- [Adobe: create an App Builder project](https://developer.adobe.com/app-builder/docs/get_started/app_builder_get_started/first-app)
- [Adobe: Database provisioning and authentication](https://developer.adobe.com/app-builder/docs/guides/app_builder_guides/storage/database)
- [Adobe: deployment](https://developer.adobe.com/app-builder/docs/guides/app_builder_guides/deployment/deployment)
