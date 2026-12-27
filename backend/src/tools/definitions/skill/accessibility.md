# Accessibility review

Choose a complete task, such as rescheduling an appointment. Record the starting page, device, input method and successful outcome. Include an invalid choice, a correction and a cancellation. A calendar can pass a scan while leaving a keyboard user unable to select a date.

## Follow focus through the task

1. Set the pointer aside. Navigate forward with Tab and backward with Shift+Tab. Check that focus follows the reading order, remains visible around sticky headers and reaches actions that normally appear on hover. Offer a way past repeated navigation on long pages.
2. Use Enter to follow a link and try both Enter and Space on a button. Check arrow navigation within grouped widgets such as radio buttons. Give drag operations an alternative, such as move up and move down buttons. Avoid custom key bindings that interfere with text editing.
3. Open the date picker. If it is modal, move focus inside, keep background controls inactive and provide an obvious way to close it. Verify that Escape dismisses the picker and focus returns to its trigger. If the trigger disappeared, move focus to the next logical action.
4. Simulate a date becoming unavailable after selection, then submit. Preserve the other fields, explain what went wrong in text and associate the message with the date control. For several errors, offer a summary with links to the affected fields. Repeat until a valid choice reaches confirmation.

## Inspect what assistive technology receives

- Check the page language, heading hierarchy, landmarks and reading order. Use native controls and explicit labels. Ensure the accessible name includes the visible label so speech users can call it by name. Give repeated icon buttons enough context to distinguish their targets.
- Inspect each control’s role, name, value and state before and after interaction. A day button named “12” needs month and year context. Expose today, the selected date and unavailable dates distinctly. Keep programmatic state synchronized with visual changes.
- Announce meaningful updates without stealing focus. For streaming output, signal progress and completion once and let the reader explore the text at their own pace. Test for duplicate announcements when an error also receives focus.
- Describe informative images in terms of their purpose. Mark decorative images accordingly. Supply captions for essential speech and sounds, and text equivalents for diagrams that explain a process.

## Change the viewing conditions

Try a narrow viewport, enlarged text, browser zoom, high contrast and reduced motion. Look for clipped fields, overlapping controls and instructions conveyed only by animation or color. Measure contrast on the rendered background in each state. Check that nearby touch targets can be activated independently and that the on-screen keyboard leaves a route to submit.

## Report barriers in order of impact

Lead with blocked tasks. For each finding give the exact interaction, observed result, effect, repair and retest. For example, closing the picker sends focus to the page header, forcing a repeat traversal. Restore focus to the button that opened the picker and check both dismissal and selection. List the browser and assistive technology actually used. Separate automated results, code inspection and hands-on tests, and flag untested combinations.
