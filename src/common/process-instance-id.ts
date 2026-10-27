import { hostname } from 'node:os';

/**
 * Identifies this container + process for lease ownership (worker ids).
 *
 * On ECS the last segment of `ECS_CONTAINER_METADATA_URI_V4` is unique per
 * container; elsewhere (docker compose on the DEV host, local dev) the
 * hostname is the container id. The pid separates processes in one container.
 */
export function processInstanceId(env: NodeJS.ProcessEnv = process.env): string {
  const container = ecsContainerId(env.ECS_CONTAINER_METADATA_URI_V4) || hostname();
  return `${container}-${process.pid}`;
}

function ecsContainerId(metadataUri: string | undefined): string | undefined {
  const trimmed = metadataUri?.trim().replace(/\/+$/, '');
  if (!trimmed) return undefined;
  const segment = trimmed.slice(trimmed.lastIndexOf('/') + 1);
  return segment || undefined;
}
