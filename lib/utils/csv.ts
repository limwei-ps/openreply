/**
 * Minimal CSV parser for the campaign importer.
 *
 * Handles quoted fields, commas and newlines inside quotes, and escaped
 * quotes (""). Returns one object per data row, keyed by the lowercased,
 * trimmed header names. Blank lines are skipped.
 */
export function parseCsv(text: string): Record<string, string>[] {
  const rows = parseRows(text);
  if (rows.length === 0) return [];

  const headers = rows[0].map((h) => h.trim().toLowerCase());
  const out: Record<string, string>[] = [];

  for (let i = 1; i < rows.length; i++) {
    const cells = rows[i];
    // Skip a fully empty line.
    if (cells.length === 1 && cells[0].trim() === "") continue;

    const record: Record<string, string> = {};
    headers.forEach((header, index) => {
      record[header] = (cells[index] ?? "").trim();
    });
    out.push(record);
  }

  return out;
}

function parseRows(text: string): string[][] {
  const rows: string[][] = [];
  let field = "";
  let row: string[] = [];
  let inQuotes = false;

  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

  for (let i = 0; i < normalized.length; i++) {
    const char = normalized[i];

    if (inQuotes) {
      if (char === '"') {
        if (normalized[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }

    if (char === '"') {
      inQuotes = true;
    } else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += char;
    }
  }

  // Flush the last field and row if the file did not end with a newline.
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows;
}

/**
 * Pull the shortcode out of an Instagram post or reel URL so a pasted link
 * can be matched against a media item's permalink. Returns null if the value
 * does not look like an Instagram post URL.
 */
export function instagramShortcode(value: string): string | null {
  const match = value.match(/instagram\.com\/(?:reels?|p|tv)\/([A-Za-z0-9_-]+)/i);
  return match ? match[1] : null;
}

/**
 * Serialize flat row objects into CSV text (RFC 4180 quoting) for exports
 * like the leads CSV download.
 *
 * The header is the union of keys across all rows, in first-seen order,
 * unless `columns` pins the header and column order explicitly (useful when
 * rows may have missing keys, or `rows` is empty but a header is still
 * wanted). A field is wrapped in double quotes — with embedded quotes
 * escaped as `""` — only if it contains a comma, double quote, or newline.
 * Lines are joined with `\n` (no CRLF, no trailing newline).
 *
 * With no `columns` override, an empty `rows` array returns `""` — there is
 * no header to infer without at least one row or an explicit column list.
 */
export function toCsv(
  rows: Record<string, unknown>[],
  columns?: string[]
): string {
  const headers = columns ?? unionKeys(rows);
  if (headers.length === 0) return "";

  const lines = [headers.map(escapeCsvField).join(",")];
  for (const row of rows) {
    lines.push(
      headers
        .map((header) => escapeCsvField(formatCsvCell(row[header])))
        .join(",")
    );
  }

  return lines.join("\n");
}

function unionKeys(rows: Record<string, unknown>[]): string[] {
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (!seen.has(key)) {
        seen.add(key);
        keys.push(key);
      }
    }
  }
  return keys;
}

function formatCsvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

// A leading =, +, -, or @ makes Excel / Google Sheets treat the cell as a
// formula (CSV injection: a value like `=HYPERLINK(...)` or `@SUM(...)` would
// execute on open). Neutralize by prefixing a single quote so the value is
// shown literally. Done before quoting so any resulting comma/quote/newline is
// still handled by the RFC 4180 escaping below.
function neutralizeFormula(field: string): string {
  return /^[=+\-@]/.test(field) ? `'${field}` : field;
}

function escapeCsvField(field: string): string {
  const safe = neutralizeFormula(field);
  return /["\n,]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}
