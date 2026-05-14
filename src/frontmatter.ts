export type FrontmatterDocument = {
  data: Record<string, unknown>;
  body: string;
  hasFrontmatter: boolean;
};

export function parseFrontmatter(content: string): FrontmatterDocument {
  if (!content.startsWith("---\n") && !content.startsWith("---\r\n")) {
    return { data: {}, body: content, hasFrontmatter: false };
  }

  const lines = content.split(/\r?\n/);
  const endIndex = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (endIndex < 0) {
    return { data: {}, body: content, hasFrontmatter: false };
  }

  const frontmatter = lines.slice(1, endIndex).join("\n");
  const body = lines.slice(endIndex + 1).join("\n");
  return {
    data: parseYamlSubset(frontmatter),
    body,
    hasFrontmatter: true,
  };
}

export function writeFrontmatter(data: Record<string, unknown>, body: string): string {
  return ["---", stringifyYamlSubset(data), "---", body.replace(/^\s+/, "")].join("\n");
}

export function parseYamlSubset(content: string): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  const lines = content.split(/\r?\n/);
  let index = 0;

  while (index < lines.length) {
    const rawLine = lines[index];
    if (!rawLine.trim()) {
      index += 1;
      continue;
    }

    const match = rawLine.match(/^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/);
    if (!match) {
      throw new Error(`Invalid frontmatter line: ${rawLine}`);
    }

    const key = match[1];
    const value = match[2];
    if (value) {
      root[key] = parseScalar(value);
      index += 1;
      continue;
    }

    const array: unknown[] = [];
    index += 1;
    while (index < lines.length) {
      const line = lines[index];
      if (!line.startsWith("  - ")) {
        break;
      }

      const first = line.slice(4);
      if (!first.includes(":")) {
        array.push(parseScalar(first));
        index += 1;
        continue;
      }

      const item: Record<string, unknown> = {};
      assignKeyValue(item, first);
      index += 1;

      while (index < lines.length && lines[index].startsWith("    ")) {
        assignKeyValue(item, lines[index].trim());
        index += 1;
      }

      array.push(item);
    }

    root[key] = array;
  }

  return root;
}

export function stringifyYamlSubset(data: Record<string, unknown>): string {
  const lines: string[] = [];

  for (const [key, value] of Object.entries(data)) {
    if (Array.isArray(value)) {
      lines.push(`${key}:`);
      for (const item of value) {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          const entries = Object.entries(item as Record<string, unknown>);
          const [firstKey, firstValue] = entries[0] ?? ["value", ""];
          lines.push(`  - ${firstKey}: ${formatScalar(firstValue)}`);
          for (const [entryKey, entryValue] of entries.slice(1)) {
            lines.push(`    ${entryKey}: ${formatScalar(entryValue)}`);
          }
        } else {
          lines.push(`  - ${formatScalar(item)}`);
        }
      }
      continue;
    }

    lines.push(`${key}: ${formatScalar(value)}`);
  }

  return lines.join("\n");
}

function assignKeyValue(target: Record<string, unknown>, line: string): void {
  const match = line.match(/^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/);
  if (!match) {
    throw new Error(`Invalid frontmatter property: ${line}`);
  }

  target[match[1]] = parseScalar(match[2]);
}

function parseScalar(value: string): unknown {
  const trimmed = value.trim();
  if (trimmed === "null") {
    return null;
  }
  if (trimmed === "true") {
    return true;
  }
  if (trimmed === "false") {
    return false;
  }
  if (/^-?\d+$/.test(trimmed)) {
    return Number.parseInt(trimmed, 10);
  }
  if (
    (trimmed.startsWith("\"") && trimmed.endsWith("\""))
    || (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return unescapeYamlString(trimmed.slice(1, -1));
  }

  return trimmed;
}

function formatScalar(value: unknown): string {
  if (value === null || value === undefined) {
    return "null";
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }

  const stringValue = String(value);
  if (!stringValue || /[:#\n\r\t"\\]|^\s|\s$/.test(stringValue)) {
    return `"${escapeYamlString(stringValue)}"`;
  }

  return stringValue;
}

function escapeYamlString(input: string): string {
  let result = "";
  for (const ch of input) {
    if (ch === "\\") {
      result += "\\\\";
    } else if (ch === "\"") {
      result += "\\\"";
    } else if (ch === "\n") {
      result += "\\n";
    } else if (ch === "\r") {
      result += "\\r";
    } else if (ch === "\t") {
      result += "\\t";
    } else {
      result += ch;
    }
  }
  return result;
}

function unescapeYamlString(input: string): string {
  let result = "";
  let index = 0;
  while (index < input.length) {
    const ch = input[index];
    if (ch === "\\" && index + 1 < input.length) {
      const next = input[index + 1];
      if (next === "\\") { result += "\\"; index += 2; continue; }
      if (next === "\"") { result += "\""; index += 2; continue; }
      if (next === "n") { result += "\n"; index += 2; continue; }
      if (next === "r") { result += "\r"; index += 2; continue; }
      if (next === "t") { result += "\t"; index += 2; continue; }
    }
    result += ch;
    index += 1;
  }
  return result;
}
