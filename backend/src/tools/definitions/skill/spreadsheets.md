# Spreadsheet construction

- Separate editable assumptions, source data, calculations and outputs. Label units, currency, scenario and effective dates. Give each record one row and each field one consistent type. Keep identifiers with leading zeros as text.
- Use formulas for derived values and reference assumption cells. Check absolute and relative references by filling across a boundary. Preserve blank values where zero would change meaning. Avoid hiding unexpected errors with blanket fallbacks.
- Format for scanning with clear headers, appropriate precision, frozen headings and restrained emphasis. Provide filters for long data tables.
- Recalculate when supported, inspect formula errors, check subtotals against source totals and vary a key input to confirm dependent outputs update.
