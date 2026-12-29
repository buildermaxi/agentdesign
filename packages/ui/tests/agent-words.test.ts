import { expect, test } from "bun:test";
import { toolWords } from "../src/agent-words.ts";

test("a tool is told in words, in the tense of its call; one with none is left to its name", () => {
  expect(toolWords("screenshot", false)).toBe("Captured a preview");
  expect(toolWords("screenshot", true)).toBe("Capturing a preview");
  expect(toolWords("wait_for_changes", true)).toBe("Waiting for changes");
  expect(toolWords("a_tool_added_since", true)).toBeNull();
  expect(toolWords("constructor", false)).toBeNull();
});
