# domgame-netkit — agent guide

One git repository, several npm packages. Read the package's own `AGENTS.md` for its rules;
this file only holds what is true for all of them.

1. **No UI, no renderer, no game.** Nothing here may depend on `domgameui`, `controlwrap`, a DOM
   framework, pixi, or any package of the domgame workspace (`@mono/*` except
   `@mono/configs` as a dev dependency). A UI for rooms lives outside netkit (`roompanel`, in domgameui-kit).
   A transport that needs a workspace package (Steam) lives in the workspace: `packages/netlobby_steam`.
2. **A package depends on a sibling only through its npm name** (`"@domgame-netkit/framesync": "workspace:*"`), always under the `@domgame-netkit/` scope,
   never by a relative path across package folders. Each must still build and publish alone.
3. **Public `.d.ts` signatures use `number`**, never the ambient `int`/`uint`.
4. **Never commit `dist/`.**
5. "domgame AGENTS.md" in a package's docs means the host workspace's root guide, where
   the cross-cutting rules (frame loop, derived randomness, reliable input) are numbered.
