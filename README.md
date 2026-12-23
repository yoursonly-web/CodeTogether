# CodeTogether

A web-based code editor for **Python, C++, and Java**, with a Fastify/PostgreSQL backend and Google/GitHub sign-in.

**Current status:** Phase 3 personal workspaces are implemented and acceptance-tested; the project owner confirmed their manual acceptance on 11 December 2026. Collaborative workspaces support authenticated Monaco source/stdin editing, durable Yjs synchronization, live participants, cursors and selections. Invitation/member-management UI remains planned. Code execution remains disabled and result examples are labelled previews.

## Current features

- Monaco Editor with syntax highlighting, indentation, find/replace, and local undo/redo.
- Create, search, and switch local workspaces with independent source code and standard input.
- Python (`main.py`), C++17 (`main.cpp`), and Java (`Main.java`) editing profiles.
- Browser draft saving, refresh recovery, invalid-data handling, and cross-tab change warnings.
- Font-size preferences, word wrap, focus mode, source copy, and file download.
- Standard input, output/error/details panels, and labelled example execution states.
- Google and GitHub OAuth sign-in with server-managed, database-backed sessions.
- Explicitly connect both providers to one account using the same verified email.
- Server-side logout, protected profile access, origin checks, and request limits.
- PostgreSQL migrations with transactions, checksums, and migration locking.
- Personal account workspaces backed by PostgreSQL, with debounced autosaving, rename/delete, explicit guest-draft import, and version-conflict recovery.
- Backend collaboration APIs with owner/editor/viewer permissions, hashed invitations, explicit version-checked conversion and PostgreSQL-backed Yjs persistence.
- Authenticated WebSocket synchronization with isolated update validation, commit-before-acknowledgement delivery and server-restart recovery. The application-specific v2 protocol carries standard Yjs sync packets in bounded fragments; it requires a custom client provider. The original transport-only v1 protocol remains available.
- A custom browser provider and pinned Yjs/y-monaco bindings support simultaneous source/stdin edits, viewer read-only access, local-origin undo/redo, reconnect replay and per-update durable-save tracking. Collaborative editing uses its own controller and never personal HTTP autosave.
- Open existing shared workspaces from the collaborative section of Workspaces, or use `#/collaborative/<workspace-id>`. Conversion, invitations and membership management currently require the existing authenticated APIs.
- Ephemeral Awareness presence shows server-derived display names, roles and consistent account colors. Multiple tabs group under one account while retaining separate cursors; relative-position selections follow concurrent source/stdin edits. Viewers can share selections while remaining unable to upload document changes.

Language profiles currently support **editing only**. No compiler or interpreter runs submitted code.

## Technology stack

| Layer | Technology |
| --- | --- |
| Frontend | React 19, TypeScript, Vite 7 |
| Editor | Monaco Editor, @monaco-editor/react, Yjs 13.6.29 and y-monaco 0.1.6 |
| Interface | CSS and Lucide React |
| Backend | Node.js, TypeScript, Fastify |
| Authentication | Better Auth with Google/GitHub OAuth |
| Database | PostgreSQL through pg |
| Draft persistence | Browser localStorage |
| Verification | Node.js test runner, TypeScript, production builds |

## Requirements

- Node.js **22.12 or newer** and npm. Node.js 24 was used for verification.
- Git.
- A running PostgreSQL instance. PostgreSQL 18.6 was used locally.
- A modern desktop browser.
- Google Web application OAuth credentials and GitHub OAuth application credentials for sign-in.

The commands below use Windows PowerShell and `npm.cmd` to avoid execution-policy issues with npm.ps1. Use `npm` where your shell supports it. The checked development environment is Windows; the API's automatic path-watching development command is intended for Windows/macOS.

## Setup

### 1. Clone the repository and install dependencies

```powershell
git clone https://github.com/yoursonly-web/CodeTogether.git
cd CodeTogether
npm.cmd ci
```

### 2. Prepare PostgreSQL

Start PostgreSQL, then use an administrator connection in psql or pgAdmin to create a dedicated application role and databases. Replace the example password first:

```sql
CREATE ROLE codetogether_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD 'choose-a-local-password';
CREATE DATABASE codetogether OWNER codetogether_app;
CREATE DATABASE codetogether_test OWNER codetogether_app;
```

`codetogether_test` is a separate database for integration tests. The tests require its name to end in `_test` and do not fall back to the application database.

On the original development computer, an initialized PostgreSQL instance exists in the ignored `.runtime` directory. Its Windows-only helpers are:

```powershell
npm.cmd run db:start
npm.cmd run db:status
npm.cmd run db:stop
```

Those helpers manage that existing local instance; they do not download or initialize PostgreSQL for a fresh clone. On another computer, use your PostgreSQL installation and configure its connection string below.

### 3. Configure the environment

Create a root `.env` from the example only if one does not already exist:

```powershell
if (-not (Test-Path -LiteralPath .env)) { Copy-Item -LiteralPath .env.example -Destination .env }
```

Fill these values in `.env`:

| Variable | Value or purpose |
| --- | --- |
| `NODE_ENV` | `development` for local work |
| `PORT` | `3001` |
| `BETTER_AUTH_URL` | `http://127.0.0.1:5173` |
| `DATABASE_URL` | `postgresql://codetogether_app:YOUR_PASSWORD@127.0.0.1:5432/codetogether` |
| `TEST_DATABASE_URL` | `postgresql://codetogether_app:YOUR_PASSWORD@127.0.0.1:5432/codetogether_test` |
| `BETTER_AUTH_SECRET` | A generated random secret of at least 32 characters |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | Credentials from your Google OAuth client |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | Credentials from your GitHub OAuth app |

Generate an authentication secret locally, then copy the result into `BETTER_AUTH_SECRET`:

```powershell
node -e "console.log(require('node:crypto').randomBytes(48).toString('base64'))"
```

URL-encode reserved characters in a database password when placing it in a connection string. Keep the authentication secret stable: changing it invalidates existing signed sessions and affects stored token decryption.

`.env` is private and ignored by Git. Only the placeholder `.env.example` belongs in the repository. Do not put server secrets in `VITE_` variables.

### 4. Register Google sign-in

In Google Cloud Console, select or create a project, configure Google Auth Platform branding/audience, and create an OAuth client of type **Web application**:

| Google setting | Local value |
| --- | --- |
| Authorized JavaScript origin | `http://127.0.0.1:5173` |
| Authorized redirect URI | `http://127.0.0.1:5173/api/auth/callback/google` |

Add your Google account as a test user where required by the audience/testing configuration. Put the client ID and client secret in `.env`.

The integration requests basic identity information. See the [Google provider setup](https://better-auth.com/docs/authentication/google).

### 5. Register GitHub sign-in

Create a GitHub **OAuth application** in your developer settings. This is separate from Git's saved credentials:

| GitHub setting | Local value |
| --- | --- |
| Application name | `CodeTogether` |
| Homepage URL | `http://127.0.0.1:5173` |
| Authorization callback URL | `http://127.0.0.1:5173/api/auth/callback/github` |

Generate its client secret and put both credentials in `.env`. Sign-in requests profile and email access, not repository access. See the [GitHub provider setup](https://better-auth.com/docs/authentication/github).

Both fields for a provider must be supplied together. Missing providers are disabled in development; production configuration requires both.

### 6. Apply migrations and start the application

From the repository root:

```powershell
npm.cmd run db:migrate
npm.cmd run dev
```

Open **[http://127.0.0.1:5173/](http://127.0.0.1:5173/)** in your system browser.

The development command starts both the frontend and API:

| Service | Local address |
| --- | --- |
| Web app | `http://127.0.0.1:5173` |
| API | `http://127.0.0.1:3001` |
| PostgreSQL | `127.0.0.1:5432` with the example connection strings |

Vite forwards `/api` requests to the API. Saving `.env` restarts the development API; refocus or reload the browser to refresh provider availability.

Use **127.0.0.1 consistently**. `localhost:5173` is a different authentication origin and has separate browser drafts and cookies. If sign-in is rejected at localhost, open the exact address above rather than weakening origin checks or clearing site data.

For the editor alone, run `npm.cmd run dev:web`. Editing remains usable without the API, but account access is unavailable. No Docker installation or execution service is required for this milestone.

## Check authentication

1. Choose **Sign in → Continue with Google** and complete account selection/consent.
2. Confirm your profile appears.
3. If GitHub uses the same verified email, choose **Connect GitHub** from the account dialog. Linking also requires a sign-in within the last ten minutes.
4. Confirm both providers appear as connected.
5. Sign out, sign back in with GitHub, and refresh to check session recovery.

Providers are never silently merged because their emails match. Different-email identities remain separate accounts; test them by signing out before using the other provider.

Sessions are database-backed with a seven-day expiry. Cookies are HttpOnly and use SameSite protections; HTTPS configuration enables secure cookies. Stored OAuth access/refresh tokens are encrypted, identity tokens are discarded after callback verification, and profile responses do not expose credentials.

Signing in **does not upload browser drafts or attach them to an account**. Other people using the same browser profile can access those local drafts.

## Commands

| Command | Purpose |
| --- | --- |
| `npm run dev` | Start the frontend and API |
| `npm run dev:web` | Start only the frontend |
| `npm run dev:api` | Start only the development API |
| `npm run db:migrate` | Apply pending versioned migrations without resetting the database |
| `npm test` | Run frontend model/session/synchronization and backend unit tests |
| `npm run test:integration` | Run PostgreSQL integration tests against TEST_DATABASE_URL |
| `npm run typecheck` | Check frontend and backend TypeScript |
| `npm run build` | Build the frontend and backend, including migration SQL |
| `npm run preview` | Preview the static frontend build, normally on port 4173 |

Build output is in `apps/web/dist` and `apps/api/dist`. Vite preview is a static frontend preview, not a full-stack deployment server. Production requires an HTTPS application origin, matching provider callbacks, and a reverse proxy routing `/api` to the backend.

## Health checks

| Endpoint | Expected behaviour |
| --- | --- |
| `GET /api/health` | Confirms the API responds |
| `GET /api/ready` | Confirms database connectivity; returns 503 when unavailable |
| `GET /api/auth/providers` | Reports configured providers without revealing credentials |
| `GET /api/me` | Returns the signed-in profile; returns 401 when signed out |

## Quality checks

Run the unit tests, PostgreSQL integration tests, TypeScript checks and production builds using the commands above. Integration tests use the separate test database and simulated provider responses; they do not replace real provider sign-in checks.

The project owner confirmed manual acceptance of workspace creation, renaming and deletion; persistence after refresh and logout/login; different-account isolation; guest import and separation; Python, C++ and Java profiles; font size, word wrap and Focus Mode; copy/download controls; both conflict recovery options; and authenticated backend outage recovery.

## Project structure

```text
apps/web/        React interface, Monaco, browser drafts, and account controls
apps/api/        Fastify API, authentication, SQL migrations, and backend tests
tests/           Frontend model, session, routing, and synchronization tests
scripts/         Local database helpers
.env.example     Placeholder-only configuration template
```

## Current limitations

- Source files are limited to 64 KiB and standard input to 16 KiB, measured in UTF-8 bytes.
- Up to 12 browser-local workspaces are supported.
- Browser drafts do not synchronize between accounts, devices, or tabs.
- Unsaved account recovery is scoped to the browser tab and account; download recovery copies before closing a tab. Saved account workspaces persist in PostgreSQL.
- Personal workspace failed saves require explicit Retry save after connectivity returns; restarting PostgreSQL alone does not persist edits. Same-version personal recovery permits retry; changed versions require conflict recovery.
- Account lists have no pagination and use sequential detail reads. There is no account storage quota or creation idempotency key; a timed-out creation can require a list refresh to avoid a duplicate copy.
- Tab recovery is unencrypted browser storage and can be blocked or full. A cold page must verify the session before displaying recovered account work.
- Collaborative editing, participant indicators and remote source/stdin cursors are connected. Invitation/member-management UI remains absent. The backend requires a single API process.
- Presence is an opt-in v2 extension; legacy clients keep document synchronization without presence. Cursor positions and online state are never stored in PostgreSQL, document snapshots or recovery. A connection starts with fresh presence on reconnect; cursor labels show the last selection until it changes or the connection leaves.
- Presence uses bounded per-connection state, a five-update/second server awareness limit, latest-selection coalescing at up to four updates/second in the browser, and bounded authorized broadcasts. Presence can lag while a durable document batch is uploading. The existing five-connection workspace default is unchanged and counts viewers and additional tabs.
- Nearby cursor labels can overlap, and the eight-color palette can repeat between accounts. The participant list retains each account's display name and role.
- Collaborative editing is disabled until authorization and initial synchronization succeed, and while disconnected. Unconfirmed updates replay after a same-account, same-epoch reconnect; only matching request/epoch/payload-hash acknowledgements mark them saved. Acknowledging an older batch leaves newer edits pending.
- Rejected updates and different-epoch copies are retained for download rather than automatically uploaded. Use Download recovery before reopening a rejected document. Recovery is account/workspace-scoped tab storage; a storage failure retains an in-memory copy and disables further editing, but cannot survive closing the page. Download before leaving. Recovery is not encrypted.
- Pending batches are bounded to 256 updates / 1 MiB locally, and must fit the server's CRDT update and upload-time limits. History growth, lower configured limits or prolonged unacknowledged editing can require recovery instead of an automatic merge.
- Updates with missing causal dependencies are rejected with a resynchronization request; clients must retain unacknowledged edits for retry/recovery. A synchronization event alone is not a durable save acknowledgement.
- No submitted code is compiled or executed.
- Desktop browsers are the intended coding environment; a responsive layout does not establish full mobile-editor support.
- Local verification does not establish production deployment, complete accessibility coverage, or production-scale performance.

## License

No project license has been selected. Third-party dependencies retain their respective licenses.
