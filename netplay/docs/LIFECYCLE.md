# Lifecycle

Construct transport adapters and codecs, then create authority, start, pulse, checkpoint, and
optional rollback components. Compose them, attach reliable lane handlers, report loading, and
call `ready()`. Only simulate after the start barrier reaches `running`. During play call `tick()`
from a clock that continues when rAF is withheld. Route host migration through a higher session
term and a validated migration checkpoint before resuming. Dispose the runtime before transport.
