export type VisualSideEffect =
  | "read_only"
  | "session_lifecycle"
  | "temporary_output"
  | "durable_artifact"
  | "semantic_interaction"
  | "browser_navigation"
  | "irreversible";

export interface OperationClassification {
  side_effect: VisualSideEffect;
  mutates_application: boolean;
  creates_durable_evidence: boolean;
  workflow_composable: boolean;
  retry_after_unknown: false | "idempotency_key";
}

const CLASSIFICATIONS: Record<VisualSideEffect, OperationClassification> = {
  read_only: {
    side_effect: "read_only",
    mutates_application: false,
    creates_durable_evidence: false,
    workflow_composable: true,
    retry_after_unknown: "idempotency_key",
  },
  session_lifecycle: {
    side_effect: "session_lifecycle",
    mutates_application: false,
    creates_durable_evidence: true,
    workflow_composable: false,
    retry_after_unknown: false,
  },
  temporary_output: {
    side_effect: "temporary_output",
    mutates_application: false,
    creates_durable_evidence: false,
    workflow_composable: true,
    retry_after_unknown: "idempotency_key",
  },
  durable_artifact: {
    side_effect: "durable_artifact",
    mutates_application: false,
    creates_durable_evidence: true,
    workflow_composable: true,
    retry_after_unknown: "idempotency_key",
  },
  semantic_interaction: {
    side_effect: "semantic_interaction",
    mutates_application: true,
    creates_durable_evidence: true,
    workflow_composable: false,
    retry_after_unknown: false,
  },
  browser_navigation: {
    side_effect: "browser_navigation",
    mutates_application: true,
    creates_durable_evidence: false,
    workflow_composable: false,
    retry_after_unknown: false,
  },
  irreversible: {
    side_effect: "irreversible",
    mutates_application: true,
    creates_durable_evidence: true,
    workflow_composable: false,
    retry_after_unknown: false,
  },
};

export function classifyVisualOperation(effect: VisualSideEffect): OperationClassification {
  return { ...CLASSIFICATIONS[effect] };
}

export const VISUAL_SIDE_EFFECTS = Object.keys(CLASSIFICATIONS) as VisualSideEffect[];
