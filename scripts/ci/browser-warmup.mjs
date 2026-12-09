/**
 * Consume leading warmup options and return the paths for this shard.
 * Paths may carry query strings with `&`, so package.json quotes them; a
 * recipe split on whitespace keeps those shell quotes, which are dropped here.
 */
export function takeBrowserWarmup(args, shard) {
	let fallback;
	let selected;
	for (;;) {
		const option =
			/^--warm=(['"]?)(?:(\d+\/\d+):)?(\/[a-z\d/.,?=&%-]+)\1$/i.exec(
				args[0] ?? "",
			);
		if (!option) return selected ?? fallback;
		args.shift();
		const [, , target, paths] = option;
		if (!target) fallback = paths;
		else if (target === shard) selected = paths;
	}
}
