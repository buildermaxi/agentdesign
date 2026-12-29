import type { Connection } from "./connection.ts";

/** The `code` topic of the guide: what get_jsx and get_tailwind write, and what they count on (#6). */
export function codeTopic({ writes }: Connection): string[] {
  return [
    "# Handing a design to a codebase",
    "get_jsx and get_tailwind write a node and what it holds as a React component with no props, named " +
      "after the node. Both render what the canvas shows. Take the form the codebase uses, then " +
      "split it into its components and write its own names, data and handlers in.",
    "",
    "## The result",
    "- **`code`**: a module that exports the component. Every style is on its element: an " +
      "inline `style` object with string values, or Tailwind CSS 4 classes.",
    "- **`css`**: with `var` (the default of `tokens`), a `:root` rule with each token the code uses, and " +
      "those they point to, as they are in `mode`. Put it in a stylesheet of the page. For another mode, " +
      "ask again with that `mode`: `css` changes, and `inherited` where a token counts from what is " +
      "around it (`font-size: 125%`). With `resolved`, the values are in the code and " +
      "there is no `css`.",
    `- **\`assets\`**: each image the code shows, as \`{ file, src }\`: \`image-9f86d081884c\` is the name ` +
      "in the code, always the same for an image, and `src` its `asset://` reference here. Put the " +
      "images in the codebase and replace each name with the image's path there.",
    "- **`hidden`**: the hidden nodes, left out with all they hold. " +
      `${writes ? "Show one (set_node_props) to have its code; a" : "A"} component of a hidden node renders nothing.`,
    "- **`inherited`**: for a node inside an artboard, the text styles it takes from the nodes " +
      "around it, a line they draw under it included. They are not in the code: set them on the element " +
      "that holds the component, or export the artboard.",
    "- **`unsupported`** (get_tailwind): styles no class can hold, such as a font whose name has a " +
      "quote. They are in the element's `style`, so nothing is missing.",
    "- **`renamed`** (get_tailwind): the document's tokens named as a variable of Tailwind's own utilities " +
      "(`--tw-…`), each with the name the code and `css` have for it.",
    "",
    "## What Tailwind's code counts on",
    "- **The default theme**: `p-4` for 16 px, `rounded-lg` for 8 px, with a root font size of 16 px. In a " +
      "codebase that changes the theme, check the spacing, the radii and the font weights first. A " +
      "document's token named as a theme variable (`--spacing`) takes its place on the page, so the " +
      "code writes that length out instead.",
    "- **Its reset, or none**: Chrome gives a paragraph margins, a button padding, a font and a border. " +
      "The canvas shows them and Tailwind's reset removes them, so they come as classes (`my-[1em]`, " +
      `\`box-content\`, \`[border:revert]\`).${writes ? " Set the property on the node to choose the value yourself." : ""}`,
    "",
    "get_jsx has no such classes: on a page with a reset, those of its elements that leave a property " +
      "to Chrome change with it.",
  ];
}
