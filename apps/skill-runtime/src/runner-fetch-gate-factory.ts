/** Exact gate implementation embedded in the loaded Worker's network module. */
export const WORKFLOW_FETCH_GATE_FACTORY_SOURCE = `function createWorkflowFetchGate(getActiveContext, platformFetch, createBlockedError, createOperation, trackOperation, rejectOperation, prepareRequestArgs = (args) => args, validateResponse = (response) => response) {
  return function workflowStepFetchGate(...args) {
    const active = getActiveContext();
    if (!active || active.enabled !== true || !active.pendingOperations || typeof active.pendingOperations.add !== "function" || (active.phase !== "run" && active.phase !== "rollback")) {
      return rejectOperation(createBlockedError());
    }
    active.directNetworkStarted = true;
    return trackOperation(active, createOperation(async () => {
      const requestArgs = prepareRequestArgs(args);
      const invoke = async (observeResponse) => {
        const response = await platformFetch(...requestArgs);
        if (observeResponse) observeResponse(response);
        return validateResponse(response);
      };
      return active.recordNetwork ? active.recordNetwork(requestArgs[0], invoke) : invoke();
    }));
  };
}`;
