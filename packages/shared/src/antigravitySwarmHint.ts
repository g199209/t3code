const HINT_MARKER = "/swarm board";
const TRAILING_SWARM_BOARD_HINT_LINE =
  /^[ \t]*Run[ \t]+`?\/swarm board`?(?:[ \t]+\([^)\r\n]*\))?[ \t]+to open the live board\.?[ \t]*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/gm;
const isSpace = (code: number) => code === 32 || (code >= 9 && code <= 13);

function endsInsideCodeFence(markdown: string): boolean {
  let open: string | null = null;
  for (const [, marker = "", info = ""] of markdown.matchAll(FENCE)) {
    if (open === null) {
      if (marker[0] === "~" || !info.includes("`")) open = marker;
    } else if (marker[0] === open[0] && marker.length >= open.length && info.trim() === "") {
      open = null;
    }
  }
  return open !== null;
}

/**
 * Antigravity's native `swarm` tool asks the model to end every reply with a CLI-only
 * `Run /swarm board (default shortcut alt+s) to open the live board.` line. Strip that trailing
 * standalone line outside code fences so T3 Code's built-in Swarm Board UI isn't cluttered by it.
 */
export function stripAntigravitySwarmBoardHint(markdown: string): string {
  if (!markdown.includes(HINT_MARKER)) return markdown;
  let current = markdown;
  while (true) {
    let end = current.length;
    while (end > 0 && isSpace(current.charCodeAt(end - 1))) end--;
    if (end === 0) break;
    const lineStart = current.lastIndexOf("\n", end - 1) + 1;
    const line = current.slice(lineStart, end);
    if (!TRAILING_SWARM_BOARD_HINT_LINE.test(line)) break;
    const prefix = current.slice(0, lineStart);
    if (endsInsideCodeFence(prefix)) break;
    let nextEnd = lineStart;
    while (nextEnd > 0 && isSpace(current.charCodeAt(nextEnd - 1))) nextEnd--;
    current = current.slice(0, nextEnd);
  }
  return current;
}
