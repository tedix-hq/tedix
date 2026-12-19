/**
 * Shared call context for the injected dispatch and network-gate modules.
 * One module instance is loaded per tenant isolate, so both MCP and fetch
 * consult the exact same active native step/rollback context.
 */
export const WORKFLOW_CONTEXT_MODULE = `import { AsyncLocalStorage } from "node:async_hooks";
export const workflowCallContext = new AsyncLocalStorage();
`;
