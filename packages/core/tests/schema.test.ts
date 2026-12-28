import { describe, expect, test } from "bun:test";
import { readSchemaVersion, SCHEMA_VERSION } from "../src/index.ts";

describe("readSchemaVersion", () => {
  test("accepts a file at the current schema version", () => {
    const file: unknown = JSON.parse(`{ "schema": ${SCHEMA_VERSION}, "nodes": {} }`);

    expect(readSchemaVersion(file)).toEqual({ ok: true, version: SCHEMA_VERSION });
  });

  test("rejects a file written by a newer build", () => {
    const result = readSchemaVersion({ schema: SCHEMA_VERSION + 1 });

    expect(result).toMatchObject({ ok: false, reason: "too-new" });
  });

  test.each([null, "{}", {}, { schema: "1" }, { schema: 0 }, { schema: 1.5 }])(
    "rejects %p as not an .opendesign file",
    (input) => {
      expect(readSchemaVersion(input)).toMatchObject({ ok: false, reason: "invalid" });
    },
  );
});
