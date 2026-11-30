/**
 * Phase A / Item 2 (chunks 2.1) — memory citations.
 *
 * **Citation syntax:**
 *
 *   - Whole-file: `[memory:<name>]`
 *   - Section:    `[memory:<name>#<anchor>]`
 *   - Line range: `[memory:<name>#L10-20]` or `[memory:<name>#L10]`
 */

/** A single citation extracted from text. */
export interface MemoryCitation {
  /** Memory name (file name without `.md`). */
  name: string;
  /** Optional section anchor (slugified heading).
   *  Undefined for whole-file / line-range citations. */
  anchor?: string;
  /** 1-based start line (line-range citations). */
  lineStart?: number;
  /** 1-based end line inclusive (defaults to lineStart). */
  lineEnd?: number;
}

/**
 * Regex for citations:
 *   [memory:name]
 *   [memory:name#anchor]
 *   [memory:name#L10]
 *   [memory:name#L10-20]
 */
const CITATION =
  /\[memory:([a-z0-9][a-z0-9_-]{0,63})(?:#(L(\d+)(?:-(\d+))?|([^\]]+)))?\]/g;

/**
 * Extract all memory citations from `text`. Order matches appearance.
 * Duplicates are preserved.
 */
export function parseCitation(text: string): MemoryCitation[] {
  const out: MemoryCitation[] = [];
  for (const m of text.matchAll(CITATION)) {
    const name = m[1] ?? "";
    const lineStartRaw = m[3];
    const lineEndRaw = m[4];
    const anchorRaw = m[5];
    if (lineStartRaw !== undefined) {
      const lineStart = Number.parseInt(lineStartRaw, 10);
      const lineEnd =
        lineEndRaw !== undefined
          ? Number.parseInt(lineEndRaw, 10)
          : lineStart;
      out.push({ name, lineStart, lineEnd });
    } else if (anchorRaw !== undefined && anchorRaw.trim().length > 0) {
      out.push({ name, anchor: anchorRaw.trim() });
    } else {
      out.push({ name });
    }
  }
  return out;
}

/**
 * Render a citation back to its string form.
 */
export function renderCitation(c: MemoryCitation): string {
  if (c.lineStart !== undefined) {
    const end = c.lineEnd ?? c.lineStart;
    if (end === c.lineStart) return `[memory:${c.name}#L${c.lineStart}]`;
    return `[memory:${c.name}#L${c.lineStart}-${end}]`;
  }
  if (c.anchor !== undefined && c.anchor.length > 0) {
    return `[memory:${c.name}#${c.anchor}]`;
  }
  return `[memory:${c.name}]`;
}

/**
 * Slugify a heading into a citation anchor (GFM-ish).
 */
export function slugify(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[^a-z0-9\s_-]/g, "")
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}
