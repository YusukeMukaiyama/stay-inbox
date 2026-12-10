// Generated from wrangler.managed.ops.jsonc by npm run types:ops.
export interface OpsBindings {
	MONITOR_ENABLED: string;
	ROTATION_ENABLED: string;
	ALERTS: DurableObjectNamespace<import("./src/operations/index").OpsMonitor>;
	CONTROL: Service /* entrypoint Operations from airbnb-auto-reply-managed-staging */;
}
