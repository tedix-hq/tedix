export const RUNNER_RPC_RECEIPTS_SOURCE = `// Bounded call-payload snapshot for tool-call receipts. Receipts are evidence,
// not transport: cap the serialized size so a large scrape/report can never
// bloat the artifact store, and mark truncation honestly instead of silently
// cutting JSON mid-token. Truncation is STRUCTURE-PRESERVING: long strings
// inside the payload are clipped individually so readers (audit surfaces, the
// dashboard AI pane) can still reach fields like text or assistant.content
// on an oversized payload.
const EVIDENCE_VALUE_BUDGET = 8_192;
const EVIDENCE_STRING_CAP = 2_048;
const EVIDENCE_ARRAY_CAP = 50;
const EVIDENCE_DEPTH_CAP = 6;

function clipEvidenceStrings(value, depth) {
  if (typeof value === "string") {
    return value.length > EVIDENCE_STRING_CAP
      ? sliceWorkflowString(value, 0, EVIDENCE_STRING_CAP) + "…[truncated]"
      : value;
  }
  if (value == null || typeof value !== "object") return value;
  if (depth >= EVIDENCE_DEPTH_CAP) return "[nested]";
  if (Array.isArray(value)) {
    const clipped = value
      .slice(0, EVIDENCE_ARRAY_CAP)
      .map((v) => clipEvidenceStrings(v, depth + 1));
    if (value.length > EVIDENCE_ARRAY_CAP) {
      clipped.push("…[+" + (value.length - EVIDENCE_ARRAY_CAP) + " more]");
    }
    return clipped;
  }
  const out = {};
  for (const key of Object.keys(value)) {
    out[key] = clipEvidenceStrings(value[key], depth + 1);
  }
  return out;
}

function boundedEvidenceValue(value) {
  let text;
  try {
    text = stringifyWorkflowJson(value);
  } catch {
    text = workflowString(value);
  }
  if (typeof text !== "string") return { truncated: false, value: null };
  if (text.length <= EVIDENCE_VALUE_BUDGET) {
    return { truncated: false, value };
  }
  // Oversized: clip long strings in place so the payload SHAPE survives.
  try {
    const clipped = clipEvidenceStrings(value, 0);
    const clippedText = stringifyWorkflowJson(clipped);
    if (
      typeof clippedText === "string" &&
      clippedText.length <= EVIDENCE_VALUE_BUDGET * 4
    ) {
      return { truncated: true, sizeBytes: text.length, value: clipped };
    }
  } catch {
    // fall through to the flat preview
  }
  return {
    truncated: true,
    sizeBytes: text.length,
    preview: sliceWorkflowString(text, 0, EVIDENCE_VALUE_BUDGET),
  };
}

function redactedMcpEvidence() {
  return { redacted: true, reason: "workflow_step_sensitive_output" };
}

function redactedErrorSnapshot() {
  return {
    name: "SensitiveWorkflowStepError",
    message: "Sensitive workflow step error redacted",
    code: "WORKFLOW_SENSITIVE_ERROR_REDACTED",
    redacted: true,
  };
}
`;
