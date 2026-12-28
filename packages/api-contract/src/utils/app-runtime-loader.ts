import {
	APP_RUNTIME_SERVER_MODULE,
	APP_SERVER_STORAGE_VALUE_LIMIT,
	type AppRuntimeFiles,
} from "../schemas/os-app-runtime";
import type { JsonValue } from "../schemas/common";
import { TEDIX_DELTA_MODULE_SOURCE } from "../generated/tedix-delta-module";
import {
	rewriteDeltaImports,
	rewriteServerTsImports,
	transpileAppModule,
} from "./app-ts-transpile";

export const APP_RUNTIME_DEFAULT_COMPATIBILITY_DATE = "2026-10-01";

/** App file names cannot start with an underscore, so neither name can collide. */
const DELTA_MODULE_NAME = "__tedix_delta.js";
const INVOCATION_MODULE_NAME = "__tedix_invocation.js";
const INVOCATION_MODULE = `
import { DurableObject } from 'cloudflare:workers';
import { AsyncLocalStorage } from 'node:async_hooks';
import { App } from './server.js';
const consoleContext = new AsyncLocalStorage();
for (const level of ['debug', 'log', 'info', 'warn', 'error']) {
  const original = console[level].bind(console);
  console[level] = (...values) => {
    original(...values);
    const active = consoleContext.getStore();
    if (!active || active.sequence >= 200) return;
    active.sequence += 1;
    if (!active.sink) return;
    let message;
    try { message = JSON.stringify(values); } catch { message = values.map(String).join(' '); }
    // Console delivery cannot fail the app; the native tail remains the final record.
    try { active.ctx.waitUntil(active.sink.write(level, message.slice(0, 2000), Date.now(), active.sequence).catch(() => {})); } catch {}
  };
}
// Rows written on this connection, plus the size for what that count leaves
// out (deleteAll, DROP TABLE). Calls to one app run one at a time, so a
// difference across a call is that call's own.
const storageMark = ({ storage: { sql } }) =>
  sql.exec('SELECT total_changes() AS rows').one().rows + ':' + sql.databaseSize;
export class AppInvocation extends DurableObject {
  // Returns { value, changed, logs }. A call that throws after changing
  // storage says so through report, because an error carries no result.
  async invoke(method, args, capability, caller, traceToken, sink, report) {
    if (traceToken) console.info('__tedix_app_trace__', traceToken);
    const descriptor = Object.getOwnPropertyDescriptor(App.prototype, method);
    if (!descriptor || typeof descriptor.value !== 'function' || method === 'constructor')
      throw new Error('Unknown app method');
    const run = async () => {
      Object.freeze(caller.principal);
      if (caller.guest) Object.freeze(caller.guest);
      Object.freeze(caller);
      const app = new App(this.ctx, Object.freeze({ CONFIG: this.env.CONFIG, TEDIX: capability, CALLER: caller }));
      return await descriptor.value.apply(app, args);
    };
    const active = { sink, ctx: this.ctx, sequence: 0 };
    const before = storageMark(this.ctx);
    try {
      const value = await consoleContext.run(active, run);
      return { value, changed: storageMark(this.ctx) !== before, logs: active.sequence };
    } catch (error) {
      if (storageMark(this.ctx) !== before) await report.changed();
      throw error;
    }
  }
  // Host-owned storage view for the app's builders. These read and delete this
  // object's own key-value records; they never construct App or hand out a
  // capability, so no app code runs with the caller's authority.
  storageList(prefix, after, limit) {
    const options = { limit: limit + 1 };
    if (prefix) options.prefix = prefix;
    if (after) options.startAfter = after;
    const items = [];
    for (const [key, value] of this.ctx.storage.kv.list(options)) {
      let json;
      try { json = JSON.stringify(value); } catch {}
      if (typeof json !== 'string') items.push([key, null, 0]);
      else if (json.length > ${APP_SERVER_STORAGE_VALUE_LIMIT}) items.push([key, null, json.length]);
      else items.push([key, json, json.length]);
    }
    return items;
  }
  storageDelete(key) {
    return this.ctx.storage.kv.delete(key);
  }
}`;

interface AppRuntimeLoaderOptions<TTail> {
	compatibilityDate?: string;
	validation?: boolean;
	invocation?: { config: Record<string, JsonValue>; tails: TTail[] };
}

/**
 * What the host hands to the Worker Loader for one revision. JavaScript files
 * are executable modules; `.json` and `.txt` import as strings through explicit
 * text modules. Code that imports `tedix:delta` gets that module beside it.
 * Network access is never inherited.
 */
export function appRuntimeLoaderManifest<TTail = never>(
	files: AppRuntimeFiles,
	options: AppRuntimeLoaderOptions<TTail> = {},
) {
	const modules: Record<string, string | { text: string }> = {};
	const addCode = (path: string, compiled: string) => {
		const code = rewriteServerTsImports(compiled);
		modules[path] = rewriteDeltaImports(code, DELTA_MODULE_NAME);
		if (modules[path] !== code)
			modules[DELTA_MODULE_NAME] = TEDIX_DELTA_MODULE_SOURCE;
	};
	for (const [path, source] of Object.entries(files)) {
		if (path === "README.md" || path.endsWith(".tsx")) continue;
		if (path.endsWith(".js")) {
			addCode(path, source);
		} else if (path.endsWith(".ts")) {
			const jsPath = `${path.slice(0, -3)}.js`;
			if (!Object.hasOwn(files, jsPath)) {
				addCode(jsPath, transpileAppModule(path, source));
			}
		} else {
			modules[path] = { text: source };
		}
	}
	return {
		compatibilityDate:
			options.compatibilityDate ?? APP_RUNTIME_DEFAULT_COMPATIBILITY_DATE,
		// Agent-written code must never reach bindings ambiently.
		compatibilityFlags: ["disallow_importable_env", "nodejs_als"],
		mainModule: options.validation
			? "__tedix_validate.js"
			: options.invocation
				? INVOCATION_MODULE_NAME
				: APP_RUNTIME_SERVER_MODULE,
		modules: options.validation
			? {
					...modules,
					"__tedix_validate.js": `
import { App } from './server.js';
if (typeof App !== 'function' || !App.prototype || !/^class\\s/.test(Function.prototype.toString.call(App)))
 throw new Error('server.js:1:1: Export App must be a class');
export default { fetch() { return Response.json({ valid: true }); } };
`,
				}
			: options.invocation
				? { ...modules, [INVOCATION_MODULE_NAME]: INVOCATION_MODULE }
				: modules,
		env: { CONFIG: options.invocation?.config ?? {} },
		tails: options.invocation?.tails ?? [],
		// Always null: an app reaches the outside world only through capabilities.
		globalOutbound: null,
	};
}

export type AppRuntimeLoaderManifest<TTail = never> = ReturnType<
	typeof appRuntimeLoaderManifest<TTail>
>;

/**
 * Keep Loader calls at the same approved site as their sandbox policy.
 * `files` may be a loader that runs only when the isolate is not cached.
 */
export function loadAppRuntimeWorker<TWorker, TTail>(
	LOADER: {
		get(
			id: string,
			code: () => Promise<AppRuntimeLoaderManifest<TTail>>,
		): TWorker;
	},
	id: string,
	files: AppRuntimeFiles | (() => Promise<AppRuntimeFiles>),
	options: AppRuntimeLoaderOptions<TTail>,
): TWorker {
	return LOADER.get(id, async () => ({
		...appRuntimeLoaderManifest(
			typeof files === "function" ? await files() : files,
			options,
		),
		compatibilityFlags: ["disallow_importable_env", "nodejs_als"],
		globalOutbound: null,
	}));
}
