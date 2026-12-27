/** Node stand-in for the runtime module; only the constructor is used. */
export class WorkerEntrypoint<Env = unknown> {
	constructor(
		protected readonly ctx: ExecutionContext,
		protected readonly env: Env,
	) {}
}
