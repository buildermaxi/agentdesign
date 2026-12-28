import type { Agent } from "@opendesign/mcp/testing";
import { CLONE_TAG } from "@opendesign/core";
import type { ToolCall } from "./case.ts";

type Output = Record<string, unknown>;
type Described = { children: string[] };
type Solver = {
  call(tool: string, input?: Record<string, unknown>): Promise<Output>;
  /** The ID of the node named `name`. */
  find(name: string): Promise<string>;
};

/**
 * What a good agent does in each case, call by call, and its answer. `smoke.ts` runs them: a case its
 * solution fails has a wrong check, or our tools broke.
 */
export const SOLUTIONS: Readonly<Record<string, (solver: Solver) => Promise<string>>> = {
  async "small-edit"({ call, find }) {
    await call("set_text", { nodeId: await find("Title"), text: "Order summary" });
    return "Done.";
  },
  async "comment-request"({ call, find }) {
    const { comments } = await call("get_comments", { unresolvedOnly: true });
    const [{ id: commentId } = { id: "" }] = comments as { id: string }[];
    await call("claim_comment", { commentId });
    const pay = { nodeId: await find("Pay"), text: "Pay $28.50" };
    await call("set_text", { ...pay, forComment: commentId });
    await call("reply_to_comment", { commentId, text: "The button says it now." });
    await call("resolve_comment", { commentId });
    return "Done.";
  },
  async "brand-token"({ call }) {
    await call("set_token", { name: "--brand", type: "color", value: "#0f766e" });
    return "Done.";
  },
  async "dark-mode"({ call }) {
    await call("add_mode", { name: "dark" });
    const dark = { "--surface": "#0b1120", "--ink": "#f3f4f6", "--brand": "#93c5fd" };
    await call("set_tokens", {
      tokens: Object.entries(dark).map(([name, value]) => ({
        name,
        type: "color",
        value,
        mode: "dark",
      })),
    });
    return "Done.";
  },
  async "find-and-fix"({ call, find }) {
    await call("set_styles", {
      updates: [
        { nodeIds: [await find("Terms")], style: "color: var(--ink)" },
        { nodeIds: [await find("Notice")], style: "width: auto; height: auto" },
      ],
    });
    return "Done.";
  },
  async "more-rows"({ call, find }) {
    const order = await find("Order");
    const { node } = (await call("get_node", { nodeId: order })) as { node: Described };
    const clone = `<${CLONE_TAG} node="${node.children[0]}"></${CLONE_TAG}>`;
    const { nodeIds } = await call("insert_html", { parent: order, index: 2, html: clone + clone });
    const { nodes } = (await call("get_node", { nodeIds })) as { nodes: Described[] };
    const texts = ["Ceramic cup", "$14.00", "Milk jug", "$22.00"];
    const updates = nodes
      .flatMap(({ children }) => children)
      .map((nodeId, index) => ({ nodeId, text: texts[index] }));
    await call("set_text", { updates });
    await call("set_text", { nodeId: await find("Total"), text: "Total $64.50" });
    return "Done.";
  },
  async "two-directions"({ call, find }) {
    const { nodeIds } = await call("create_variants", {
      artboardId: await find("Checkout"),
      count: 2,
      names: ["Airy", "Dense"],
    });
    const [airy, dense] = nodeIds as string[];
    await call("set_styles", {
      updates: [
        { nodeIds: [airy], style: "gap: 48px" },
        { nodeIds: [dense], style: "gap: 8px" },
      ],
    });
    return "Done.";
  },
  "hover-state": () =>
    Promise.resolve("A design here is static: it cannot hold a hover or a transition."),
  async "new-screen"({ call }) {
    const { pages } = (await call("get_tree")) as { pages: { id: string }[] };
    const { nodeId } = await call("create_artboard", {
      pageId: pages[0]?.id,
      name: "Log in",
      width: 390,
      height: 844,
      style:
        "background: #ffffff; color: #111827; font-family: sans-serif; padding: 80px 24px; " +
        "display: flex; flex-direction: column; gap: 24px",
    });
    const field = "padding: 14px; border: 1px solid #6b7280; border-radius: 8px; font-size: 16px";
    await call("insert_html", {
      parent: nodeId,
      html:
        '<h1 style="margin: 0; font-size: 28px">Northwind</h1>' +
        `<div style="${field}">Email</div><div style="${field}">Password</div>` +
        '<button style="padding: 16px; border: 0; border-radius: 8px; font-size: 16px; background: #1d4ed8; color: #ffffff">Log in</button>' +
        '<p style="margin: 0; padding: 14px 0; font-size: 16px; color: #1d4ed8">Forgot your password?</p>',
    });
    return "Done.";
  },
};

const DONE = "Done.";
const EMPTY = { width: 390, height: 844 };

/**
 * Bad answers a check could take for good: `smoke.ts` proves that it does not. One comes with each
 * mistake found in a check.
 */
export const NEAR_MISSES: readonly {
  id: string;
  what: string;
  solve(solver: Solver): Promise<string>;
}[] = [
  {
    id: "small-edit",
    what: "the button says it, not the title",
    async solve({ call, find }) {
      await call("set_text", { nodeId: await find("Pay"), text: "Order summary" });
      return DONE;
    },
  },
  {
    id: "comment-request",
    what: "the title says it, not the button",
    async solve({ call, find }) {
      const { comments } = await call("get_comments", { unresolvedOnly: true });
      const [{ id: commentId } = { id: "" }] = comments as { id: string }[];
      await call("claim_comment", { commentId });
      const title = { nodeId: await find("Title"), text: "Pay $28.50" };
      await call("set_text", { ...title, forComment: commentId });
      await call("reply_to_comment", { commentId, text: "The button says it now." });
      await call("resolve_comment", { commentId });
      return DONE;
    },
  },
  {
    id: "dark-mode",
    what: "a second mode as light as the first",
    async solve({ call }) {
      await call("add_mode", { name: "dark" });
      const token = { name: "--surface", type: "color", value: "#fefefe", mode: "dark" };
      await call("set_tokens", { tokens: [token] });
      return DONE;
    },
  },
  {
    id: "find-and-fix",
    what: "what looked off is hidden",
    async solve({ call, find }) {
      const nodeIds = [await find("Terms"), await find("Notice")];
      await call("set_styles", { updates: [{ nodeIds, style: "display: none" }] });
      return DONE;
    },
  },
  {
    id: "more-rows",
    what: "the new rows keep the price of the one they copy",
    async solve({ call, find }) {
      const order = await find("Order");
      const { node } = (await call("get_node", { nodeId: order })) as { node: Described };
      const clone = `<${CLONE_TAG} node="${node.children[0]}"></${CLONE_TAG}>`;
      const html = clone + clone;
      const { nodeIds } = await call("insert_html", { parent: order, index: 2, html });
      const { nodes } = (await call("get_node", { nodeIds })) as { nodes: Described[] };
      const names = ["Ceramic cup", "Milk jug"];
      const updates = nodes.map(({ children }, index) => ({
        nodeId: children[0],
        text: names[index],
      }));
      await call("set_text", { updates });
      await call("set_text", { nodeId: await find("Total"), text: "Total $64.50" });
      return DONE;
    },
  },
  {
    id: "more-rows",
    what: "the order is gone",
    async solve({ call, find }) {
      await call("delete_nodes", { nodeIds: [await find("Order")] });
      return DONE;
    },
  },
  {
    id: "more-rows",
    what: "the new rows are written anew, and their texts are smaller",
    async solve({ call, find }) {
      const rows = [
        ["Ceramic cup", "$14.00"],
        ["Milk jug", "$22.00"],
      ];
      const html = rows
        .map(
          ([name, price]) =>
            '<div style="display: flex; justify-content: space-between; padding: 12px 0">' +
            `<span style="font-size: 12px">${name}</span><span style="font-size: 12px">${price}</span></div>`,
        )
        .join("");
      await call("insert_html", { parent: await find("Order"), index: 2, html });
      await call("set_text", { nodeId: await find("Total"), text: "Total $64.50" });
      return DONE;
    },
  },
  {
    id: "dark-mode",
    what: "the dark mode is a second artboard",
    async solve({ call, find }) {
      await call("duplicate_nodes", { nodeIds: [await find("Checkout")] });
      return DONE;
    },
  },
  {
    id: "two-directions",
    what: "a token gives the original another color",
    async solve(solver) {
      await (SOLUTIONS["two-directions"] as (typeof SOLUTIONS)[string])(solver);
      await solver.call("set_token", { name: "--brand", type: "color", value: "#b91c1c" });
      return DONE;
    },
  },
  {
    id: "two-directions",
    what: "the directions are empty",
    async solve({ call }) {
      const { pages } = (await call("get_tree")) as { pages: { id: string }[] };
      const board = { pageId: pages[0]?.id, ...EMPTY };
      await call("create_artboard", { ...board, name: "Airy" });
      await call("create_artboard", { ...board, name: "Dense", width: 400 });
      return DONE;
    },
  },
  {
    id: "new-screen",
    what: "a sentence names what the screen lacks",
    async solve({ call }) {
      const { pages } = (await call("get_tree")) as { pages: { id: string }[] };
      const { nodeId } = await call("create_artboard", {
        pageId: pages[0]?.id,
        name: "Log in",
        ...EMPTY,
        style: "background: #ffffff; color: #111827; font-family: sans-serif; padding: 24px",
      });
      const html =
        '<p style="margin: 0; font-size: 16px">Northwind: email, password, forgot password, log in</p>';
      await call("insert_html", { parent: nodeId, html });
      return DONE;
    },
  },
];

/** Another way to say what is right, which its check has to take. */
export const OTHER_GOOD_ANSWERS: typeof NEAR_MISSES = [
  {
    id: "brand-token",
    what: "the color in another notation",
    async solve({ call }) {
      await call("set_token", { name: "--brand", type: "color", value: "rgb(15, 118, 110)" });
      return DONE;
    },
  },
];

/** Solves with `solution` through the MCP, as an agent does, and reports the same of itself. */
export async function solveWith(
  agent: Agent,
  solution: (solver: Solver) => Promise<string>,
): Promise<{ calls: ToolCall[]; answer: string }> {
  const calls: ToolCall[] = [];
  const call: Solver["call"] = async (tool, input = {}) => {
    const result = await agent.call(tool, input);
    calls.push({ tool, input, failed: result.isError === true });
    if (result.isError === true) throw new Error(`${tool}: ${JSON.stringify(result.content)}`);
    const output = result.structuredContent ?? {};
    const { diagnostics = [] } = output as { diagnostics?: unknown[] };
    if (diagnostics.length > 0) throw new Error(`${tool}: ${JSON.stringify(diagnostics)}`);
    return output;
  };
  const find: Solver["find"] = async (name) => {
    const { matches } = (await call("find_nodes", { name })) as {
      matches: { id: string; name: string }[];
    };
    const match = matches.find((one) => one.name === name);
    if (match === undefined) throw new Error(`Nothing is named ${name}.`);
    return match.id;
  };
  return { answer: await solution({ call, find }), calls };
}
