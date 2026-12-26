# Operating Studio

Studio adds a single installation workspace to the existing password-protected app. It does not convert existing profiles into separate account identities. Keep the deployment private to its operator until account isolation covers the entire application.

## Deploy and recover

1. Drain writers and take a consistent database backup plus the install secrets. Rehearse restoring it to a disposable instance. JSON profile exports omit Studio credentials, memberships, feature data and usage history. The profile reset and import routines also leave this independent workspace intact.
2. Keep the installation's existing `DOSSIER_SECRET` stable. Set `DOSSIER_PASSWORD` to a generated password hash, serve over HTTPS and set `DATABASE_URL` to PostgreSQL or an SQLite file. Use persistent storage and a single application writer for SQLite. Have the trusted proxy replace forwarded host headers and disable buffering for event streams.
3. Install using `corepack enable` and `yarn install --immutable` on Node 24. Run `yarn generate`, `yarn prisma migrate deploy --config prisma7.config.ts`, then `yarn build`. The config selects the migration directory using the database URL. Do not run schema push against production.
4. Confirm migration `20261225000100_studio_coordination` is applied. Historic usage operations stay null so earlier update charges survive. Check totals by tenant and feature against the backup. Boot with the same database and secrets. Sign in and open **Studio** at `/prod-studio`.
5. If a deployment fails, stop writes. Capture a copy for reconciliation. Revert application and database together from the verified backup if incompatible. Reconcile newer events and revocations before reopening traffic. Restoring a backup can restore access for a previously revoked key.

## Access

The first owner creates a workspace only on an empty membership table. The server assigns its identifier. The cookie represents the installation owner, who needs exactly one active owner membership under `session-owner`. If access is refused, inspect disabled or ambiguous memberships. Never fix access by accepting a tenant or role header.

Use **Member API keys** to issue a credential and save it to a secret store immediately. Only its prefix and metadata remain visible. The UI issues 30-day keys. The session-only `/api/studio/keys` route accepts lifetimes from 1 to 90 days and up to 20 unrevoked credentials. Revoke expired keys to free slots. Rotate by issuing a replacement, testing it with a read, switching the caller, then revoking the old one. Renaming does not rotate it. Revocation is irreversible.

A machine client sends one `X-API-Key` or one signed bearer credential over TLS to a registered feature route. Grants are intersected with current membership. The workspace management endpoint requires a same-origin session for changes. Do not log credentials, response bodies, résumés or interview material.

## Feature requests

The 80 feature implementations ship separately. A missing tab endpoint reports that it is unavailable. After deploying a feature, select **Refresh records**. The workbench is for operating and testing installed features. Check the sample inputs before creating a record because writes can consume units. Use synthetic data in staging.

- Send a unique `Idempotency-Key` for each intended create. After a lost response retry the identical bytes with the same key on the same feature. A changed body or actor conflicts. A missing key, blank key or competing key headers return 400. The request body limit is 2 MiB.
- Both aliases share a budget. With no Redis configuration the database coordinates a bucket of 60 tokens replenished at two per second. To enforce a 60-request sliding window over 30 seconds across replicas, set both `STUDIO_REDIS_REST_URL` (an HTTPS Upstash REST endpoint) and `STUDIO_REDIS_REST_TOKEN` in the secret store. Grant access to EVAL, TIME, ZREMRANGEBYSCORE, ZCARD, ZADD and PEXPIRE on the dedicated instance. Redis receives an opaque bucket digest and random request IDs. An incomplete configuration, outage, invalid reply or timeout returns 503 and blocks the operation. Test denial and recovery before enabling production traffic. Honor `Retry-After` on 429. After five recorded failures in 30 seconds the shared controller signals degraded operation for 15 seconds. A feature that cannot serve safely should refuse the operation.
- Version conflicts require reloading before editing. Archive retains the usage ledger. A rejected write rolls back its entity, usage and change entry. Admission still costs a token. Never apply charges manually to compensate for an uncertain response.
- Subscribe to an installed item's `/stream` endpoint. Keep the last integer event ID and reconnect using `Last-Event-ID` on disconnect. PostgreSQL needs a direct or session-pooled connection for LISTEN on `studio_change`. Budget one extra connection per active server process. NOTIFY wakes subscribers on commit. Both engines read the durable journal at the two-second heartbeat. A connection is bounded to roughly 45 seconds. Change notifications carry metadata. Refetch the item through its authorized GET, stop on archive and sign in again after access loss.
- Alert on sustained 403, 409, 429 or 5xx responses, transaction timeouts and journal growth. Restrict database access. Keep receipts for as long as replay is supported. Verify row isolation, counts and key revocation after each restore.

## Verification on a disposable database

Run `yarn sqlite-schema`, check the generated schema diff, then run `yarn generate`, `npx prisma validate --schema prisma/schema.prisma`, `yarn lint --max-warnings=0`, `yarn typecheck`, `node scripts/verify-standalone.mjs` and `yarn build`. With PostgreSQL run `yarn test:coverage` and `yarn test:e2e`. With a disposable SQLite URL run `yarn vitest run --project db`. See the CI workflow for test database naming and browser installation. Never point these tests at customer data.
