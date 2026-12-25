import { describe, expect, it } from "vite-plus/test";
import { stripAntigravitySwarmBoardHint } from "./antigravitySwarmHint.ts";

const HINT = "Run /swarm board (default shortcut alt+s) to open the live board.";

describe("stripAntigravitySwarmBoardHint", () => {
  it("strips the trailing swarm board hint and preceding blank lines", () => {
    expect(stripAntigravitySwarmBoardHint(`\n\nPhase 3 done.\n\n${HINT}\n`)).toBe(
      "\n\nPhase 3 done.",
    );
    expect(stripAntigravitySwarmBoardHint(`All tests pass.\r\n\r\n${HINT}`)).toBe(
      "All tests pass.",
    );
    expect(
      stripAntigravitySwarmBoardHint(
        "Done.\n\nRun `/swarm board` (default shortcut alt+s) to open the live board.",
      ),
    ).toBe("Done.");
  });

  it("strips repeated trailing hint lines and handles hint-only text", () => {
    expect(stripAntigravitySwarmBoardHint(`Updated.\n\n${HINT}\n\n${HINT}\n`)).toBe("Updated.");
    expect(stripAntigravitySwarmBoardHint(`${HINT}\n`)).toBe("");
  });

  it("preserves mentions inside fenced code blocks, inline code, or mid-reply prose", () => {
    const fenced = `Example:\n\`\`\`\n${HINT}\n\`\`\``;
    expect(stripAntigravitySwarmBoardHint(fenced)).toBe(fenced);

    const openFence = `\`\`\`text\n${HINT}`;
    expect(stripAntigravitySwarmBoardHint(openFence)).toBe(openFence);

    const inlineCode = `The tool returns \`${HINT}\``;
    expect(stripAntigravitySwarmBoardHint(inlineCode)).toBe(inlineCode);

    const midProse = `${HINT}\n\nMore details below.`;
    expect(stripAntigravitySwarmBoardHint(midProse)).toBe(midProse);
  });
});
