/**
 * Runs in the web page itself, before its own scripts. Electron can only say
 * "granted" or "denied" for a permission, and a call site that reads "denied"
 * never asks for the camera. While the person can still be asked, say so.
 */
export function answerPermissionQueries(
	askable: (name: string) => Promise<boolean>,
) {
	const permissions = globalThis.Permissions?.prototype;
	if (!permissions) return;
	permissions.query = new Proxy(permissions.query, {
		async apply(target, self, args) {
			const status: PermissionStatus = await Reflect.apply(target, self, args);
			if (status.state === "denied" && (await askable(args[0].name)))
				Object.defineProperty(status, "state", { get: () => "prompt" });
			return status;
		},
	});
}
