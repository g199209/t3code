import { toHtml } from "hast-util-to-html";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";
import { expect, it } from "vite-plus/test";
import { markdownForNativeCjkEmphasis } from "./markdownCjkEmphasis.ts";

const standard = unified().use(remarkParse).use(remarkGfm).use(remarkRehype);

it.each([
  [
    "- **`868` 笔（`89.8%`）**确实如此。",
    "<li><strong><code>868</code> 笔（<code>89.8%</code>）</strong>确实如此。</li>",
  ],
  ["前缀**“重点”**后缀。", "<p>前缀<strong>“重点”</strong>后缀。</p>"],
  ["Status**（已完成）**OK", "<p>Status<strong>（已完成）</strong>OK</p>"],
  ["甲**（前）**与**「后」**好。", "<p>甲<strong>（前）</strong>与<strong>「后」</strong>好。</p>"],
  ["前***“重点”***后", "<p>前<em><strong>“重点”</strong></em>后</p>"],
])("renders CJK emphasis without changing the displayed text (%s)", (source, expected) => {
  const markdown = markdownForNativeCjkEmphasis(source, false);
  expect(toHtml(standard.runSync(standard.parse(markdown)))).toContain(expected);
});

it.each([
  "`中文**（代码）**原样`",
  "```md\n中文**（代码）**原样\n```",
  "$中文**（公式）**原样$",
  "中文\\*\\*（转义）\\*\\*原样",
  "中文**（未结束）",
  "[例子](https://example.com/中文**（路径）**保留)",
  "[中文**（引用）**原样][]\n\n[中文**（引用）**原样]: https://example.com",
  "Latin**(literal)**text，中文。",
])("preserves literal Markdown and link reference keys (%s)", (source) => {
  expect(markdownForNativeCjkEmphasis(source, true)).toBe(source);
});
