import { describe, expect, it } from "@effect/vitest";

import { deleteCodexMcpServer, parseCodexMcpServers, upsertCodexMcpServer } from "./codexToml.ts";

describe("codexToml", () => {
  it("parses stdio and http MCP servers including quoted names and subtables", () => {
    const sample = `
# Top comment
model = "gpt-5"

[mcp_servers.context7]
command = "npx"
args = ["-y", "@upstash/context7-mcp"]

[mcp_servers.context7.env]
API_KEY = "secret-123"

[mcp_servers."my-remote.server"]
url = "https://example.com/mcp"
enabled = false

[mcp_servers."my-remote.server".http_headers]
Authorization = "Bearer tok"
`;
    const parsed = parseCodexMcpServers(sample);
    expect(parsed).toEqual({
      context7: {
        enabled: true,
        type: "stdio",
        command: "npx",
        args: ["-y", "@upstash/context7-mcp"],
        env: { API_KEY: "secret-123" },
      },
      "my-remote.server": {
        enabled: false,
        type: "http",
        url: "https://example.com/mcp",
        headers: { Authorization: "Bearer tok" },
      },
    });
  });

  it("preserves comments and unrelated sections when upserting and deleting", () => {
    const original = `# Keep me\nmodel = "o3"\n\n[features]\nshell = true\n`;
    const added = upsertCodexMcpServer(original, "demo-mcp", {
      enabled: true,
      type: "stdio",
      command: "node",
      args: ["server.js"],
      env: { FOO: "bar" },
    });
    expect(added).toContain("# Keep me");
    expect(added).toContain("[features]\nshell = true");
    expect(parseCodexMcpServers(added)["demo-mcp"]).toEqual({
      enabled: true,
      type: "stdio",
      command: "node",
      args: ["server.js"],
      env: { FOO: "bar" },
    });

    const removed = deleteCodexMcpServer(added, "demo-mcp");
    expect(removed).toContain("# Keep me");
    expect(removed).toContain("[features]\nshell = true");
    expect(parseCodexMcpServers(removed)).toEqual({});
  });
});
