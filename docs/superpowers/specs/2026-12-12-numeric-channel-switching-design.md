# Numeric channel switching and favorite numbering

**Design record · 2026-12-12 · Retrospective**

This captures the design chosen during discussion and tested with a disposable webOS remote prototype. The first implementation preceded this document. The prototype confirmed that the user's TV browser (Chrome 79) delivers digits. It also exposed focus ring and alignment problems. Final hardware verification is still needed.

## Intent

A viewer should be able to remember a number, type it on the remote and reach the same favorite tomorrow. Someone managing the shared lineup on a phone should be able to move a news channel from 100 to 101 without changing sports channels 200 and 201 or interrupting playback on the TV.

## Approaches

- Position in the saved array makes contiguous numbering cheap. Reordering by drag and drop requires pointer, touch and keyboard handling around interactive cards. Deletion changes subsequent numbers.
- A position dropdown or move buttons simplify rearrangement but still tie channel numbers to list positions.
- **Chosen approach.** The user proposed a numeric field in the existing favorite editor and explicit, sparse numbers. This allows grouped ranges and stable gaps. It puts validation, collision resolution and multi-client synchronization on the server.

No drag controls, categories, per-device numbering, new endpoint, player engine changes or new runtime dependencies are needed. Stream IDs remain authoritative for URLs, focus, history, viewer sessions and playback.

## Shared lineup

Each favorite owns a unique integer `channel_number` from 1 to 9999. Quick Play is ephemeral and unnumbered until promotion. Offline favorites keep their numbers. Deleting or demoting a favorite frees only its own slot. Sort favorites numerically on both dashboards and in the player. Keep the separate Quick Play group in arrival order before favorites in the strip.

On startup, reserve the distinct valid numbers already in `state.json`. In file order, keep the first owner of each explicit number and give missing or duplicate entries the lowest remaining free numbers. A wholly legacy file gets 1, 2, 3 and so on. Save the migrated lineup atomically once without probing, replacing IDs or losing metadata. Restart preserves it. If capacity is exhausted, fail without overwriting the original file.

The existing POST /api/streams and PATCH /api/streams/{id} accept an optional JSON integer. Reject explicit null, strings, booleans, fractions, floats and values outside the range with HTTP 422. Omission keeps an existing assignment. New favorites and promotions default to the highest number plus one, falling back to the first gap when 9999 is taken. An explicit number on a stream remaining ephemeral, a full lineup or a shift past 9999 is a domain error (HTTP 400).

For an explicit move, vacate the edited stream's old number first. The edited stream wins the destination. Move consecutive occupants up one until the first vacancy. Never wrap a collision to 1. The same rules apply to creation and promotion.

| Original lineup | Request | Final assignments |
| --- | --- | --- |
| A100 B200 C201 D205 | A to 101 | A101 B200 C201 D205 |
| A100 B200 C201 D205 | A to 200 | A200 B201 C202 D205 |
| A100 B101 C102 | C to 100 | C100 A101 B102 |
| A100 B9999 | A to 9999 | Reject and retain A100 B9999 |

Serialize lineup writes with persistence. Save the full result, including simultaneous name or quality changes, in one atomic file replacement. A rejected or failed change must leave the previous lineup intact and emit no partial update. Clients reading during a cascade must never see two owners of a number. Broadcast one existing WebSocket snapshot for renumbering or a cascade. Single additions and routine updates can use existing incremental events. Reconnecting clients get the authoritative lineup. Preserve playback and the focused stream by ID as cards move.

## Editing

Both dashboards use Add Favorite and Edit Favorite. Offer a labeled numeric keyboard text field with a visible automatic suggestion when creating. Blank is automatic on creation. On edit show the current number and require a valid value. Reject signs, whitespace, scientific notation, decimals, leading zeros and out-of-range values. Show the validation problem inline and prevent submission. A valid collision gives an advisory count of channels that will move. Preview recalculates with live favorites, excludes the edited ID and preserves unsaved input. Omit untouched numbers so saving another field cannot reverse a concurrent renumber. The server resolves races at save time. Surface server errors in the open form.

Use existing input and focus classes. TV row traversal goes from URL to Name, Channel number, Quality and actions. Text editing retains the cursor and digits. Keep numbers legible on Standard cards, TV cards and spotlight, the player header and strip. Do not label Quick Play as a numbered favorite.

## Remote behavior

TV Home and the TV player accept remote digits, top-row and numpad keys, including legacy key codes 48–57 and 96–105. Ignore repeats, modified shortcuts, text entry and composition. Suspend tuning for Home modal dialogs (Add/Edit Favorite, Delete confirmation) and the Home and OSD quality pickers. Keep numeric tuning, 0 recall and CH+/CH− active on player terminal error overlays (such as offline or unavailable quality) so viewers are never trapped on a failed channel; D-pad controls on those overlays continue to work normally when no digits are pending. Standard Mode retains its existing editing and keyboard behavior.

- Show pending digits in a noninteractive status overlay clear of the header. A complete number with no longer match tunes immediately. With 1 and 100 available, 1 waits for OK or 1.5 seconds after the latest digit. Four digits finish entry.
- Back cancels pending entry before the underlying control sees it. Directional navigation, user focus changes, losing window focus or leaving the view cancels the timer; unmounting an OSD control when a stream transitions to a terminal error mid-entry does not drop pending digits. An invalid entry shows a temporary error and leaves playback alone. An invalid prefix continues buffering through the fourth digit, OK or 1.5 seconds of inactivity, whichever comes first. A trailing zero within this sequence cannot recall another stream. Back cancels it and the next digit starts fresh.
- Resolve the target against current data. A standalone 0 recalls the previous distinct stream by ID for this app session, including the last viewed stream from Home. If unavailable, show feedback and keep the current view.
- Use TV Home's existing fullscreen watch path and the player's replace-history switch path. Browser denial of fullscreen must not block playback. In the player CH+ advances and CH− goes backward through the strip, including Quick Play and from terminal error overlays, skipping gaps and wrapping. Do not reopen an already playing stream.

## Compatibility and acceptance

Keep the Chrome 68 build and CSS targets for webOS. Reuse box-shadow focus rings, physical offsets, grid spacing and existing carousel behavior. Avoid outline offsets and flex gap. Test the server with real temporary state and sockets, the React views with keyboard events and controlled timers, and two browser clients with live test playback. A webOS user agent in modern Chromium exercises mode selection only. On the physical TV, check input, 1.5-second timing, Back, CH keys, fullscreen, four-digit labels, ring clearance and editor alignment.
