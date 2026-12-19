export type ArtifactsBinding = Pick<Artifacts, "create" | "get">;

export function disposeRepositoryHandle(repository: Partial<Disposable>): void {
	try {
		repository[Symbol.dispose]?.();
	} catch {
		// Releasing an RPC capability must not obscure the repository outcome.
	}
}
