# API

`reconcile(previous, next, liveViews, pool, options)` returns ordered `keep`, `retarget`, `hide`,
`create`, and `destroy` operations. State objects require unique `id` and `type`; live and pooled
views carry adapter-owned display ids. `now`, `poolTtl`, and `maxPoolSize` control eviction. The
function is pure and throws only for invalid caller data/options.
