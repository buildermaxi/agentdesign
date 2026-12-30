# Editing a design that lives elsewhere

How a page edits a design that a host has, 150 ms away or more, without waiting for it: nothing the person does
needs an answer to show. The app's pages edit the same way, on the server of their window. The prototype that showed
it could be done is gone; its rules are these. The messages: [server.md](server.md#the-sync-protocol).

| File | Role |
|---|---|
| `packages/core/src/shared-document.ts` | the document shown: the one the host confirmed, and what it has not answered run on top |
| `packages/core/src/edit.ts` | what a view asks for, how both sides run it again, and what a conflict is |
| `packages/core/src/sync-client.ts` | sends it once, whatever the link does, and keeps what was refused |
| `packages/server/src/document.ts`, `reservation.ts` | runs it as one gesture of the session; makes agents wait meanwhile |
| `packages/server/src/sync-hub.ts` | who edits, and the answers already given |
| `packages/ui/src/browser.ts`, `sharing.tsx` | the page: the renderer on such a document, and what it says of it |

Tests: `packages/server/tests/shared-editing.test.ts` has several views on the real host, on a clock it moves, with 40
random runs; `packages/ui/tests/latency.test.ts` has the real editor in the page, on a host by the same rules, with 40
more. All end with the same bytes on both sides, the same canvas, a selection of nodes that exist, and every word typed
in the history or a draft. `packages/server/tests/smoke/browser.ts` does it in a real browser with an input method.

## How it works

1. A gesture begins: the view sends `reserve` and goes on. From its arrival, agents' writes wait at the host, up to
   `AGENT_WAIT_MS` with the save of the gesture included, then get `busy` and never land. Reads do not wait: they see the last change the host made.
2. Each command runs in the view at once. Nothing is sent for a move or a key, but `reserve` again every 2 s of input:
   without it, the host ends the hold after 6 s (`RESERVATION_MS`). A view that hangs stops nobody for longer.
3. The gesture ends: an `edit` carries its commands and `base`, the last change the view had seen. Commands that a later
   one repeats on the same things (a move of a drag) are left out, when the document is the same without them. Escape or
   Undo sends `release` instead, and the host never hears of the commands.
4. The host runs the commands as one gesture of the session: all or none, one history entry, by the human, at its own
   time. The numbered `change` it sends is what the view has already: nothing moves.

The next gesture does not wait for that answer: it can use a node the host does not have yet. A command outside a
gesture is an edit of its own; those less than 250 ms apart are one history entry, if nothing came
between them at the host and the one before was made.

An Undo or a Redo outside a gesture is the one thing that shows when the answer comes: the history is the host's.

### One editor

One view edits a design at a time; the others follow it, and say so with an "Edit here" button. The first to come with
`write` edits. It stays the editor when its link is lost and comes back, unless another view asked meanwhile. The one
that loses it stops where it is: its gesture is taken back and kept as a draft, and what it had sent and the host had
not made is refused (`not-editing`).

### IDs

An ID is `<counter>-<view><n>`: a page draws a suffix of six characters for each design it opens, the client numbers its
operations, and the counter starts at 1 **in each operation**. Both sides make the same IDs from the same commands,
with nothing to agree on. A cancelled operation only uses up its number. Running an operation again gives the same IDs,
so the selection, the text being typed and the drag stay on their nodes. Each command carries the IDs it made: the host
refuses an edit that would make others.

This relies on a rule of `core`: a refused command uses no ID.

### Conflicts

A change of someone else reaches the view in a gesture only if it was made before the reservation arrived. The view
goes back to the confirmed document, applies the change, runs its operations again, and changes on the canvas only what
differs in the end: the text editor and its caret are not touched. It is a conflict when:

- a command of the gesture is now refused (the frame of the new text is gone);
- the gesture writes a path the change wrote, or one inside or around it;
- a command copies other nodes than the first time, or in another order. The nodes of a copy get their IDs in document
  order: with a node added first in the original, the copy of the title would have the ID of another node, and an edit
  of it would change that one. So each command carries the list of the nodes it copied.

On a conflict the agent's change stays. The gesture stops and becomes a **draft**, with its commands. It is never
applied again on its own: the person chooses, as below.

The view decides for the open gesture. For what it has sent, the host decides, with the same function, against every
change after `base` that the view had not seen. A reservation does not replace this check: the agent may have written
just before it arrived. The view knows what the host will refuse, and stops showing it as soon as the agent's change
comes: what the person does next is over what they see, never over an agent's change that their own edit hid.

A field of the panels sends what was typed once it is left, over the value it then shows. The project notes are a whole
text, which an agent replaces in one write (`set_notes`), so they have a rule of their own (`notes-draft.ts`): changed
since the typing began, both texts show, and nothing is sent until the person keeps one. Notes sent at the same time as an
agent's are a conflict like any other, and a draft.

An Undo or a Redo asked before someone else's change was seen is refused (`stale`), so it never takes back something the
person has not seen. So is one asked over an edit of theirs that was then refused: it would take back the one before.
The view's own operations are no such change: a quick series of Undos each count. A commit
is stricter, since the view does not show an Undo before its answer: a text edited in that time is a draft if the Undo
changed it.

### Both versions, and the choice

What is compatible is applied with no question: only a draft asks. `SharedDocument.overlap` says how the first one stands
against the design **as it is now**, each time that changes, so a choice is never made on something out of date:

- **Someone else changed the same thing**: what the person made and what is there show side by side in a card at that
  layer, on the canvas. The bar over the design says it too, and "Show both" leads there. The card takes no focus, and moves
  no camera or selection by itself. With no layer to show it at (deleted, hidden, locked, notes, a page), the choice is in the bar.
- **"Keep mine"** makes the commands again over what is there. **"Keep the agent's"** ("Keep what is there" when it was no agent)
  drops the draft and writes nothing: it is there already.
- **"Keep both"** puts the person's text in a copy, right after the agent's. It is offered for a text alone, in the flow of its
  parent. Two values of one property cannot both be, two boards or placed layers would lie one over the other, and a copy
  of a whole tree is no longer the layer they changed.
- **Deleted by the other side**: "Keep mine" brings back what was deleted, with what that was in if it went too, and
  the change. It has new IDs, so the comments of what was deleted stay with no layer. **Moved**: the draft applies where the
  layer is now, unless the person moved it as well; then both places show.
- **May have landed** (`uncertain`, or the file was read again): it is compared first. A draft the design already has is dropped with no
  question, and never made twice; not one it has only by what the person is typing, which they may take back. Else both versions show, and the person looks before it is applied.

Whatever is kept is one edit of the person, which one undo takes back. Drafts are no part of the summary of what agents did
(`docs/server.md`): dismissing it leaves them. They live in the page, and end with it.

A draft nobody wrote over (refused for another reason) has the plain row: its text to copy, "Make it again", "Discard".

### A cut link

The host ends the reservation, so agents do not wait for someone who may be gone. The view goes on. Connected again, it
gives the last change it saw and gets those it missed, then sends again what is still not answered, in the order it was
made, with the same number and the same `base`. Until then it sends nothing else: an operation made just after the link
is back would pass the lost ones, and the older text would win.

- cut after the commit: the change missed is the answer, and nothing is sent again;
- cut before it arrived: it runs now, or is refused if someone wrote the same thing meanwhile;
- arrived twice: the host answers as the first time and runs nothing.

The person goes on meanwhile, with their tab, view, selection and what they type. The canvas says a cut that lasts, then that it is catching
up until all of the above is done: `docs/server.md`, "What is said of a connection".

## Copied layers

Copy, Cut and Paste (⌘C, ⌘X and ⌘V on a Mac, Ctrl elsewhere, and the Edit menu of the app) are for the text of a field when one has the
focus, and for the selected layers when none does. The page hears the events of the clipboard, so the menu, the keys and a browser's own
menu all do the same.

- **A copy is whole**: `packages/core/src/copied-layers.ts`. The clipboard's HTML holds the layers as the export writes them, the value of
  each token they use in the mode shown, and the bytes of their images, 32 MB of them at most. Layers that are more than a paste
  reads (5,000 images, say) are not copied, which is said. Another program pastes their text. It
  names no file, server, project, person, layer ID, comment or note. A paste asks nothing of where the layers are from, which may be closed, signed
  out or away.
- **Images take a while to read**, and an event of the clipboard does not wait. The copy is first written without them, then again once they are
  read, unless something else was copied since. A paste of the first one waits for the second. The source closed meanwhile, it
  goes on without, and says so. They are read at the view's own addresses, so with the access the person has there, and are added to the
  target's library as an image that is dropped is.
- **A cut deletes last**: once the clipboard has the whole copy, wherever the person is by then, as a server gives only the images its
  design still uses. The layers stay, and the canvas says why, when an image that is there could not be copied, when something else was
  copied since, or when they are no longer what was copied, or where: someone else changed them. A server gives an image once it
  knows that the design uses it, so while the person's last changes are on their way, its "not found" is asked again.
- **A token is kept by name when the target has one of that name and type**, with the target's value: the layers follow the design they are
  in, and the canvas says when the value is another. Any other is written in place, as the value of the mode that was shown; when it
  had others in other modes, that is said too.
- **What did not come is said**, a line for each image and each font, by the name of its layers. A paste made since does not hide it.
- **An image is added when the target's library lacks it**, even one its design already names, whose place was empty.
- **Where it goes**: an artboard, on the page. Other layers go beside those they were copied from or last pasted as, when these are still what is
  selected; else in the selected frame, or after the selected layer. With nothing selected, on the page.
- **A paste is one history entry, and so is a cut**. Who may only look can copy.
- **What a clipboard holds is anyone's to write**: it is checked whole, then goes through the import as any HTML does.

Limits: what layers inherit from the frame they were in (a color, a font) stays there. In a browser, the page must stay in front until its
images are read, or the clipboard keeps the copy without them, which is said, and a cut leaves its layers. What another program copies
in that time, a page that is still in front cannot know: the copy takes its place. Signing out does not empty the computer's clipboard.

## Measured

`bun run latency` drives the page in real Chromium with real input, its host 0 then 150 ms away. Three
runs on 2026-12-27: AMD Ryzen 7 H 255, Linux x64, Electron 45.7.0, Xvfb, 60 Hz. Lowest and highest value. A paint is the
second frame after the canvas changed, as in `bun run perf`.

| | Text, 0 ms | Text, 150 ms | Alt-drag, 0 ms | Alt-drag, 150 ms |
|---|---:|---:|---:|---:|
| Frames in the first round trip | – | 9 | – | 9 |
| Longest gap between them (ms) | – | 20.9–21.7 | – | 17.0–17.6 |
| Changes on screen in that time | – | 12–14 | – | 9 |
| Input to paint, median (ms) | 20.0–20.7 | 18.7–19.6 | 18.9–19.1 | 18.8 |
| Input to paint, worst (ms) | 45.5–48.3 | 44.5–45.8 | 36.4–37.0 | 35.4–36.6 |
| Messages before the commit | 2 | 2 | 2 | 2 |
| Size of the commit (bytes) | 394 | 394 | 363 | 363 |

The distance changes nothing. The two messages are the reservation and the new selection. The prototype, an editor with
no panels around it, had the same medians (20 and 17 ms), a worst paint of 30 and 19 ms, and commits of 1.9 and 3.5 KB,
as they still held every step.

The command writes the whole trace to `latency-report.json`. It fails when an edit waits for the network or when the
two sides differ. It also cancels a creation and makes another, writes as an agent before the reservation, and cuts the
link after a commit.

## Limits

- **Any change to which nodes the original holds**, or to their order, makes a copy not yet confirmed a draft. Keeping
  it needs IDs that follow the node copied, not the order.
- **A place is an index**, read again over the change: beside a node an agent added, a new text may be one place away
  from where it was put.
- **Styled text** is sent key by key: the steps of rich typing do not repeat one another.
- **A change that comes in a gesture** copies nothing, but runs the gesture's commands again: a long drag costs its
  length, once per change. Only those that came before the reservation did.
- **Drafts and what has no answer yet live in the page.** It asks before it is left with some, and a tab closes once the
  host answered; a crash of the browser loses them.
