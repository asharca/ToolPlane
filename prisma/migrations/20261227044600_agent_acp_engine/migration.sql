ALTER TABLE "Agent" ADD COLUMN "acpEngine" TEXT,
  ADD CONSTRAINT "Agent_acpEngine_check" CHECK (
    "acpEngine" IS NULL OR (
      "runtimeKind" = 'pi-sdk' AND
      "acpEngine" IN ('omp', 'claude-code', 'codex', 'antigravity')
    )
  );

CREATE FUNCTION "prevent_agent_engine_change"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Agent execution engine is fixed at creation' USING ERRCODE = '23514';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "Agent_acpEngine_pin"
  BEFORE UPDATE OF "acpEngine" ON "Agent"
  FOR EACH ROW WHEN (OLD."acpEngine" IS DISTINCT FROM NEW."acpEngine")
  EXECUTE FUNCTION "prevent_agent_engine_change"();
