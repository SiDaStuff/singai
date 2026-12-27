# Spreadsheet construction

Establish who will update the workbook, what decision it supports and which application will open it. Identify the requested outputs, reporting period, units, currency and scenario. For an existing file, inspect sheet names, formulas, named ranges, tables, validation, hidden dependencies, charts and protection before editing. Preserve working links and features the user relies on. Keep a recoverable original when converting formats.

## Organize the data flow

- Keep source rows, editable assumptions, calculations and reported outputs easy to distinguish. A small tracker can use labeled sections on one sheet. A recurring report benefits from separate input, calculation and summary sheets with clear references between them.
- Use one header row, one record per row and one consistent type per column. Give each record a stable identifier. Store codes such as 00123 as text and quantities as numbers. Check ambiguous dates against the source locale. Keep units in headings or number formats so arithmetic stays reliable.
- Record the source, effective date and refresh instructions near the inputs. Check imported row counts, duplicate keys and blank required fields. Use validation lists or ranges for fields with a limited set of valid choices. Keep examples distinct from actual records.

## Build formulas that survive edits

Suppose a quote has quantity in column B, unit price in C and a shared discount in F2. For complete numeric rows, enter `=B5*C5*(1-$F$2)` in D5. Fill down and inspect D6 and the final row. The quantity and price should move with the record while the discount stays fixed. With quantity 3, unit price 20 and a 10% discount, the expected amount is 54. A change to 15% should produce 51.

Decide what a blank means before calculating. An unquoted price may need an empty result and a visible warning, while a confirmed zero price is valid. Check missing lookup keys separately from duplicate matches. Avoid broad error handlers that turn broken references into plausible totals. Document whether rounding occurs per line or after aggregation. Use a growing table or suitable dynamic range if new rows should join the calculation automatically.

## Make routine use straightforward

Distinguish editable cells with both labels and consistent formatting. Freeze headings, add filters, size columns for real values and align comparable numbers. Keep merged cells outside sortable data. Label totals that change when rows are filtered. For print, inspect page breaks, repeated headers and the final columns. For CSV delivery, confirm delimiter, quoting and encoding, and explain which workbook features the flat file cannot retain.

## Audit before delivery

Recalculate in a compatible application where possible. Check formula errors, unexpected constants, broken references and totals against an independent sum. Append a temporary record, change an assumption and test an empty or zero case. Confirm that summaries, charts and refreshed pivots respond correctly. Restore the intended inputs, save and reopen the actual export. Report which calculations were evaluated and any results that still depend on a refresh or unsupported feature.
