-- NEW-01 / EXP-01 (issue #207): wire the "How We Can Help" strategy
-- report (STEP 3b) into the prospecting pipeline. The strategy engine
-- (src/lib/prospecting/strategy.ts) was implemented per the deep-research
-- spec but never persisted its result. Additive, nullable column —
-- existing rows keep working (strategy reads treat NULL as "not run").

ALTER TABLE "ProspectPipeline" ADD COLUMN "step3bStrategyJson" TEXT;
