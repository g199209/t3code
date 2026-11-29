import { markdownMathRanges } from "@t3tools/shared/markdownMath";

const setextLine = /(?:^|[\r\n])[\t >]*(?:=+|-+)[\t ]*(?=[\r\n]|$)/;
const texSetextLine = /(?:^|[\r\n])[\t ]*(?:=+|-+)[\t ]*(?=[\r\n]|$)/;

/** The native parser recognizes Setext headings before it recognizes LaTeX display spans. */
export function markdownWithNativeDisplayMath(markdown: string): string {
  if (!setextLine.test(markdown) || (!markdown.includes("\\[") && !markdown.includes("$$"))) {
    return markdown;
  }
  const parts: string[] = [];
  let offset = 0;
  for (const { start, end, source, tex, display, inTable } of markdownMathRanges(markdown)) {
    if (!display || inTable || !/[\r\n]/.test(source) || !texSetextLine.test(tex)) continue;
    const bracket = source.startsWith("\\[");
    if (!bracket && !source.startsWith("$$")) continue;
    // Strip unescaped TeX comments before folding line breaks into spaces.
    const folded = tex
      .replace(/((?:^|[^\\\r\n])(?:\\\\)*)%[^\r\n]*/gm, "$1")
      .replace(/\r\n?|\n/g, " ")
      .trim();
    parts.push(markdown.slice(offset, start), bracket ? `\\[${folded}\\]` : `$$${folded}$$`);
    offset = end;
  }
  return parts.length === 0 ? markdown : parts.join("") + markdown.slice(offset);
}
