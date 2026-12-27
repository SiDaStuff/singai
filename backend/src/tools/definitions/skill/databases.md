# Data models and queries

Confirm the database engine, version and dialect from the project. Read the schema and migrations before inferring relationships from column names. State what one row represents in each input and in the desired result. Write a tiny example with an expected answer that can be checked by hand.

## Establish the data contract

- Identify primary keys, foreign keys, uniqueness rules, optional relationships and expected row counts. If identifiers repeat across tenants, include tenant scope in relationships and queries. Use the trusted application context to constrain access.
- Choose types that preserve the original meaning. Keep codes with leading zeros distinct from numbers. Define currency, precision and rounding for amounts. Establish whether a timestamp represents an instant or local wall time and which calendar determines a reporting day.
- Express durable rules through appropriate constraints. Decide what should happen when a referenced row changes or disappears. Use a transaction when related updates must succeed together. For concurrent writers, test what happens when two requests try to reserve the last available item.

## Build the query in stages

Suppose an order has two item amounts of 10 and 20 and three payments of 5, 10 and 15. Joining both detail tables directly to the order produces six rows. Summing the joined values yields 90 in items and 60 in payments, although each true total is 30. Aggregate each detail table to one row per order first, then join those summaries using the full key. Distinct amounts would incorrectly merge two legitimate payments of the same size.

1. Select the eligible parent records and check the count. For time windows, use an inclusive start and exclusive end. Convert both boundaries from the intended reporting zone when stored timestamps use a different zone.
2. Add relationships one at a time. Compare row count and distinct parent count after each join. To keep orders without qualifying payments, apply payment filters within the child summary or join condition. Decide whether a missing amount means zero, unknown or inapplicable.
3. Define tie handling for rankings. For repeatable pages, add a unique tie breaker to the ordering and carry all ordering values into the cursor. Bind input values as parameters and map selectable column names to known expressions.

## Check performance and migration safety

Inspect the query plan with representative sizes and common and rare values. Look for repeated scans, large sorts and inaccurate row estimates. Choose indexes that match selective filters, join keys and ordering. Measure the read improvement against extra storage and write cost. Some plan analysis commands execute the statement, so inspect effects before running them.

For a schema change, rehearse on a disposable copy. Introduce compatible fields, backfill in bounded resumable batches, verify counts and constraints, then switch readers. Account for writes during the transition. Keep a recovery path until old application versions have retired. Reconcile totals with an independent calculation and include empty groups, repeated values and boundary timestamps in the check.
