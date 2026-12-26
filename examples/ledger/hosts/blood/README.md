# Ledger: the Blood host

The [ledger example](../../README.md) in Blood, on [`hosts/blood`](../../../../hosts/blood). `ledger.blood` is the app, and `main.blood` is the test and the host.

```sh
# from the repository root; needs Blood (see hosts/blood/README.md)
(cd examples/ledger/hosts/blood && blood build ledger.main -o build/ledger-blood)
tear test --host examples/ledger/hosts/blood/build/ledger-blood --plant-bug --runs 100
tear test --host examples/ledger/hosts/blood/build/ledger-blood --bug-name withdraw --runs 100
tear test --host examples/ledger/hosts/blood/build/ledger-blood --bug-name audit --runs 100
tear test --host examples/ledger/hosts/blood/build/ledger-blood --bug-name event --runs 100
tear test --host examples/ledger/hosts/blood/build/ledger-blood --runs 100   # fixed variant
```

A round's two actions run through `tear.parallel_round` on `std.tasks.PoolTasks`. The `race` bug reads the balance, sleeps 10 ms and writes it back, so it depends on timing.
