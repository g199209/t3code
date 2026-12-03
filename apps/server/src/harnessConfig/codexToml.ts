import type { HarnessMcpServerSpec } from "@t3tools/contracts";

function formatTomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

function unquoteTomlKey(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    if (trimmed.startsWith('"')) {
      try {
        return JSON.parse(trimmed) as string;
      } catch {
        return trimmed.slice(1, -1);
      }
    }
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function splitDottedPath(headerBody: string): ReadonlyArray<string> {
  const parts: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < headerBody.length; i += 1) {
    const ch = headerBody[i]!;
    if (quote !== null) {
      current += ch;
      if (escaped) {
        escaped = false;
      } else if (quote === '"' && ch === "\\") {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ".") {
      parts.push(unquoteTomlKey(current));
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim().length > 0) {
    parts.push(unquoteTomlKey(current));
  }
  return parts;
}

function stripTomlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote !== null) {
      if (escaped) {
        escaped = false;
      } else if (quote === '"' && ch === "\\") {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function splitTopLevel(text: string, delimiter: string): ReadonlyArray<string> {
  const parts: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote !== null) {
      current += ch;
      if (escaped) {
        escaped = false;
      } else if (quote === '"' && ch === "\\") {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === "{") braceDepth += 1;
    else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
    if (ch === delimiter && bracketDepth === 0 && braceDepth === 0) {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim().length > 0) {
    parts.push(current);
  }
  return parts;
}

function parseTomlValue(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (inner.length === 0) return [];
    return splitTopLevel(inner, ",").map((item) => parseTomlValue(item));
  }
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    const inner = trimmed.slice(1, -1).trim();
    const record: Record<string, string> = {};
    if (inner.length === 0) return record;
    for (const entry of splitTopLevel(inner, ",")) {
      const eq = entry.indexOf("=");
      if (eq === -1) continue;
      const key = unquoteTomlKey(entry.slice(0, eq));
      const val = parseTomlValue(entry.slice(eq + 1));
      if (typeof val === "string") {
        record[key] = val;
      }
    }
    return record;
  }
  const num = Number(trimmed);
  if (!Number.isNaN(num) && trimmed.length > 0) {
    return num;
  }
  return trimmed;
}

function parseKeyValue(line: string): readonly [key: string, value: unknown] | null {
  const cleaned = stripTomlComment(line).trim();
  if (cleaned.length === 0) return null;
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let eqIndex = -1;
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i]!;
    if (quote !== null) {
      if (escaped) escaped = false;
      else if (quote === '"' && ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "=") {
      eqIndex = i;
      break;
    }
  }
  if (eqIndex === -1) return null;
  const key = unquoteTomlKey(cleaned.slice(0, eqIndex));
  const value = parseTomlValue(cleaned.slice(eqIndex + 1));
  return [key, value];
}

function parseTableHeader(line: string): ReadonlyArray<string> | null {
  const cleaned = stripTomlComment(line).trim();
  if (!cleaned.startsWith("[") || cleaned.startsWith("[[") || !cleaned.endsWith("]")) {
    return null;
  }
  return splitDottedPath(cleaned.slice(1, -1));
}

function stringRecordFromUnknown(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function parseCodexMcpServers(tomlText: string): Record<string, HarnessMcpServerSpec> {
  const rawServers = new Map<
    string,
    {
      enabled?: boolean;
      command?: string;
      args?: string[];
      env?: Record<string, string>;
      url?: string;
      headers?: Record<string, string>;
    }
  >();

  let currentServer: string | null = null;
  let currentSubtable: "env" | "http_headers" | "headers" | null = null;

  for (const line of tomlText.split(/\r?\n/)) {
    const header = parseTableHeader(line);
    if (header !== null) {
      if (header[0] === "mcp_servers" && header.length >= 2 && header[1]) {
        currentServer = header[1];
        const sub = header[2];
        currentSubtable = sub === "env" || sub === "http_headers" || sub === "headers" ? sub : null;
        if (!rawServers.has(currentServer)) {
          rawServers.set(currentServer, {});
        }
      } else {
        currentServer = null;
        currentSubtable = null;
      }
      continue;
    }

    if (currentServer === null) continue;
    const kv = parseKeyValue(line);
    if (kv === null) continue;
    const [key, value] = kv;
    const entry = rawServers.get(currentServer)!;

    if (currentSubtable === "env") {
      if (typeof value === "string") {
        entry.env = { ...entry.env, [key]: value };
      }
      continue;
    }
    if (currentSubtable === "http_headers" || currentSubtable === "headers") {
      if (typeof value === "string") {
        entry.headers = { ...entry.headers, [key]: value };
      }
      continue;
    }

    if (key === "enabled" && typeof value === "boolean") {
      entry.enabled = value;
    } else if (key === "command" && typeof value === "string") {
      entry.command = value;
    } else if (key === "args" && Array.isArray(value)) {
      entry.args = value.filter((item): item is string => typeof item === "string");
    } else if (key === "env") {
      const rec = stringRecordFromUnknown(value);
      if (rec) entry.env = { ...entry.env, ...rec };
    } else if (key === "url" && typeof value === "string") {
      entry.url = value;
    } else if (key === "http_headers" || key === "headers") {
      const rec = stringRecordFromUnknown(value);
      if (rec) entry.headers = { ...entry.headers, ...rec };
    }
  }

  const result: Record<string, HarnessMcpServerSpec> = {};
  for (const [name, entry] of rawServers.entries()) {
    if (entry.url && !entry.command) {
      result[name] = {
        enabled: entry.enabled ?? true,
        type: "http",
        url: entry.url,
        ...(entry.headers && Object.keys(entry.headers).length > 0
          ? { headers: entry.headers }
          : {}),
      };
    } else if (entry.command) {
      result[name] = {
        enabled: entry.enabled ?? true,
        type: "stdio",
        command: entry.command,
        ...(entry.args && entry.args.length > 0 ? { args: entry.args } : {}),
        ...(entry.env && Object.keys(entry.env).length > 0 ? { env: entry.env } : {}),
      };
    }
  }
  return result;
}

function serializeCodexMcpServer(name: string, spec: HarnessMcpServerSpec): string {
  const serverKey = formatTomlKey(name);
  const lines: string[] = [`[mcp_servers.${serverKey}]`];

  if (spec.type === "stdio") {
    if (spec.command) {
      lines.push(`command = ${JSON.stringify(spec.command)}`);
    }
    if (spec.args && spec.args.length > 0) {
      lines.push(`args = [${spec.args.map((arg) => JSON.stringify(arg)).join(", ")}]`);
    }
  } else if (spec.url) {
    lines.push(`url = ${JSON.stringify(spec.url)}`);
  }

  if (!spec.enabled) {
    lines.push("enabled = false");
  }

  if (spec.type === "stdio" && spec.env && Object.keys(spec.env).length > 0) {
    lines.push("");
    lines.push(`[mcp_servers.${serverKey}.env]`);
    for (const [key, value] of Object.entries(spec.env)) {
      lines.push(`${formatTomlKey(key)} = ${JSON.stringify(value)}`);
    }
  }

  if (spec.type !== "stdio" && spec.headers && Object.keys(spec.headers).length > 0) {
    lines.push("");
    lines.push(`[mcp_servers.${serverKey}.http_headers]`);
    for (const [key, value] of Object.entries(spec.headers)) {
      lines.push(`${formatTomlKey(key)} = ${JSON.stringify(value)}`);
    }
  }

  return lines.join("\n");
}

function removeServerSections(tomlText: string, name: string): string {
  const lines = tomlText.split(/\r?\n/);
  const kept: string[] = [];
  let skipping = false;

  for (const line of lines) {
    const header = parseTableHeader(line);
    if (header !== null) {
      skipping = header[0] === "mcp_servers" && header[1] === name;
      if (skipping) {
        // Trim a single blank line directly before the removed section to avoid accumulating gaps.
        if (kept.length > 0 && kept[kept.length - 1]!.trim() === "") {
          kept.pop();
        }
        continue;
      }
    }
    if (!skipping) {
      kept.push(line);
    }
  }

  return kept
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();
}

export function deleteCodexMcpServer(tomlText: string, name: string): string {
  const updated = removeServerSections(tomlText, name);
  return updated.length > 0 ? `${updated}\n` : "";
}

export function upsertCodexMcpServer(
  tomlText: string,
  name: string,
  spec: HarnessMcpServerSpec,
): string {
  const base = removeServerSections(tomlText, name);
  const block = serializeCodexMcpServer(name, spec);
  if (base.length === 0) {
    return `${block}\n`;
  }
  return `${base}\n\n${block}\n`;
}
