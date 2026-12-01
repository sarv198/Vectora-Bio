"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useRef } from "react";

import { AnalysisPage, ChoiceField, countOptions } from "@/components/AnalysisPage";
import { CompoundPicker } from "@/components/CompoundPicker";
import { SimilarityResults } from "@/components/SimilarityResults";
import { Checkbox, Field, LoadingState } from "@/components/ui";
import { api } from "@/lib/api";
import { PRESETS } from "@/lib/presets";
import { useApiMutation } from "@/lib/hooks";
import { readSession, useSessionState } from "@/lib/session";

function SimilarityView() {
  const router = useRouter();
  const params = useSearchParams();
  const linkedCompound = params.get("compound") ?? "";
  const [compoundId, setCompoundId] = useSessionState("similarity.query", linkedCompound);
  const [topK, setTopK] = useSessionState("similarity.topK", PRESETS.similarity.top_k[0]);
  const [annotatedOnly, setAnnotatedOnly] = useSessionState("similarity.annotatedOnly", false);
  const { data, error, loading, run } = useApiMutation(api.similarCompounds, "similarity.result");

  const submit = (id = compoundId) => {
    if (!id) return;
    setCompoundId(id);
    router.replace(`/similarity?compound=${encodeURIComponent(id)}`, { scroll: false });
    run({ compound_id: id, top_k: topK, annotated_only: annotatedOnly });
  };

  // Arriving from a compound page (?compound=...) runs the search straight away.
  const autoRan = useRef(false);
  useEffect(() => {
    if (linkedCompound && !autoRan.current) {
      autoRan.current = true;
      // Coming back to a result already on screen for this tab should not rerun it.
      if (readSession<{ query_id: string }>("similarity.result")?.query_id === linkedCompound) return;
      submit(linkedCompound);
    }
    // Run once for the linked compound only.
  }, [linkedCompound]);

  return (
    <AnalysisPage
      title="Compound similarity"
      description="Find compounds that change cells the way a query compound does."
      scoreLabel="Cosine similarity"
      candidateLabel="Compound"
      submitLabel="Find similar"
      loading={loading}
      error={error}
      response={data}
      onSubmit={() => submit()}
      renderResults={(response) => <SimilarityResults response={response} />}
      primary={
        <Field label="Query compound">
          <CompoundPicker value={compoundId} onChange={setCompoundId} />
        </Field>
      }
      parameters={
        <>
          <ChoiceField label="Results to show" value={topK} options={countOptions(PRESETS.similarity.top_k)} onChange={setTopK} />
          <div className="pt-6">
            <Checkbox
              label="Only compounds with a known MoA"
              checked={annotatedOnly}
              onChange={(e) => setAnnotatedOnly(e.target.checked)}
            />
          </div>
        </>
      }
      method={
        <>
          <p>
            Each compound is the median of its replicate wells, normalised to DMSO controls on the same plate. Candidates
            are ranked by cosine similarity to the query; the query itself is excluded.
          </p>
          <p>
            The percentile places each score among all compound pairs in the same cell line and timepoint, so &ldquo;top
            1%&rdquo; means only 1% of random pairs are this similar. Annotations come from imported metadata and never
            affect the score. Similar cells suggest, but do not prove, a shared mechanism.
          </p>
        </>
      }
    />
  );
}

export default function SimilarityPage() {
  return (
    <Suspense fallback={<LoadingState />}>
      <SimilarityView />
    </Suspense>
  );
}
