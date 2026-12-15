# API

`StateGame<State,Const,Input>` owns current state/constants and deterministic frame transition.
Subclasses implement `processFrameInner`; `processFrame` commits its returned state. `restore` is
synchronous and silent; async `stateJump/fullJump` are for ordinary external changes.
`QuickSLStateController` provides named JSON save/load. `FrameHistory` records bounded cloned frame
records and supports seek/step/truncate/import/export. `ModelLibrary` loads and merges immutable
models; filesystem loading is isolated in `@domgame-netkit/modelstategame/loader-node`.
