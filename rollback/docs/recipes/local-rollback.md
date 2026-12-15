# Local rollback test

Create two identical simulations. Feed one session all inputs on time; delay one remote input in
the other while staying inside its rollback budget. After delivery and one more advance, compare
their full states. No network or DOM dependency is required.
