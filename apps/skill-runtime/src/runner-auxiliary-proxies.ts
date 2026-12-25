export const RUNNER_AUXILIARY_PROXIES_SOURCE = `// env.EVIDENCE — the host-side grounding primitive.
//
// Same durable-step discipline as env.MCP: calls must run inside step.do (or a
// rollback), they are tracked so an unawaited call still fails its step, and the
// engine-owned step coordinates ride along so the platform can derive the MCP
// idempotency identity for the scrape.
//
// Nothing about the VERDICT crosses this boundary outbound. The tenant sends
// {url, quote} and {claims}; the platform sends back a label it computed and
// sealed itself. A workflow cannot author "verified: true", and cannot suppress
// a failing score — EVIDENCE.score() re-reads the sealed host-written records.
function buildEvidenceProxy(env, runContext) {
  const bridge = env.__EVIDENCE_BRIDGE__;
  const invoke = (method) => (args) => {
    if (!bridge || typeof bridge[method] !== "function") {
      return rejectWorkflowPromise(new NonRetryableError(
        "EVIDENCE_BRIDGE_MISSING: the platform grounding bridge is unavailable for this run",
        "EvidenceBridgeMissingError",
      ));
    }
    const active = workflowCallContext.getStore();
    if (!active || active.enabled !== true) {
      return rejectWorkflowPromise(new NonRetryableError(
        "EVIDENCE_OUTSIDE_STEP: env.EVIDENCE calls must run inside a step.do callback or rollback handler",
        "EvidenceOutsideStepError",
      ));
    }
    const operation = (async () => {
      active.unrecordedCall = true;
      const ordinal = active.nextOrdinal++;
      const workflow = {
        stepName: active.stepName,
        stepCount: active.stepCount,
        stepType: "do",
        attempt: active.attempt,
        phase: active.phase,
        ordinal,
      };
      try {
        // \`workflow\` is applied last: a tenant-supplied step context can never
        // shadow the engine's own coordinates.
        return await observeRpcCall(
          bridge[method]({ ...(args == null ? {} : args), workflow }),
          "evidence." + method,
        );
      } catch (error) {
        throw normalizeBridgeError(error);
      }
    })();
    return trackWorkflowOperation(active, operation);
  };
  // \`calibrate\` is judge-only: it runs the production entailment judge over
  // caller-supplied fixed passages and returns labels for scoring the JUDGE.
  // It writes no evidence/<id>.json records, so nothing it produces can be
  // read back by score() — calibration can never mint grounding.
  // cacheGet/cachePut memoize the discovery phase (public research), not verdicts:
  // verify()/score() still run host-side on whatever the cache returns, so a cache
  // can never mint grounding — it only saves the expensive, variance-prone re-gather.
  return { verify: invoke("verify"), score: invoke("score"), calibrate: invoke("calibrate"), cacheGet: invoke("cacheGet"), cachePut: invoke("cachePut") };
}

// env.REASON — ephemeral, memory-free reasoners for fan-out.
//
// Same durable-step discipline as env.MCP and env.EVIDENCE: calls must run
// inside step.do (or a rollback), they are tracked so an unawaited call still
// fails its step, and the engine's own step coordinates are applied last so
// tenant args can never shadow them.
//
// Each call becomes one lean workflow-synthesis session, which the tedi runtime
// serves from a per-session tool-free facet — so \`Promise.all\` over N asks
// really is N independent reasoners, none of which read or write the tedi's
// memory. The BUDGET lives on the host props (manifest-derived), not here:
// tenant code must not be able to raise its own ceiling.
//
// Reasoning is not grounding. This returns text; a claim only becomes supported
// through env.EVIDENCE, which re-reads host-sealed records. A confident fan-out
// is still not evidence.
function buildReasonProxy(env, runContext) {
  const bridge = env.__REASON_BRIDGE__;
  return {
    ask: (args) => {
      if (!bridge || typeof bridge.ask !== "function") {
        return rejectWorkflowPromise(new NonRetryableError(
          "REASON_NOT_DECLARED: declare \`capabilities.reason\` in SKILL.md to use env.REASON",
          "ReasonNotDeclaredError",
        ));
      }
      const active = workflowCallContext.getStore();
      if (!active || active.enabled !== true) {
        return rejectWorkflowPromise(new NonRetryableError(
          "REASON_OUTSIDE_STEP: env.REASON calls must run inside a step.do callback or rollback handler",
          "ReasonOutsideStepError",
        ));
      }
      const operation = (async () => {
        active.unrecordedCall = true;
      const ordinal = active.nextOrdinal++;
        const workflow = {
          stepName: active.stepName,
          stepCount: active.stepCount,
          stepType: "do",
          attempt: active.attempt,
          phase: active.phase,
          ordinal,
        };
        try {
          return await observeRpcCall(
            bridge.ask({ ...(args == null ? {} : args), workflow }),
            "reason.ask",
          );
        } catch (error) {
          throw normalizeBridgeError(error);
        }
      })();
      return trackWorkflowOperation(active, operation);
    },
  };
}

`;
