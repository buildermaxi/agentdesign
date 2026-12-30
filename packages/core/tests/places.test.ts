import { expect, test } from "bun:test";
import {
  environmentName,
  listedThumbnailPath,
  MAX_LABEL_LENGTH,
  parseListedThumbnail,
  readLabel,
} from "../src/index.ts";

const STUDIO = "https://design.example.com";
const LAB = "http://localhost:8080";

const named = (studio: string | null, lab: string | null) => {
  const servers = [
    { origin: STUDIO, label: studio },
    { origin: LAB, label: lab },
  ];
  return [STUDIO, LAB, "https://new.example"].map((origin) => environmentName(servers, origin));
};

test("a server is called as the person says, else by its address, and two of one name are told apart", () => {
  expect(named(null, null)).toEqual(["design.example.com", "localhost:8080", "new.example"]);
  expect(named("Studio", null)).toEqual(["Studio", "localhost:8080", "new.example"]);
  expect(named("Work", "Work")).toEqual([
    "Work (design.example.com)",
    "Work (localhost:8080)",
    "new.example",
  ]);
});

test("a name is a line of text, and a blank one is none", () => {
  expect([readLabel(" Studio "), readLabel("  "), readLabel(null)]).toEqual(["Studio", null, null]);
  for (const value of ["a\nb", "x".repeat(MAX_LABEL_LENGTH + 1), 3, undefined]) {
    expect(readLabel(value)).toBeUndefined();
  }
});

test("the address of a thumbnail says whose it is, and nothing else is one", () => {
  const hash = "ab".repeat(32);
  for (const place of [null, { origin: STUDIO, project: "5a0b" }, { origin: LAB, project: "1" }]) {
    expect(parseListedThumbnail(listedThumbnailPath(place, hash))).toEqual({ place, hash });
  }
  const origin = encodeURIComponent(STUDIO);
  for (const target of [
    `/listed/${hash}`,
    "/listed/this/x",
    `/listed/that/${hash}`,
    `/listed/${origin}/../${hash}`,
    `/listed/${origin}/5a0b/more/${hash}`,
    `/listed/%E0%A4%A/5a0b/${hash}`,
    `/listed/this/${hash}?x`,
    `/other/this/${hash}`,
  ]) {
    expect(parseListedThumbnail(target)).toBeUndefined();
  }
});
