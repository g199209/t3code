import { describe, expect, it } from "vite-plus/test";
import { markdownWithNativeDisplayMath } from "./markdownDisplayMath";

describe("native display math", () => {
  it.each([
    ["\\[", "\\]"],
    ["$$", "$$"],
  ])("keeps a standalone equals sign inside %s…%s", (open, close) => {
    const left = String.raw`\sum_{i=1}^N d_i(Q_{i-1}-Q_i)+d_{\max}Q_N`;
    const right = String.raw`d_1+\sum_{i=1}^{N-1}(d_{i+1}-d_i)Q_i+(d_{\max}-d_N)Q_N`;
    const before = "Where $d_i$ is the offset.\n\n";
    const after = "\n\nReal heading\n=\n\nThen $Q_i$ follows.";
    expect(
      markdownWithNativeDisplayMath(`${before}${open}\n${left}\n=\n${right}\n${close}${after}`),
    ).toBe(`${before}${open}${left} = ${right}${close}${after}`);
  });

  it("preserves blockquote markers and TeX escaped percent signs", () => {
    const source = "> \\[\r\n> x \\% y % comment\r\n> =\r\n> z\r\n> \\]";
    expect(markdownWithNativeDisplayMath(source)).toBe("> \\[x \\% y  = z\\]");
  });

  it("handles a lone equals sign and a subtraction split over lines", () => {
    expect(markdownWithNativeDisplayMath("\\[\n=\n\\]")).toBe("\\[=\\]");
    expect(markdownWithNativeDisplayMath("$$\nx\n-\ny\n$$")).toBe("$$x - y$$");
  });

  it.each([
    "Real heading\n=\n\n$x^2$ and \\(y\\).",
    "```latex\n\\[\nx\n=\ny\n\\]\n```",
    "$$\nx\n=\ny",
    "\\[\nx\n=\ny",
    "\\[\nx\n+ y\n\\]",
  ])("preserves %j", (source) => {
    expect(markdownWithNativeDisplayMath(source)).toBe(source);
  });
});
