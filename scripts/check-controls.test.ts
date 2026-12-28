import { describe, expect, test } from "bun:test";
import { checkControls } from "./check-controls.ts";

const CSS = `
/* .commented { border: 0; background: none; } */
.box { height: 20px; border: 1px solid #ccc; background: #fff; }
.grouped,
.other { border: 0; background-color: transparent; }
.color-only { color: red; background: blue; border-color: green; }
.width-only { width: 260px; }
.edge { border-style: solid; }
.fill { background: url("data:image/svg+xml,{};"); }
.hovered:hover { border: 0; background: none; }
.inside .nested { border: 0; background: none; }
.pair.active { border: 0; background: none; }
.unnested { color: red; &:hover { border: 0; background: none; } }
.parent :is(.x, .listed, :not(.y)) { border: 0; background: none; }
.quoted::after { content: "\\"{"; }
.mixed::after { content: '"'; }
.after-quotes { border: 0; background: none; }
@media (width > 1px) { .wide { border: 0; background: none; } }
`;

/** The messages for `markup`, put on the second line of a component. */
async function messages(markup: string): Promise<string[]> {
  const problems = await checkControls(
    { "a.tsx": `export const A = (p: any) => (\n  ${markup}\n);` },
    CSS,
  );
  expect(problems.every((one) => one.file === "a.tsx" && one.line === 2)).toBe(true);
  return problems.map((one) => one.message);
}

describe("check-controls", () => {
  test.each([
    ["no class", "<button>Go</button>", "<button> has no class"],
    ["no class, closed", "<input value='x' />", "<input> has no class"],
    ["an empty class", '<button class="" />', "<button> has no class"],
    ["a class with no rule", '<select class="ghost" />', "`ghost`, with no rule of its own"],
    ["a commented rule", '<button class="commented" />', "`commented`, with no rule of its own"],
    ["a class that only sets colors", '<button class="color-only" />', "which sets no border:"],
    ["a class that only sets a width", '<input class="width-only" />', "no border and no backgro"],
    ["a rule for a state", '<button class="hovered" />', "`hovered`, with no rule of its own"],
    ["a rule inside another", '<button class="unnested" />', "no border and no background"],
    ["a rule under an ancestor", '<button class="nested" />', "`nested`, with no rule of its own"],
    ["a class in a list of another", '<b><input class="listed" /></b>', "`listed`, with no rule"],
    ["a type that is not a checkbox", '<input type="checkbox x" />', "<input> has no class"],
    ["a rule for two classes", '<button class="pair" />', "`pair`, with no rule of its own"],
    ["a rule in an at-rule", '<button class="wide" />', "`wide`, with no rule of its own"],
    ["a class only code knows", "<button class={p.name} />", "<button> has no class"],
    ["a class built from parts", "<button class={`bo${p.x}`} />", "<button> has no class"],
    ["one branch without", '<button class={p.x ? "box" : "ghost"} />', "`ghost`, with no rule"],
    ["no checkbox for sure", '<input type={p.x ? "checkbox" : "text"} />', "<input> has no class"],
    ["a spread that may replace it", '<button class="box" {...p} />', "<button> has no class"],
  ])("%s fails", async (_name, markup, expected) => {
    const found = await messages(markup);
    expect(found).toHaveLength(1);
    expect(found[0]).toContain(expected);
  });

  test.each([
    ["a class that draws a box", '<button class="box" />'],
    ["a rule shared by several classes", '<input class="grouped" />'],
    ["two classes that draw it together", '<textarea class="edge fill" />'],
    ["a class next to another", '<button class="box color-only" />'],
    ["a rule after quotes in strings", '<button class="after-quotes" />'],
    ["a class always there", "<button class={`box ${p.more}`} />"],
    ["both branches", '<button class={p.x ? "box" : "grouped"} />'],
    ["both classes of a rule", '<button class="pair active" />'],
    ["className", '<button className="box" />'],
    ["a class after a spread", '<button {...p} class="box" />'],
    ["a checkbox", '<input type="checkbox" />'],
    ["a component", "<Button>Go</Button>"],
    ["a comment", "<p>{/* <button> */}a &lt;button&gt;, it's text</p>"],
  ])("%s passes", async (_name, markup) => {
    expect(await messages(markup)).toEqual([]);
  });

  test("the message names the component to use", async () => {
    const found = await messages("<p><button /><input /><select /><textarea /></p>");
    expect(found[0]).toContain("use <Button> (packages/ui/src/controls.tsx)");
    expect(found[1]).toContain("use <TextInput> (packages/ui/src/controls.tsx)");
    expect(found[2]).toContain("use <Select> (packages/ui/src/controls.tsx)");
    expect(found[3]).toContain("add a shared component for it");
  });

  test("each file and line is its own", async () => {
    const found = await checkControls(
      {
        "a.tsx": "export const a = <button />;",
        "b.tsx": "\n\nexport const b = (\n<select />\n);",
      },
      CSS,
    );
    expect(found.map(({ file, line }) => `${file}:${line}`)).toEqual(["a.tsx:1", "b.tsx:4"]);
  });
});
