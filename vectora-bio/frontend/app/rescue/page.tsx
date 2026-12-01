"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useRef } from "react";

import { AnalysisPage, ChoiceField, countOptions } from "@/components/AnalysisPage";
import { PerturbationPicker } from "@/components/PerturbationPicker";
import { RescueResults } from "@/components/RescueResults";
import { Checkbox, Field, LoadingState } from "@/components/ui";
import { api } from "@/lib/api";
import { PRESETS } from "@/lib/presets";
import { useApiMutation } from "@/lib/hooks";
import { readSession, useSessionState } from "@/lib/session";

function RescueView() {
  const router = useRouter();
  const params = useSearchParams();
  const linked = params.get("perturbation") ?? "";
  const [perturbationId, setPerturbationId] = useSessionState("rescue.query", linked);
  const [topK, setTopK] = useSessionState("rescue.topK", PRESETS.rescue.top_k[0]);
  const [excludeStress, setExcludeStress] = useSessionState("rescue.excludeStress", false);
  const { data, error, loading, run } = useApiMutation(api.searchRescue, "rescue.result");

  const submit = (id = perturbationId) => {
    if (!id) return;
    setPerturbationId(id);
    router.replace(`/rescue?perturbation=${encodeURIComponent(id)}`, { scroll: false });
    void run({
      perturbation_id: id,
      subtract_matched_controls: true,
      exclude_weak_responses: true,
      min_response_percentile: 0.95,
      exclude_stress_like: excludeStress,
      top_k: topK,
    });
  };

  const autoRan = useRef(false);
  useEffect(() => {
    if (linked && !autoRan.current) {
      autoRan.current = true;
      // Coming back to a result already on screen for this tab should not rerun it.
      if (readSession<{ query_id: string }>("rescue.result")?.query_id === linked) return;
      submit(linked);
    }
    // Run once for a perturbation linked via ?perturbation=.
  }, [linked]);

  return (
    <AnalysisPage
      title="Phenotypic rescue"
      description="Find compounds that push cells the opposite way to a gene knockout or overexpression."
      scoreLabel="Reversal score"
      candidateLabel="Compound"
      submitLabel="Find rescue candidates"
      loading={loading}
      error={error}
      response={data}
      onSubmit={() => submit()}
      renderResults={(response) => <RescueResults response={response} />}
      primary={
        <Field label="Genetic perturbation">
          <PerturbationPicker value={perturbationId} onChange={setPerturbationId} />
        </Field>
      }
      parameters={
        <>
          <ChoiceField label="Results to show" value={topK} options={countOptions(PRESETS.rescue.top_k)} onChange={setTopK} />
          <div className="pt-6">
            <Checkbox
              label="Exclude cell-loss and stress-like compounds"
              checked={excludeStress}
              onChange={(e) => setExcludeStress(e.target.checked)}
            />
          </div>
        </>
      }
      method={
        <>
          <p>
            Signature = perturbation profile minus matched controls (same cell line, timepoint and reagent type).
            Compound profiles are control-subtracted the same way. Reversal score = minus the cosine between them: 1 is
            exact opposition, 0 unrelated, -1 mimicry.
          </p>
          <p>
            <strong className="font-medium text-ink">Weak responses</strong> are compounds no stronger than the median of
            4 random DMSO wells. <strong className="font-medium text-ink">Cell loss</strong> uses neighbour and density
            features as a toxicity proxy, since the pilot has no direct cell counts.{" "}
            <strong className="font-medium text-ink">Generic response</strong> marks profiles that resemble many
            unrelated compounds.
          </p>
          <p>
            These are computational candidates: an opposing profile can come from an unrelated mechanism and must be
            confirmed experimentally.
          </p>
        </>
      }
    />
  );
}

export default function RescuePage() {
  return (
    <Suspense fallback={<LoadingState />}>
      <RescueView />
    </Suspense>
  );
}
