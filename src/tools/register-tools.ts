// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { McpServer, RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolDefinition } from "./tool-catalog";
import type { ToolCallResult } from "./call-tool";

/**
 * Register catalog tools on an MCP SDK v1 server.
 *
 * With writes off, writer tools are registered but disabled: they stay out of
 * `tools/list`, and a future per-user write gate can `enable()` them for one
 * session. runWriter() enforces the kill switch on every call regardless.
 */
export function registerTools(
  server: McpServer,
  tools: readonly ToolDefinition[],
  options: {
    writesEnabled: boolean;
    run: (
      tool: ToolDefinition,
      args: Record<string, unknown>,
      /** From the request's MCP-Protocol-Version header. */
      protocolVersion: unknown
    ) => Promise<ToolCallResult>;
  }
): void {
  for (const tool of tools) {
    const registered: RegisteredTool = server.registerTool(
      tool.name,
      {
        title: tool.annotations.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: tool.annotations,
      },
      (args, extra) =>
        options.run(tool, args as Record<string, unknown>, extra.requestInfo?.headers["mcp-protocol-version"])
    );
    if (tool.isWriter && !options.writesEnabled) registered.disable();
  }
}
