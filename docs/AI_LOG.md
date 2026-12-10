# AI Mistake & Fix Log

Real bugs, wrong APIs, or false assumptions caught during development, how they were caught, and the root-cause fix.

## 2026-12-10 — Missing `.dockerignore` overwrote Linux `node_modules` with Windows host `node_modules` in Docker build
- **What happened**: Created `apps/api/Dockerfile` and `apps/web/Dockerfile` with `COPY packages/shared packages/shared` and `COPY apps/api apps/api` after `pnpm install`, without creating a `.dockerignore` file to exclude `**/node_modules`.
- **How caught**: Running `docker compose up` failed on the `migrate` target at `pnpm --filter @chat-with-doc/shared build && pnpm --filter @chat-with-doc/api build` with `Error: Cannot find module '/app/packages/shared/node_modules/typescript/bin/tsc'`, because the host Windows `node_modules` symlinks/junctions overwrote the Linux `node_modules` created in the `deps` stage.
- **Fix**: Added `.dockerignore` at repo root excluding `node_modules`, `**/node_modules`, `**/dist`, `**/.next`, `.git`, and `.env` files.

## 2026-12-10 — Missing `packages/shared/node_modules` in runtime Docker stages & missing `pg.Pool` error listener
- **What happened**: `apps/api/Dockerfile` and `apps/web/Dockerfile` copied `/app/node_modules`, `/app/apps/*/node_modules`, and `/app/packages/shared/dist` into the runtime stage, omitting `/app/packages/shared/node_modules`; `createDbPool` also lacked a `pool.on("error")` handler.
- **How caught**: Running `docker compose up --build` booted `migrate` and `postgres`, then `api-1` crashed with `ERR_MODULE_NOT_FOUND: Cannot find package 'zod' imported from /app/packages/shared/dist/schemas.js` and `worker-1` crashed on an unhandled idle client disconnect.
- **Fix**: Added `COPY --from=build /app/packages/shared/node_modules ./packages/shared/node_modules` to both Dockerfiles and attached a `pool.on("error")` handler in `apps/api/src/db/pool.ts`.

