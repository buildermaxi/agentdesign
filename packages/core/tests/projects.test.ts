import { describe, expect, test } from "bun:test";
import { checkProjectName, MAX_PROJECT_NAME_LENGTH, projectName } from "../src/projects.ts";

describe("checkProjectName", () => {
  test.each([
    "Poster",
    "Change — convertisseur",
    "v1.2 draft",
    "a".repeat(MAX_PROJECT_NAME_LENGTH),
  ])("accepts %j", (name) => {
    expect(checkProjectName(name)).toBeUndefined();
  });

  test.each([
    "",
    "   ",
    " Poster",
    "Poster ",
    "a/b",
    "a\\b",
    "a:b",
    "a*b",
    "a?b",
    'a"b',
    "a<b",
    "a>b",
    "a|b",
    "a\u0000b",
    "a\nb",
    "a\u007fb",
    ".hidden",
    "..",
    "trailing.",
    "a".repeat(MAX_PROJECT_NAME_LENGTH + 1),
  ])("refuses %j with a message", (name) => {
    expect(checkProjectName(name)).toEqual(expect.any(String));
  });
});

describe("projectName", () => {
  test("is the last segment without the extension, on either separator", () => {
    expect(projectName("/designs/Poster.opendesign")).toBe("Poster");
    expect(projectName("C:\\designs\\Poster.opendesign")).toBe("Poster");
    expect(projectName("/designs/Poster.opendesign.zip")).toBe("Poster.opendesign.zip");
  });
});
