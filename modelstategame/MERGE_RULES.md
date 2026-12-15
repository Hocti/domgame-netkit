# Model Deep Merge Rules

The `deepMerge()` function in `ModelLibrary.ts` defines how parent and child models combine. Child values override parent values, with control flags for fine-grained merging behavior.

## Basic Merge Behavior

- **Non-objects**: Child value is returned as-is
- **Type mismatch**: If parent and child have different types, child wins
- **Arrays**: Only merge if both are arrays with identical length; otherwise return child
- **Objects**: Recursively merge properties

## Control Flags

Set these properties on the child model to control merge behavior:

### `replace: true`

Replace the entire parent with child. Child becomes the result.

```json
{
  "codeName": "child",
  "extendCode": "parent",
  "replace": true
}
```

### `only_extend_keys: string[]`

Only merge specified parent keys into child. All other parent keys are ignored.

```json
{
  "codeName": "child",
  "extendCode": "parent",
  "only_extend_keys": ["config", "ui"]
}
```

Result includes child properties plus merged values from parent's `config` and `ui` keys only.

### `remove_keys: string[]`

Merge all parent keys except those listed. Useful for inheritance with selective removal.

```json
{
  "codeName": "child",
  "extendCode": "parent",
  "remove_keys": ["deprecated", "old_feature"]
}
```

Result includes child properties plus all parent properties except `deprecated` and `old_feature`.

## Nested Merge Instructions

Use `extens_child` to specify merge behavior for nested properties:

```json
{
  "codeName": "child",
  "extendCode": "parent",
  "extens_child": {
    "config": {
      "only_extend_keys": ["debug"]
    }
  }
}
```

The `extens_child` property specifies `ModelInner` rules applied recursively during merge.

## Merge Cleanup

Control properties are deleted from the final result:
- `extens_child`
- `replace`
- `only_extend_keys`
- `remove_keys`

These are merge directives only and don't appear in the processed model.

## Chains: inheritance is transitive

`deepMerge()` combines exactly two documents, but `extendCode` chains are any depth, and
`autoLoad()` walks one **parent first**: it resolves the parent, caches the parent's *result*, and
merges the child onto that. So in

```
template_human  ->  basic_controllable  ->  alice
```

`alice` carries everything `template_human` stated, even for fields `basic_controllable` never
mentions. The nearer document always wins over the further one.

Control flags apply **once, at the join they are written on**, and are stripped from the result (see
Merge Cleanup) — so a `replace: true` on `basic_controllable` hides `template_human` from `alice`
as well, without going on to hide `basic_controllable` itself.

## Merge Order

When multiple models combine via `join`:

1. First model is the base
2. Each subsequent model is merged in order via `deepMerge(result, next)`
3. Control flags from each model apply to its merge

See `multiModelMerge()` for the join implementation.
