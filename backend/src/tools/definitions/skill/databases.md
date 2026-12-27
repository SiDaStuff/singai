# Data models and queries

- Confirm the database engine and dialect. Identify the grain of each table, primary and foreign keys, nullability, tenant scope and expected cardinality. Work through a small example before writing a complex query.
- Filter at the correct grain. Check joins for duplicated totals, ties, missing rows and time zone boundaries. Bind values as parameters. Choose indexes from actual filter, join and ordering patterns and verify with a query plan when available.
- For schema changes, plan compatibility across application versions, bounded backfills, locking behavior and rollback. Rehearse changes on disposable fixtures.
- Reconcile counts and totals against an independent calculation. Flag assumptions about production volumes and data distribution.
