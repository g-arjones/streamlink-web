# Save probe metadata when adding a favorite

**Design draft · 2026-12-19 · For review**

## Intent

In Standard and TV modes, a viewer who probes a URL in Add Favorite should see the same stream information after saving and reloading, without having to press Refresh or start playback. Saving a URL without probing must remain possible, even when the stream is offline.

Today the [modal preview](2026-12-05-tv-first-frontend-design.md) supplies a suggested name and quality options. Only the form fields reach the server. This design extends the [create request](2026-12-05-stateless-per-viewer-streaming-design.md) and preserves the rule that creating a favorite makes no upstream request.

## Approaches

- **Chosen — reuse the successful preview.** Send the metadata with the existing create request. This preserves what the viewer saw and adds no round trip. The modal must track which URL produced the preview. The server receives a client-supplied snapshot that can become stale.
- **Rejected — probe again on Save.** A second lookup could return fresher information, but adds latency and another chance for an upstream failure after a successful preview.

## From Probe to Save

The following rules apply only to Add Favorite. Compare URLs exactly after trimming surrounding whitespace, including the path, query and fragment in the comparison.

| Event | Expected behavior |
| --- | --- |
| Probe succeeds for the current URL | Show the result and retain it with the URL used for the request. Use the existing quality selection rules. Keep the selected default quality separate from the list of available qualities. |
| Name is blank when the result arrives | Suggest the first nonblank author, then title. If both are absent, leave it blank for the existing server fallback. Preserve a manual name, including one typed while waiting. |
| URL changes | Immediately invalidate the preview, its quality options and any pending probe for the previous URL. Preserve the editable name and selected quality as form values. Changing A → B → A requires a fresh probe to attach metadata. |
| An obsolete request succeeds or fails | Ignore it entirely, including changes to name, quality, error and busy state. Only the latest request in the current modal session and URL revision can update the form. Closing and reopening starts a new session. |
| Save without a successful result | Submit the ordinary create request. A failed or pending first probe never blocks saving or triggers a retry. |
| Save with a valid preview | Include the last successful result for the current URL at submission time. A pending or failed retry for that same URL leaves the previous successful preview available. A late response cannot change the submitted favorite or trigger a follow-up write. |

## Create contract and storage

The proposed contract adds optional `last_metadata` to `CreateStreamRequest` in TypeScript and Python. Omission or null keeps today's `last_metadata = null` behavior. For a matching preview, send the existing `StreamMetadata` returned by `POST /api/probe` alongside `name`, `url`, `quality` and the optional `channel_number`.

Keep `plugin`, `title`, `author`, `category` and `available_qualities`. Preserve the existing source `id` and original `probed_at` as part of that record. The source ID never determines the favorite ID. Missing optional values stay null. An empty quality list uses the existing picker fallbacks. No description or platform tag list is collected. The badges continue to represent plugin, author and category.

The modal checks URL association because the probe response carries no URL. The server validates the supplied structure using the existing metadata schema. Invalid shapes follow normal request validation (HTTP 422). Treat the snapshot as display data and quality hints. It gives no assurance of current availability and cannot override the submitted name, URL, channel or default quality.

Create the favorite with this metadata in the same `state.json` save as its channel assignment. Publish only after persistence succeeds. The create response, WebSocket update or lineup snapshot, and subsequent stream list must agree on `last_metadata`. Existing favorites with populated, null or missing metadata load unchanged. No migration, backfill or startup probe is required.

## Boundaries and acceptance

Edit continues to preserve cached metadata for the same URL and clear it on a URL change. Its preview stays local. Refresh and playback retain their existing ability to replace cached metadata. Quick Play, platform integrations and dashboard layouts are unchanged.

- Probe once, enter a custom name, select a quality and save. Verify one probe and one create, with no additional lookup. Both dashboards show the custom name and stream title. Reopening the favorite shows the original badges and quality options, including after a server restart.
- Save with only some fields available. Show only available badges and retain the existing subtitle fallbacks. Save without probing using an older client and verify a null cache.
- Delay the response for A, change to B and save B with and without its own successful probe. Verify that A cannot populate B's preview or cache. Repeat with A → B → A and with a closed and reopened modal.
- Verify that a later Refresh can replace the initial snapshot and that editing still follows the existing URL invalidation rules.
