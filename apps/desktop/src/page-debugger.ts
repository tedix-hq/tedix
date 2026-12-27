const users = new WeakMap<Electron.WebContents, Set<object>>();

/**
 * A page has one debugger connection. The person's page settings and a tedi's
 * step can need it at the same time, so it closes after the last of them.
 */
export function holdDebugger(page: Electron.WebContents, user: object) {
	const held = users.get(page) ?? new Set();
	users.set(page, held.add(user));
	if (!page.debugger.isAttached()) page.debugger.attach("1.3");
}

export function releaseDebugger(page: Electron.WebContents, user: object) {
	const held = users.get(page);
	held?.delete(user);
	if (held?.size || page.isDestroyed()) return;
	if (page.debugger.isAttached()) page.debugger.detach();
}
