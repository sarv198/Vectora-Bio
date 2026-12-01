"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useRef } from "react";

import { AnalysisPage, ChoiceField, countOptions } from "@/components/AnalysisPage";
import { CompoundPicker } from "@/components/CompoundPicker";
import { TargetResults } from "@/components/TargetResults";
import { Checkbox, Field, LoadingState } from "@/components/ui";
import { api } from "@/lib/api";
import { PRESETS } from "@/lib/presets";
import { useApiMutation } from "@/lib/hooks";
import { readSession, useSessionState } from "@/lib/session";
import type { GeneticPerturbationType } from "@/lib/types";

type Reagents = "all" | GeneticPerturbationType;
const REAGENTS: { value: Reagents; label: string }[] = [
  { value: "all", label: "CRISPR and ORF" },
  { value: "crispr", label: "CRISPR knockouts only" },
  { value: "orf", label: "ORF overexpressions only" },
];

function TargetsView() {
  const router = useRouter();
  const params = useSearchParams();
  const linkedCompound = params.get("compound") ?? "";
  const [compoundId, setCompoundId] = useSessionState("targets.query", linkedCompound);
  const [topK, setTopK] = useSessionState("targets.topK", PRESETS.targets.top_k[0]);
  const [reagents, setReagents] = useSessionState<Reagents>("targets.reagents", "all");
  const [useNeighbors, setUseNeighbors] = useSessionState("targets.useNeighbors", true);
  const prioritized = useApiMutation(api.prioritizeTargets, "targets.prioritized");
  const matched = useApiMutation(api.matchGenes, "targets.matched");


  const submit = (id = compoundId) => {
    if (!id) return;
    setCompoundId(id);
    router.replace(`/targets?compound=${encodeURIComponent(id)}`, { scroll: false });
    const shared = {
      compound_id: id,
      perturbation_types: reagents === "all" ? null : [reagents],
      use_absolute_similarity: true,
      top_k: topK,
    };
    void prioritized.run({ ...shared, neighbor_weight: useNeighbors ? 2 : 0, n_neighbors: 10 });
    void matched.run(shared);
  };

  const autoRan = useRef(false);
  useEffect(() => {
    if (linkedCompound && !autoRan.current) {
      autoRan.current = true;
      // Coming back to a result already on screen for this tab should not rerun it.
      if (readSession<{ query_id: string }>("targets.prioritized")?.query_id === linkedCompound) return;
      submit(linkedCompound);
    }
    // Run once for a compound linked via ?compound=.
  }, [linkedCompound]);

  return (
    <AnalysisPage
      title="Drug-to-gene matching"
      description="Rank genes whose knockout or overexpression changes cells the way a compound does."
      scoreLabel="Priority"
      candidateLabel="Gene"
      submitLabel="Match genes"
      loading={prioritized.loading || matched.loading}
      error={prioritized.error}
      response={prioritized.data}
      onSubmit={() => submit()}
      renderResults={(response) => (
        <TargetResults prioritized={response} matches={matched.data} matchesError={matched.error} />
      )}
      primary={
        <Field label="Query compound">
          <CompoundPicker value={compoundId} onChange={setCompoundId} />
        </Field>
      }
      parameters={
        <>
          <ChoiceField label="Genes to show" value={topK} options={countOptions(PRESETS.targets.top_k)} onChange={setTopK} />
          <ChoiceField label="Reagent types" value={reagents} options={REAGENTS} onChange={setReagents} />
          <div className="pt-6">
            <Checkbox
              label="Use similar compounds' known targets"
              hint="Off = phenotype only, best for novel chemistry."
              checked={useNeighbors}
              onChange={(e) => setUseNeighbors(e.target.checked)}
            />
          </div>
        </>
      }
      method={
        <>
          <p>
            <strong className="font-medium text-ink">Matching.</strong> The compound&apos;s profile is compared with every
            CRISPR and ORF profile. Each cosine is placed among all compound-to-reagent pairs, giving a percentile.
          </p>
          <p>
            <strong className="font-medium text-ink">Prioritisation.</strong> Per gene, the best reagent&apos;s match
            percentile is combined with the share of the most similar compounds annotated to act on that gene:
            priority = (phenotype + w x similar-compound share) / (1 + w).
          </p>
          <p>
            The query&apos;s own annotated targets never enter the score; they are only marked so you can see where they
            rank. A matching gene may act upstream, downstream or in parallel to the true target.
          </p>
        </>
      }
    />
  );
}

export default function TargetsPage() {
  return (
    <Suspense fallback={<LoadingState />}>
      <TargetsView />
    </Suspense>
  );
}
