/** What the calls name of a design: a page, an artboard on it with a Text in it, and a comment on that. */
export type NamedInCalls = {
  pageId: string;
  artboardId: string;
  textId: string;
  commentId: string;
  /** One its caller has open there, or any other. */
  transactionId: string;
};

/**
 * A call of every tool a server of several projects serves (#123), each of which does something on a
 * design that has what it names. What says its project (`ToolDefinition.namedBy`) is left out: the
 * tests of access add it, or not. A new tool gets its call here, or they fail.
 */
export function everyCall({
  pageId,
  artboardId,
  textId,
  commentId,
  transactionId,
}: NamedInCalls): Readonly<Record<string, Record<string, unknown>>> {
  const name = "Made";
  const text = "Made";
  return {
    insert_html: { parent: artboardId, html: "<p>Made</p>" },
    add_image: { source: "data:image/png;base64,AAAA" },
    set_styles: { nodeIds: [artboardId], style: "padding: 1px" },
    set_text: { nodeId: textId, text },
    set_text_styles: { nodeId: textId, start: 0, end: 1, style: "color: #111111" },
    set_svg: { nodeId: textId, markup: "<svg></svg>" },
    move_nodes: { nodeIds: [textId], parent: artboardId },
    delete_nodes: { nodeIds: [artboardId] },
    create_page: { name },
    create_artboard: { pageId, name, width: 9, height: 9 },
    get_tree: {},
    get_node: { nodeId: artboardId },
    screenshot: { nodeId: artboardId },
    export_html: { nodeId: artboardId },
    get_jsx: { nodeId: artboardId },
    get_tailwind: { nodeId: artboardId },
    get_computed_styles: { nodeIds: [artboardId] },
    lint: { nodeId: artboardId },
    render_breakpoints: { artboardId },
    render_modes: { artboardId },
    get_accessibility_tree: { nodeId: artboardId },
    get_tokens: {},
    set_token: { name: "--made", type: "color", value: "#111111" },
    set_tokens: { tokens: [{ name: "--made", type: "color", value: "#111111" }] },
    delete_token: { name: "--ink" },
    add_mode: { name },
    rename_mode: { name: "default", newName: name },
    delete_mode: { name: "default" },
    move_mode: { name: "default", index: 0 },
    duplicate_nodes: { nodeIds: [artboardId] },
    create_variants: { artboardId, count: 1 },
    set_node_props: { nodeIds: [artboardId], name },
    rename_page: { pageId, name },
    delete_page: { pageId },
    move_page: { pageId, index: 0 },
    find_nodes: { text: "Hello" },
    get_guide: {},
    get_document_info: {},
    get_notes: {},
    set_notes: { text },
    open_file: {},
    create_file: { name },
    list_files: {},
    get_selection: {},
    start_working_on_nodes: { nodeIds: [artboardId] },
    finish_working_on_nodes: {},
    undo_my_changes: {},
    undo_comment_changes: { commentId },
    checkpoint: { name },
    list_checkpoints: {},
    begin_transaction: {},
    get_transaction_diff: { transactionId },
    commit_transaction: { transactionId },
    rollback_transaction: {},
    wait_for_changes: { timeoutMs: 0 },
    get_comments: {},
    claim_comment: { commentId },
    release_comment: { commentId },
    reply_to_comment: { commentId, text },
    resolve_comment: { commentId },
  };
}
