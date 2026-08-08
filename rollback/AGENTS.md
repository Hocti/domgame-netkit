# `rollback`

Transport-free rollback engine. It may depend only on external or standalone `libs/` packages and
must never import a game, workspace-only package, renderer, audio API, DOM, shell, or transport.
Public types use `number`, never ambient workspace numeric aliases.

Run `pnpm test`, `pnpm typecheck`, and `pnpm build` before publishing.
