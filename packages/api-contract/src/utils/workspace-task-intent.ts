/** Reserved source intent prefix for tasks added directly to a workspace. */
export function workspaceTaskIntentPrefix(workspaceId: string): string {
	return `workspace:${workspaceId}:task:`;
}
