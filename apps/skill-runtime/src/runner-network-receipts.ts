export const RUNNER_NETWORK_RECEIPTS_SOURCE = `async function recordWorkflowNetworkCall(env, runContext, active, request, invoke) {
  const ordinal = (active.nextNetworkOrdinal || 0) + 1;
  active.nextNetworkOrdinal = ordinal;
  const path = "epochs/" + runContext.executionEpoch + "/steps/"
    + active.stepPathSegment + "/" + (active.nativeStepCount || active.stepCount)
    + "/attempts/" + active.attempt + "/network/" + active.phase + "/" + ordinal + ".json";
  const startedAt = workflowIsoNow();
  const t0 = workflowNowMs();
  const started = {
    schemaVersion: 1,
    kind: "workflow_network_call",
    executionEpoch: runContext.executionEpoch,
    step: { name: active.stepName, count: active.stepCount },
    attempt: active.attempt,
    phase: active.phase,
    ordinal,
    method: request.method,
    host: workflowRequestHost(request),
    status: "started",
    startedAt,
    httpStatus: null,
  };
  await persistArtifact(env, { path, value: started, outcome: "pending", attempt: active.attempt });
  let httpStatus = null;
  let response;
  try {
    response = await invoke((value) => { httpStatus = value.status; });
  } catch (error) {
    await persistArtifact(env, {
      path,
      value: { ...started, status: "failed", httpStatus, completedAt: workflowIsoNow(), durationMs: workflowNowMs() - t0 },
      outcome: "failure",
      attempt: active.attempt,
    });
    throw error;
  }
  const success = httpStatus >= 200 && httpStatus < 400;
  await persistArtifact(env, {
    path,
    value: { ...started, status: success ? "succeeded" : "failed", httpStatus, completedAt: workflowIsoNow(), durationMs: workflowNowMs() - t0 },
    outcome: success ? "success" : "failure",
    attempt: active.attempt,
  });
  return response;
}
`;
