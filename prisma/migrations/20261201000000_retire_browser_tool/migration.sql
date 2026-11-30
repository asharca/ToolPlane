-- The headless optional `browser` tool is retired; the desktop image provides `desktop_browser`.
UPDATE "Agent" SET "optionalBuiltinTools" = array_remove("optionalBuiltinTools", 'browser') WHERE 'browser' = ANY("optionalBuiltinTools");
