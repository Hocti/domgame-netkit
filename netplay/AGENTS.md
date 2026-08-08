# `@hocti/netplay`

Thin composer only. It may compose reusable `libs/` lifecycle calls but must not absorb transport,
game, UI, renderer, shell, Steam, or policy implementation. Keep all underlying components public
so the façade never becomes a new monolith.
