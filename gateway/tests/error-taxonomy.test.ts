import { describe, expect, test } from "bun:test";
import { ToolError, errorResult, fail } from "../src/tools/types.ts";

type StructuredError = {
  code: string;
  retryable: boolean;
  outcome?: string;
  details?: Record<string, unknown>;
};

function classify(error: unknown): StructuredError {
  return (errorResult(error).structured as { error: StructuredError }).error;
}

describe("error taxonomy", () => {
  test("ambiguous writes are not retryable and marked unknown", () => {
    const error = classify(new ToolError("write status is unknown", "write_outcome_unknown"));
    expect(error.code).toBe("write_outcome_unknown");
    expect(error.retryable).toBe(false);
    expect(error.outcome).toBe("unknown");
  });

  test("precondition failures are not applied", () => {
    expect(classify(new ToolError("version changed", "version_mismatch")).outcome).toBe("not_applied");
    expect(classify(new ToolError("already claimed", "idempotency_conflict")).outcome).toBe("not_applied");
  });

  test("transient failures permit read-only retry, not automatic mutation replay", () => {
    const timeout = new ToolError("timed out", "timeout");
    expect(classify(timeout).retryable).toBe(false);
    expect(classify(new ToolError("busy", "resource_busy")).retryable).toBe(false);
    const read = (errorResult(timeout, true).structured as {error: StructuredError}).error;
    expect(read.retryable).toBe(true);
    expect((classify(timeout) as StructuredError & {transient: boolean}).transient).toBe(true);
  });

  test("upload and interactive-input ambiguity is marked unknown", () => {
    expect(classify(new ToolError("upload unknown", "upload_outcome_unknown")).outcome).toBe("unknown");
    expect(classify(new ToolError("input unknown", "input_outcome_unknown")).outcome).toBe("unknown");
  });

  test("hand-built fail() errors use the same retryable classification", () => {
    const limited = fail("slow down", "rate_limited").structured as { error: StructuredError };
    expect(limited.error.retryable).toBe(true);
    const denied = fail("no", "forbidden").structured as { error: StructuredError };
    expect(denied.error.retryable).toBe(false);
  });

  test("validation failures are not retryable and stay unclassified", () => {
    const error = classify(new ToolError("bad request", "invalid_arguments"));
    expect(error.retryable).toBe(false);
    expect(error.outcome).toBeUndefined();
  });

  test("the historical text rendering is preserved", () => {
    expect(errorResult(new ToolError("write status is unknown", "write_outcome_unknown")).text)
      .toBe("write_outcome_unknown: write status is unknown");
  });
});
