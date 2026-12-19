import type { CloudflareResource } from "./cloudflare-resource-schema";
import type { Coordinate } from "./coordinate-schema";
import type { InstallationManifest, InstallationWorker } from "./schema";
import {
	compareCodeUnits,
	WranglerOverlayError,
	type WranglerConfig,
	type WranglerJsonValue,
} from "./wrangler-overlay-config";

export function resolveCoordinate(
	coordinate: Coordinate,
	label: string,
): string {
	if (coordinate.state === "unresolved") {
		throw new WranglerOverlayError(
			"coordinate.unresolved",
			`${label} is unresolved (${coordinate.key}): ${coordinate.reason}`,
		);
	}
	return coordinate.value;
}

function resourceMap(
	manifest: InstallationManifest,
): Map<string, CloudflareResource> {
	return new Map(manifest.resources.map((resource) => [resource.id, resource]));
}

function resourceFor<K extends CloudflareResource["kind"]>(
	resources: Map<string, CloudflareResource>,
	id: string,
	kind: K,
): Extract<CloudflareResource, { kind: K }> {
	const resource = resources.get(id);
	if (!resource || resource.kind !== kind) {
		throw new WranglerOverlayError(
			"binding.resource-invalid",
			`Binding resource ${id} is not a declared ${kind} resource`,
		);
	}
	return resource as Extract<CloudflareResource, { kind: K }>;
}

export function applyBindings(
	config: WranglerConfig,
	manifest: InstallationManifest,
	worker: InstallationWorker,
	workerScriptName: string,
): void {
	const resources = resourceMap(manifest);
	const arrays = {
		containers: [] as WranglerJsonValue[],
		d1_databases: [] as WranglerJsonValue[],
		hyperdrive: [] as WranglerJsonValue[],
		kv_namespaces: [] as WranglerJsonValue[],
		r2_buckets: [] as WranglerJsonValue[],
		services: [] as WranglerJsonValue[],
		vectorize: [] as WranglerJsonValue[],
		workflows: [] as WranglerJsonValue[],
	};
	const durableObjects: WranglerJsonValue[] = [];
	const queueConsumers: WranglerJsonValue[] = [];
	const queueProducers: WranglerJsonValue[] = [];

	for (const binding of [...worker.bindings].sort((left, right) =>
		compareCodeUnits(
			`${left.kind}\0${left.name}\0${left.resource}`,
			`${right.kind}\0${right.name}\0${right.resource}`,
		),
	)) {
		switch (binding.kind) {
			case "d1": {
				const resource = resourceFor(resources, binding.resource, "d1");
				arrays.d1_databases.push({
					binding: binding.name,
					database_id: resolveCoordinate(resource.databaseId, resource.id),
					database_name: resource.databaseName,
				});
				break;
			}
			case "r2": {
				const resource = resourceFor(resources, binding.resource, "r2");
				arrays.r2_buckets.push({
					binding: binding.name,
					bucket_name: resolveCoordinate(resource.bucketName, resource.id),
				});
				break;
			}
			case "kv": {
				const resource = resourceFor(resources, binding.resource, "kv");
				arrays.kv_namespaces.push({
					binding: binding.name,
					id: resolveCoordinate(resource.namespaceId, resource.id),
				});
				break;
			}
			case "durable-object": {
				const resource = resourceFor(
					resources,
					binding.resource,
					"durable-object",
				);
				const scriptName = resolveCoordinate(resource.scriptName, resource.id);
				durableObjects.push({
					name: binding.name,
					class_name: resource.className,
					...(scriptName === workerScriptName
						? {}
						: { script_name: scriptName }),
				});
				break;
			}
			case "workflow": {
				const resource = resourceFor(resources, binding.resource, "workflow");
				arrays.workflows.push({
					binding: binding.name,
					class_name: resource.className,
					name: resolveCoordinate(resource.workflowName, resource.id),
				});
				break;
			}
			case "queue": {
				const resource = resourceFor(resources, binding.resource, "queue");
				const queue = resolveCoordinate(resource.queueName, resource.id);
				if (binding.role === "producer") {
					queueProducers.push({ binding: binding.name, queue });
				} else {
					queueConsumers.push({ queue });
				}
				break;
			}
			case "service": {
				const resource = resourceFor(resources, binding.resource, "service");
				const serviceName = resolveCoordinate(
					resource.serviceName,
					resource.id,
				);
				arrays.services.push({
					binding: binding.name,
					service: resource.environment
						? `${serviceName}-${resource.environment}`
						: serviceName,
					...(binding.entrypoint ? { entrypoint: binding.entrypoint } : {}),
				});
				break;
			}
			case "browser":
				resourceFor(resources, binding.resource, "browser");
				config.browser = { binding: binding.name };
				break;
			case "ai":
				resourceFor(resources, binding.resource, "ai");
				config.ai = { binding: binding.name };
				break;
			case "vectorize": {
				const resource = resourceFor(resources, binding.resource, "vectorize");
				arrays.vectorize.push({
					binding: binding.name,
					index_name: resolveCoordinate(resource.indexName, resource.id),
				});
				break;
			}
			case "hyperdrive": {
				const resource = resourceFor(resources, binding.resource, "hyperdrive");
				arrays.hyperdrive.push({
					binding: binding.name,
					id: resolveCoordinate(resource.configurationId, resource.id),
				});
				break;
			}
			case "container": {
				const resource = resourceFor(resources, binding.resource, "container");
				arrays.containers.push({
					class_name: resource.className,
					image: resource.image,
					name: resolveCoordinate(resource.containerName, resource.id),
				});
				break;
			}
			case "assets": {
				const resource = resourceFor(resources, binding.resource, "assets");
				config.assets = {
					binding: binding.name,
					directory: resource.directory,
					run_worker_first: resource.runWorkerFirst,
				};
				break;
			}
		}
	}

	for (const [key, value] of Object.entries(arrays)) {
		if (value.length > 0) config[key] = value;
	}
	if (durableObjects.length > 0) {
		config.durable_objects = { bindings: durableObjects };
	}
	if (queueConsumers.length > 0 || queueProducers.length > 0) {
		config.queues = {
			...(queueConsumers.length > 0 ? { consumers: queueConsumers } : {}),
			...(queueProducers.length > 0 ? { producers: queueProducers } : {}),
		};
	}
}
