# Product definition and prioritization

## Describe the problem in observable terms

Name the person affected, what triggers the task, how they handle it today and where they lose time, confidence or access. Identify the outcome they would recognize as a success. A request for a new button is a useful starting point. Look for the underlying task before committing to a particular interface.

Separate evidence from hypotheses. Note where each observation came from, which users it covers and how recent it is. A support ticket can reveal a failure mode. Estimating its frequency requires a count of affected users and an appropriate population for comparison. When evidence is thin, propose the smallest check that could change the decision, such as observing a user complete the existing flow or reviewing failed attempts by device type.

## Compare choices on equal terms

Include the current experience as a baseline. For each option, estimate how many people it reaches, how much their outcome improves, what it costs to build and maintain, and which risks remain. Record confidence and important dependencies alongside each estimate. If the ranking depends on an uncertain assumption, explain what would reverse it. Make a recommendation and identify what can wait.

Imagine people abandoning a long application when they need to look up a document. Shortening the form, listing required documents in advance and saving drafts address different causes. If users routinely need a second session, a saved draft may help. If most abandonments occur at an unclear question, improving its wording could be the better first test.

## Define a complete first release

Walk through entry, first use, the main action, confirmation and return visits. Specify who can use the feature, what happens to existing records and how someone recovers from an interruption. Include empty, loading, offline and error states where relevant. State which related capabilities are outside this release.

For a draft feature limited to signed-in applicants, write acceptance criteria someone can demonstrate.

- After a successful save, the applicant sees the save time. Reopening the application restores the saved fields.
- If saving fails, the entered values remain available for retry. The screen identifies which changes are still unsaved.
- Another applicant signing in on the same device cannot see the previous person’s draft.
- Submitting the completed application removes the draft from the list and displays a confirmation.

## Decide how to learn from release

Define the primary outcome, eligible population, observation period and comparison. For the example, measure the share of applicants who submit within seven days of starting. Count each applicant once and allow the full seven days before evaluating a group. Track duplicate submissions and reports of lost work as guardrails. Check that measurement avoids collecting private form contents.

Agree on criteria for expanding, revising or stopping the rollout before results arrive. Identify who monitors failures and how to disable the feature while protecting saved data. Close with the decision the evidence will inform and any uncertainty that still matters.
