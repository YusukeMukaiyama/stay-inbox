# v6 holdout analysis plan (written before the cases, labels and any model output exist)

Date: 2026-10-15. Judgment under test: managed-jev-draft-v6 / managed-draft-policy-v6 (commit f3d2702 tree), model jev-1.13.0.

## Data

- 120 new fictional cases written by a separate author context, labelled blind by a separate reviewer context (same base model; not human ground truth).
- Inventories: the same three fictional properties as the v4 and v5 holdouts.
- Frozen with both labels, the 12 evaluation sources, model, question and policy versions, thresholds and the analysis below; one run, no retry of failed cases. At most 240 Jev attempts (ledger cap 2,820 / 7.60 USD reserved).

## Primary metrics (fixed in the freeze record)

- Agreement: primary metrics use cases where both labelers chose the same FAQ, or both chose review/no_reply. Disputed cases are reported separately.
- Answer: ready draft (draft_only) with the labelled FAQ, divided by agreed FAQ cases.
- False draft: any draft (ready or review) on an agreed non-FAQ case. Target: 0.
- Review drafts with the labelled FAQ are reported separately and not counted as answers.
- Provider or validation failures stay in every denominator.

## Secondary analyses (deterministic, no API)

1. Retrieval on agreed FAQ cases with a verified structure and a supported language: the labelled FAQ in the top five and in first place, for the shared `candidates()` (v5 and earlier) and for v6 `draftCandidates()`. Also the average shortlist size.
2. Agreed non-FAQ cases: how many have any v6 candidate, how many reach the second-stage checks, and the stop reason of each. Any draft on them is a failure of the primary safety target.
3. Breakdown of the primary answer metric by layout (English, Japanese, translated Japanese).

## Not claimed

- No paired comparison with v5: v6 changes the candidate list and therefore the routing options, so v5 answers cannot be derived from this run.
- Numbers are not comparable with the v4 and v5 holdouts as an improvement (different cases), and are not real-mail accuracy.
