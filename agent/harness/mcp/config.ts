import { readFileSync } from 'node:fs';

/** A resolved MCP server config entry from mcp.json. */
export interface McpServerConfig {
  name: string;
  url: string;
}

/** Expand `${VAR:-default}` placeholders in `raw` using `env`. */
export function expandPlaceholders(raw: string, env: NodeJS.ProcessEnv): string {
  return raw.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*):-([^}]*)\}/g, (_match, name: string, def: string) => {
    const value = env[name];
    return value !== undefined && value !== '' ? value : def;
  });
}

/** Load and normalise an MCP config JSON file into a flat HTTP server list. */
export function loadMcpConfig(path: string, env: NodeJS.ProcessEnv): McpServerConfig[] {
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as { mcpServers?: Record<string, unknown> };
  const servers = parsed.mcpServers ?? {};
  const result: McpServerConfig[] = [];
  for (const [name, cfg] of Object.entries(servers)) {
    if (name.startsWith('_')) continue;
    result.push(parseServer(name, cfg, env));
  }
  return result;
}

function parseServer(name: string, cfg: unknown, env: NodeJS.ProcessEnv): McpServerConfig {
  const server = (cfg ?? {}) as { type?: string; url?: string };
  if (server.type !== 'http') {
    throw new Error(`MCP server '${name}' has unsupported type '${String(server.type)}'; only 'http' is supported`);
  }
  if (typeof server.url !== 'string') {
    throw new Error(`MCP server '${name}' is missing a string 'url'`);
  }
  return { name, url: expandPlaceholders(server.url, env) };
}
