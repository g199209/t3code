import type { Root, RootContent } from "mdast";
import { cjkFriendlyExtension } from "micromark-extension-cjk-friendly";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import { unified, type Processor } from "unified";

export const remarkCjkEmphasis = function (this: Processor): void {
  (this.data().micromarkExtensions ??= []).push(cjkFriendlyExtension());
};

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkCjkEmphasis).freeze();
const mathParser = parser().use(remarkMath).freeze();
const CJK =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}\u3000-\u303f\uff00-\uffef]/u;
const PUNCTUATION = /[\p{P}\p{S}]/u;
const WORD = /[\p{L}\p{N}\p{M}]/u;
const DELIMITERS = "(?:\\*+|_+)";
const CJK_EMPHASIS_BOUNDARY = new RegExp(
  WORD.source +
    DELIMITERS +
    PUNCTUATION.source +
    "|" +
    PUNCTUATION.source +
    DELIMITERS +
    WORD.source,
  "u",
);

/** Give MD4C a punctuation boundary where CJK-aware parsing found an emphasis span. A character
 * reference supplies that boundary during parsing and displays as the original character. Only
 * presentation Markdown is rewritten, so stored messages and their source positions stay intact.
 */
export function markdownForNativeCjkEmphasis(markdown: string, math: boolean): string {
  if (!CJK.test(markdown) || !CJK_EMPHASIS_BOUNDARY.test(markdown)) return markdown;

  const bom = markdown.startsWith("\uFEFF") ? 1 : 0;
  const edits = new Map<number, string>();
  const bareLinks: Array<readonly [number, number]> = [];
  const visit = (node: Root | RootContent) => {
    // A shortcut or collapsed reference uses the authored label as its lookup key.
    if (node.type === "linkReference" && node.referenceType !== "full") return;
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start !== undefined && end !== undefined) {
      const open = start + bom;
      const close = end + bom;
      if (node.type === "link" && markdown[open] !== "[" && markdown[open] !== "<") {
        bareLinks.push([open, close]);
      } else if (node.type === "strong" || node.type === "emphasis") {
        const marker = markdown[open];
        let afterOpen = open + 1;
        while (afterOpen < close && markdown[afterOpen] === marker) afterOpen++;
        let beforeClose = close - 2;
        while (beforeClose >= open && markdown[beforeClose] === marker) beforeClose--;
        const before = /.$/u.exec(markdown.slice(Math.max(bom, open - 2), open))?.[0];
        const after = /^./u.exec(markdown.slice(close, close + 2))?.[0];
        if (before && WORD.test(before) && PUNCTUATION.test(markdown[afterOpen] ?? "")) {
          edits.set(open - before.length, before);
        }
        if (after && WORD.test(after) && PUNCTUATION.test(markdown[beforeClose] ?? "")) {
          edits.set(close, after);
        }
      }
    }
    if ("children" in node) node.children.forEach(visit);
  };
  visit((math ? mathParser : parser).parse(markdown));
  if (edits.size === 0) return markdown;

  const parts: string[] = [];
  let cursor = 0;
  let linkIndex = 0;
  for (const [start, character] of [...edits].sort(([left], [right]) => left - right)) {
    while ((bareLinks[linkIndex]?.[1] ?? Infinity) <= start) linkIndex++;
    const link = bareLinks[linkIndex];
    if (link && link[0] <= start) continue;
    parts.push(markdown.slice(cursor, start), "&#x" + character.codePointAt(0)!.toString(16) + ";");
    cursor = start + character.length;
  }
  parts.push(markdown.slice(cursor));
  return parts.join("");
}
