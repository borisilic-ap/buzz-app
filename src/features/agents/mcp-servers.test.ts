import { describe, expect, it } from "vitest";
import {
  claudeServers,
  envName,
  isServer,
  launchList,
  mcpFingerprint,
  mcpStatus,
  NOT_OWNERS,
  newSlot,
  type McpList,
  startList,
} from "./mcp-servers";

const list: McpList = {
  servers: [
    {
      name: "docs",
      enabled: true,
      slot: "00000000000000aa",
      transport: "stdio",
      command: "docs-mcp",
      args: ["--quiet"],
      env: ["TOKEN"],
    },
    {
      name: "off",
      enabled: false,
      slot: "00000000000000bb",
      transport: "http",
      url: "https://example.com/mcp",
      headers: [],
    },
  ],
  disabledInherited: ["github"],
};
describe("mcpStatus", () => {
  it("reads the list a resolve kept, and none as empty", () => {
    expect(mcpStatus({ mcpServers: list })).toEqual({ ok: true, list });
    expect(startList({})).toEqual({ servers: [], disabledInherited: [] });
    expect(mcpFingerprint({})).toBeNull();
  });

  it("starts none of a paused or malformed list, and says why", () => {
    for (const config of [
      { mcpServers: list, mcpPaused: NOT_OWNERS },
      { mcpServers: { servers: [{ name: "x" }], disabledInherited: [] } },
    ]) {
      expect(mcpStatus(config).ok).toBe(false);
      expect(startList(config, ["github"])).toEqual({
        servers: [],
        disabledInherited: [],
      });
      expect(mcpFingerprint(config)).toBeNull();
    }
  });

  it("fingerprints only the list, so other settings don't restart it", () => {
    expect(mcpFingerprint({ mcpServers: list, model: "a" })).toBe(
      mcpFingerprint({ mcpServers: list, model: "b" }),
    );
    expect(mcpFingerprint({ mcpServers: list })).not.toBe(
      mcpFingerprint({ mcpServers: { ...list, disabledInherited: [] } }),
    );
  });
});

describe("launch", () => {
  it("leaves out turned-off servers and names the harness already has", () => {
    expect(launchList(list, ["docs", "github"])).toEqual({
      servers: [],
      disabledInherited: ["github"],
    });
    expect(launchList(list).servers.map((s) => s.name)).toEqual(["docs"]);
    expect(launchList(list).disabledInherited).toEqual([]);
  });

  it("gives Claude Code only references to values", () => {
    expect(claudeServers(launchList(list))).toEqual({
      docs: {
        type: "stdio",
        command: "docs-mcp",
        args: ["--quiet"],
        // biome-ignore lint/suspicious/noTemplateCurlyInString: Claude expands it
        env: { TOKEN: "${BUZZMCP_00000000000000AA_544F4B454E}" },
      },
    });
  });

  it("keeps every server's and name's values apart", () => {
    const slot = "00000000000000aa";
    expect(envName(slot, "a_b")).not.toBe(envName(slot, "a-b"));
    expect(envName(slot, "token")).not.toBe(envName(slot, "TOKEN"));
    expect(envName(slot, "x")).not.toBe(envName("00000000000000bb", "x"));
    expect(envName(slot, "a".repeat(48))).toMatch(/^BUZZMCP_[0-9A-F_]{1,120}$/);
    expect(newSlot([])).toMatch(/^[0-9a-f]{16}$/);
  });

  it("takes from the form only what a launch accepts", () => {
    const [docs] = list.servers;
    expect(isServer(docs)).toBe(true);
    expect(isServer({ ...list.servers[1], url: "https://" })).toBe(false);
    expect(isServer({ ...docs, command: "  " })).toBe(false);
    expect(isServer({ ...docs, env: ["A", "A"] })).toBe(false);
    expect(isServer({ ...docs, slot: "x" })).toBe(false);
  });
});
