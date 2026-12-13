import type { Deps } from './context';
import type { McpCaller, McpPerm } from './mcpauth';

// MCP tools: what `tools/list` advertises and `tools/call` runs. Each tool
// declares the permission it needs, so a caller only ever sees (and can only
// call) what its key scope and current role allow.

/** A tool as advertised to the client in `tools/list`. */
export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** A `tools/call` result. Domain errors are results with `isError`, not JSON-RPC errors. */
export interface ToolResult {
  content: { type: 'text'; text: string }[];
  structuredContent?: unknown;
  isError?: boolean;
}

export type ToolRunner = (caller: McpCaller, deps: Deps, origin: string, name: string, args: unknown) => Promise<ToolResult>;

interface Tool extends ToolDef {
  perm: McpPerm;
  run: (caller: McpCaller, deps: Deps, origin: string, args: unknown) => Promise<ToolResult>;
}

const TOOLS: Tool[] = [];

/** Tools the given permissions allow, in the shape `tools/list` returns. */
export function listTools(perms: Set<McpPerm>): ToolDef[] {
  return TOOLS.filter((t) => perms.has(t.perm)).map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
}

/** True when `name` is a tool the given permissions allow; anything else is an unknown tool to the client. */
export function hasTool(perms: Set<McpPerm>, name: string): boolean {
  return TOOLS.some((t) => t.name === name && perms.has(t.perm));
}

/** Runs a tool. Permissions are checked again here so a caller can never reach a tool it was not offered. */
export const runTool: ToolRunner = async (caller, deps, origin, name, args) => {
  const tool = TOOLS.find((t) => t.name === name && caller.perms.has(t.perm));
  if (!tool) return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
  return tool.run(caller, deps, origin, args);
};
