export const FACTORY_WORK_DEFAULTS_SOURCE = `
function factoryWorkDefaults(namespace, method, args, factory) {
  const input = args == null ? {} : args;
  if (!factory || !input.factoryCycle || !(method === "create_work_items" || (namespace === "tedi" && method === "work_item_create"))) return input;
  return {
   ...input,
   projectId: input.projectId ?? factory.projectId,
   objectiveId: input.objectiveId ?? factory.objectiveId,
   factoryCycle: {
    ...input.factoryCycle,
    workspaceId: input.factoryCycle.workspaceId ?? factory.workspaceId,
    blueprintRevisionId: input.factoryCycle.blueprintRevisionId ?? factory.blueprintRevisionId,
   },
  };
}
`;
