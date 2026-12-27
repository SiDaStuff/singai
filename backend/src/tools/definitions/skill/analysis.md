# Data analysis

## Define the quantity before opening a chart

Turn the question into a decision the reader could make. “Should we change onboarding?” might require the share of new accounts completing setup within seven days. Define the event that starts the clock, the event that counts as success, the eligible population and the comparison period. Record whether a row represents an account, a person or an event. Specify how to treat repeated attempts and accounts too new to have a full week of observation.

Read the data dictionary and inspect a few records from each source. Trace one familiar case from raw record to reported metric. Confirm time zones, date boundaries, currencies, units, category labels and any changes in how events were collected. Keep the raw inputs intact and preserve the filters or queries needed to repeat the work.

## Find errors before interpreting patterns

- Count rows and distinct keys. Investigate duplicates by checking whether they represent retries, valid repeat visits or multiple versions of one record. Use an explicit rule for picking a version.
- Profile missing values by period and group. A blank in a field introduced last month carries different information from a zero. Report how many observations each exclusion removes.
- State the expected relationship between tables. Joining purchases to line items can repeat the purchase total once per product. Aggregate items to the purchase level first when estimating revenue per order. Reconcile counts, unmatched keys and monetary totals after the join.
- Examine ranges, quantiles and unusual observations against source records. For a skewed wait time, show both the typical wait and a high percentile that captures bad experiences. Record the effect of removing any suspect value.

## Test the comparison

Start with counts alongside rates. If 80 of 400 accounts finish setup in April and 99 of 450 in May, completion rises from 20% to 22%. That is a two percentage point increase, or 10% relative to April. A count of 19 additional completions alone hides the larger pool of accounts.

Check whether the mix of acquisition channels changed. Compare within each channel, then apply the same channel weights to both months to isolate the effect of the mix. Repeat with a neighboring time window. If the conclusion reverses, explain which population each estimate describes and which fits the decision.

For inference, identify the independent observation units and choose an uncertainty estimate appropriate to the sampling design. Repeated events from one customer may be correlated. Distinguish the size of a useful improvement from the precision of the estimate. Consider seasonality, simultaneous changes and selection effects before attributing a difference to a product change.

## Make the result auditable

Recompute the headline value from a separate aggregation or a small hand-checked sample. Lead with the finding, magnitude and decision implication. Give the period, sample size, key assumption and the most consequential limitation. Name one additional measurement or comparison that could resolve it.
