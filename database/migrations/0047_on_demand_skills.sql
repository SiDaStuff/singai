PRAGMA user_version = 47;
UPDATE tools SET description = 'Load a built-in guide only when the model requests it through the skill tool.'
WHERE tool_id = 'skill' AND description = 'Load relevant built-in guides automatically or on request to improve work on specialized tasks.';
