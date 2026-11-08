# Adapter checklist

A transport adapter implements `MatchLink`: copied bytes on three channels (`MatchChannel` —
unreliable input, reliable control, reliable bulk), opaque peer ids, an honest `unreliableOk` and
`maxUnreliableBytes`, and a stable member order that every machine agrees on (seat indices are
what machines name to each other). A simulation supplies deterministic `processFrame`, synchronous
silent `restore`, a `tick` frame number in its state, and a `MatchGame` with input/config codecs
and a canonical `hashState`. A UI or renderer stays outside this library and consumes only
confirmed state through `MatchRunner`'s hooks.

Test malformed bytes, duplicate/stale terms, lost/reordered input, 0/0 lockstep, recovery replay,
late joins, timeouts, graceful transfer, and transport-selected crash migration.
