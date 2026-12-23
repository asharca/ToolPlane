"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/motion/button";
import { DeleteButton } from "@/components/motion/delete-button";
import {
  EvalResults,
  type EvalCellResult,
  type EvalTestCase,
} from "@/components/motion/eval-results";
import { FormCheckbox } from "@/components/ui/FormCheckbox";
import { FormSelect } from "@/components/ui/FormSelect";
import { notify } from "../Toaster";
import type {
  EvaluationDto,
  EvolutionCaseDto,
  ProposalDto,
} from "@/lib/agents/evolution/contracts";
import {
  Empty,
  Failure,
  Field,
  inputClass,
  RecordCard,
  Section,
  type EvolutionFormat,
  type Mutation,
} from "./evolution-ui";

type Criterion = NonNullable<EvolutionCaseDto["criterion"]>;

export function EvolutionEvaluations({
  cases,
  proposals,
  evaluations,
  busy,
  canReview,
  canExecute,
  mutate,
  format,
}: {
  cases: EvolutionCaseDto[];
  proposals: ProposalDto[];
  evaluations: EvaluationDto[];
  busy: boolean;
  canReview: boolean;
  canExecute: boolean;
  mutate: Mutation;
  format: EvolutionFormat;
}) {
  const t = useTranslations("console.evolution");
  const common = useTranslations("common");
  const [editing, setEditing] = useState<EvolutionCaseDto | null>(null);
  const [name, setName] = useState("");
  const [input, setInput] = useState("");
  const [expected, setExpected] = useState("");
  const [criterion, setCriterion] = useState<Criterion>("contains");
  const [proposalId, setProposalId] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [recordedTools, setRecordedTools] = useState("[]");
  const [requiredTools, setRequiredTools] = useState("");
  const candidates = proposals.filter(
    (item) => item.status === "approved" && item.candidateRevisionId,
  );
  function resetCase() {
    setEditing(null);
    setName("");
    setInput("");
    setExpected("");
    setCriterion("contains");
    setRecordedTools("[]");
    setRequiredTools("");
  }
  async function saveCase() {
    let recordings: unknown;
    try {
      recordings = JSON.parse(recordedTools);
      if (!Array.isArray(recordings)) throw new Error("INVALID_REQUEST");
    } catch {
      notify(t("recordingJsonInvalid"), { severity: "error" });
      return;
    }
    if (
      await mutate("cases", editing ? "PATCH" : "POST", {
        ...(editing ? { id: editing.id } : {}),
        name,
        input,
        expected,
        criterion,
        recordedTools: recordings,
        requiredTools: requiredTools
          .split("\n")
          .map((tool) => tool.trim())
          .filter(Boolean),
      })
    )
      resetCase();
  }
  const selectedCaseIds = selected.filter((id) =>
    cases.some((item) => item.id === id),
  );
  return (
    <div className="space-y-8">
      <Section title={t("runTitle")}>
        {candidates.length ? (
          <>
            <Field label={t("candidate")}>
              <FormSelect
                label={t("candidate")}
                value={proposalId}
                onValueChange={setProposalId}
                options={[
                  { value: "", label: t("chooseCandidate") },
                  ...candidates.map((item) => ({
                    value: item.id,
                    label: `${format.version(item.candidateRevisionId)} · ${item.title}`,
                  })),
                ]}
              />
            </Field>
            <div className="flex flex-wrap items-center gap-3">
              <Button
                type="button"
                disabled={
                  busy || !canExecute || !proposalId || !selectedCaseIds.length
                }
                onClick={() =>
                  void mutate("evaluations", "POST", {
                    proposalId,
                    caseIds: selectedCaseIds,
                  })
                }
              >
                {t("runEvaluation")}
              </Button>
              <span className="text-sm text-muted-foreground">
                {t("selectedCases", { count: selectedCaseIds.length })}
              </span>
            </div>
          </>
        ) : (
          <p className="text-sm text-muted-foreground">{t("noCandidate")}</p>
        )}
      </Section>
      <Section title={t("cases")}>
        <Empty count={cases.length} />
        {cases.map((item) => (
          <RecordCard
            key={item.id}
            title={item.name}
            meta={t(`criteria.${item.criterion ?? "exact"}`)}
          >
            <p className="whitespace-pre-wrap break-words text-sm">
              {item.input}
            </p>
            <details>
              <summary className="cursor-pointer text-sm">
                {t(`expected.${item.criterion ?? "exact"}`)}
              </summary>
              <pre className="whitespace-pre-wrap break-words text-xs">
                {item.expected}
              </pre>
            </details>
            {item.requiredTools?.length ? (
              <p className="break-words text-xs">
                {t("requiredTools")}: {item.requiredTools.join(", ")}
              </p>
            ) : null}
            <div className="flex flex-wrap items-center gap-2">
              <FormCheckbox
                disabled={busy || !canExecute}
                checked={selected.includes(item.id)}
                onCheckedChange={(checked) =>
                  setSelected((previous) =>
                    checked
                      ? [...previous, item.id]
                      : previous.filter((id) => id !== item.id),
                  )
                }
                label={t("selectCase")}
              />
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={busy || !canReview}
                onClick={() => {
                  setEditing(item);
                  setName(item.name);
                  setInput(item.input);
                  setExpected(item.expected);
                  setCriterion(item.criterion ?? "exact");
                  setRecordedTools(
                    JSON.stringify(item.recordedTools ?? [], null, 2),
                  );
                  setRequiredTools((item.requiredTools ?? []).join("\n"));
                }}
              >
                {t("edit")}
              </Button>
              <DeleteButton
                disabled={busy || !canReview}
                labels={{
                  delete: t("delete"),
                  cancel: t("cancel"),
                  confirm: t("confirmDelete"),
                  deleting: common("loading"),
                  deleted: t("delete"),
                }}
                onDelete={async () => {
                  const ok = await mutate(
                    `cases?id=${encodeURIComponent(item.id)}`,
                    "DELETE",
                  );
                  if (!ok) throw new Error("delete-failed");
                  setSelected((previous) =>
                    previous.filter((id) => id !== item.id),
                  );
                  if (editing?.id === item.id) resetCase();
                }}
                className="h-8"
              />
            </div>
          </RecordCard>
        ))}
      </Section>
      <Section title={editing ? t("edit") : t("newCase")}>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void saveCase();
          }}
        >
          <fieldset className="min-w-0 space-y-3" disabled={busy || !canReview}>
            <Field label={t("caseName")}>
              <input
                className={inputClass}
                required
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </Field>
            <Field label={t("caseInput")}>
              <textarea
                className={inputClass}
                required
                rows={3}
                value={input}
                onChange={(event) => setInput(event.target.value)}
              />
            </Field>
            <Field label={t("criterion")}>
              <FormSelect
                label={t("criterion")}
                value={criterion}
                onValueChange={(value) => setCriterion(value as Criterion)}
                options={(["contains", "exact", "rubric"] as const).map(
                  (value) => ({
                    value,
                    label: t(`criteria.${value}`),
                  }),
                )}
              />
            </Field>
            <Field label={t(`expected.${criterion}`)}>
              <textarea
                className={inputClass}
                required
                rows={3}
                value={expected}
                onChange={(event) => setExpected(event.target.value)}
              />
            </Field>
            <details className="space-y-3">
              <summary className="cursor-pointer text-sm font-medium">
                {t("toolSimulation")}
              </summary>
              <div className="mt-3 space-y-3">
                <Field label={t("requiredTools")}>
                  <textarea
                    className={inputClass}
                    rows={2}
                    value={requiredTools}
                    onChange={(event) => setRequiredTools(event.target.value)}
                  />
                </Field>
                <Field label={t("recordedTools")} help={t("recordedToolsHelp")}>
                  <textarea
                    className={`${inputClass} font-mono`}
                    rows={6}
                    value={recordedTools}
                    onChange={(event) => setRecordedTools(event.target.value)}
                    spellCheck={false}
                  />
                </Field>
              </div>
            </details>
            <div className="flex gap-2">
              <Button type="submit">
                {editing ? t("save") : t("addCase")}
              </Button>
              {editing ? (
                <Button type="button" variant="secondary" onClick={resetCase}>
                  {t("cancel")}
                </Button>
              ) : null}
            </div>
          </fieldset>
        </form>
      </Section>
      <Section title={t("results")}>
        <Empty count={evaluations.length} />
        {evaluations.map((evaluation) => {
          const proposalTitle =
            proposals.find((item) => item.id === evaluation.proposalId)
              ?.title ?? t("candidate");
          const byCase = new Map<string, EvaluationDto["results"]>();
          for (const result of evaluation.results) {
            const list = byCase.get(result.caseId) ?? [];
            list.push(result);
            byCase.set(result.caseId, list);
          }
          const toCell = (
            result: EvaluationDto["results"][number],
          ): EvalCellResult => {
            const score =
              typeof result.quality === "number" &&
              Number.isFinite(result.quality)
                ? Math.round(result.quality * 100)
                : 0;
            const outcome: EvalCellResult["outcome"] = result.failureCode
              ? "fail"
              : score >= 80
                ? "pass"
                : score >= 40
                  ? "partial"
                  : "fail";
            const noteParts = [
              `${t("score")}: ${format.score(result.quality)}`,
              `${t("costLabel")}: ${format.money(result.costMicros)}`,
              ...(result.judgeCostMicros && result.judgeCostMicros !== "0"
                ? [
                    t("judgeCost", {
                      value: format.money(result.judgeCostMicros),
                    }),
                  ]
                : []),
              t("tokens", {
                input: result.inputTokens,
                output: result.outputTokens,
              }),
            ];
            return {
              score,
              outcome,
              output: result.failureCode
                ? `${format.failure(result.failureCode)}${result.output ? `\n\n${result.output}` : ""}`
                : result.output || "—",
              graderNote: noteParts.join(" · "),
            };
          };
          const evalCases: EvalTestCase[] = Array.from(byCase.entries()).map(
            ([caseId, items]) => {
              const found = cases.find((item) => item.id === caseId);
              const resultsMap: Record<string, EvalCellResult> = {};
              for (const item of items) {
                resultsMap[item.variant] = toCell(item);
              }
              const base = resultsMap.baseline;
              const cand = resultsMap.candidate;
              const regression = Boolean(
                base &&
                  cand &&
                  ((base.outcome === "pass" && cand.outcome !== "pass") ||
                    cand.score < base.score),
              );
              return {
                id: caseId,
                title: found?.name ?? caseId,
                category: t(`criteria.${found?.criterion ?? "exact"}`),
                prompt: found?.input ?? caseId,
                regression,
                results: resultsMap,
              };
            },
          );
          const passRate = (variant: "baseline" | "candidate") => {
            const rows = evalCases
              .map((item) => item.results[variant])
              .filter(Boolean);
            if (!rows.length) return 0;
            return Math.round(
              (rows.filter((row) => row.outcome === "pass").length /
                rows.length) *
                100,
            );
          };
          const deltaVsBaseline = passRate("candidate") - passRate("baseline");
          const evalModels = [
            {
              id: "baseline",
              name: `${t("baseline")} ${format.version(evaluation.baselineRevisionId)}`,
              tier: t("baseline"),
              deltaVsLast: 0,
            },
            {
              id: "candidate",
              name: `${t("candidate")} ${format.version(evaluation.candidateRevisionId)}`,
              tier: t("candidate"),
              deltaVsLast: deltaVsBaseline,
            },
          ];
          const runMeta = [
            t(`status.${evaluation.status}`),
            evaluation.pareto ? t(`verdict.${evaluation.pareto}`) : null,
            format.date(evaluation.createdAt),
          ]
            .filter(Boolean)
            .join(" · ");

          return (
            <div key={evaluation.id} className="space-y-2">
              {evalCases.length ? (
                <EvalResults
                  suiteName={proposalTitle}
                  runLabel={runMeta}
                  models={evalModels}
                  cases={evalCases}
                  running={evaluation.status === "running"}
                  className="max-w-none"
                />
              ) : (
                <RecordCard
                  title={`${proposalTitle} · ${t(`status.${evaluation.status}`)}`}
                  meta={`${t("baseline")} ${format.version(evaluation.baselineRevisionId)} · ${t("candidate")} ${format.version(evaluation.candidateRevisionId)} · ${format.date(evaluation.createdAt)}`}
                >
                  {evaluation.pareto ? (
                    <p className="text-sm font-medium">
                      {t(`verdict.${evaluation.pareto}`)}
                    </p>
                  ) : null}
                </RecordCard>
              )}
              {evaluation.failureCode ? (
                <Failure text={format.failure(evaluation.failureCode)} />
              ) : null}
              {evaluation.excludedCapabilities?.length ? (
                <p className="text-xs text-muted-foreground">
                  {t("excludedCapabilities")}:{" "}
                  {evaluation.excludedCapabilities
                    .map((capability) =>
                      t.has(`excluded.${capability}`)
                        ? t(`excluded.${capability}`)
                        : capability,
                    )
                    .join("、")}
                </p>
              ) : null}
            </div>
          );
        })}
      </Section>
    </div>
  );
}
