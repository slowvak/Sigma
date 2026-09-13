# Integration Guide: Sigma as a Tool

Sigma can be integrated into external workflows (like **Ewocs5**) by launching it with specific URL parameters. This "Task Mode" bypasses the volume browser and focuses on a single image and annotation task.

## Authentication comes first

The API is gated. Every `/api/v1` route requires a bearer token, so a task-mode
URL without one loads the viewer and then fails on the first request.

The viewer reads its token from the URL **fragment** — `#token=<jwt>` — because
browsers never transmit a fragment to a server, so the credential cannot appear
in an access log, a `Referer` header, or a proxy trace. Put it last, after the
query string.

Ewocs5 mints one per review with `POST /api/sigma/handoff`
(`ewocs5/server/src/routes/sigma.js`), which returns the launch URL already
assembled:

```jsonc
// POST /api/sigma/handoff   { "taskId": "…", "volume": "/data/…", "mask": "…", "prompt": "…" }
{
  "url": "http://localhost:5275/?volume=…&mode=qc&task_id=…&callback=…#token=eyJ…",
  "token": "eyJ…",
  "expiresInMinutes": 120
}
```

That token is scoped to one task and one volume, expires (`SIGMA_HANDOFF_TTL_MIN`,
default 120 minutes), and is rejected by ewocs5's own auth middleware, so it
cannot be replayed against the rest of that API. `taskId` and `volume` must be
supplied together; omit both for a browse-only session.

For local development against non-patient data, `SIGMA_AUTH_DISABLED=1` on the
image server bypasses the check entirely. Never set it where real patient data
is reachable.

## URL Parameters

| Parameter | Alias | Description |
|-----------|-------|-------------|
| `volume` | `image` | **Required.** Absolute filesystem path to the image (NIfTI or DICOM folder). |
| `output` | `segmentation` | **Optional.** Path where the resulting segmentation should be saved as `nii.gz`. |
| `mask` | - | **Optional.** Path to an existing segmentation to load as a starting point. |
| `masks_folder` | - | **Optional.** Folder of candidate segmentations to offer for the volume. |
| `callback` | - | **Optional.** URL Sigma's *server* POSTs the result to on completion. |
| `return_url` | - | **Optional.** URL to redirect the browser to after completion. |
| `prompt` | - | **Optional.** Instruction text displayed at the top of the viewer. |
| `mode` | - | Task mode: `edit` (default), `qc`, or `edit+qc`. |
| `task_id` | - | External ID passed back in the callback for tracking. |
| `ai_model` | - | **Optional.** Pre-select an AI model in the tools panel. |

## Example URL

The UI is served by the client container on **5275**; 8060 is the image server's
own API and is not what a browser opens.

```
http://localhost:5275/?image=/data/images/scan01.nii.gz&segmentation=/data/output/mask01.nii.gz&callback=/api/tasks/xyz/complete-workflow&prompt=Please+segment+the+liver#token=eyJ…
```

## Workflow

1. **Launch:** The external system (e.g. Ewocs5) mints a handoff token and opens Sigma with the above parameters.
2. **Load:** Sigma automatically registers and loads the image from the specified path.
3. **Annotate:** The user performs segmentations using Sigma's tools.
4. **Complete:** The user clicks the **Complete Task** button in the top bar.
5. **Save:** Sigma saves the segmentation to the `output` path on the server.
6. **Signal Back:**
   - **Server-side callback:** the browser POSTs to Sigma's own `POST /api/v1/task/complete`, and the *server* forwards the result to `callback`. The browser never calls the external URL itself.
   - **Window Message:** If Sigma was opened as a popup, it sends a `postMessage` to the opener.
   - **Redirect:** If `return_url` is provided, Sigma redirects the browser after a short delay.

## Callback Payload

Sigma's server POSTs a deliberately small body to `callback`, with the token the
completing request was authenticated with forwarded as `Authorization: Bearer …`
(never one supplied in the request body):

```json
{ "decision": "OK", "text": "Liver segmentation verified" }
```

`decision` is the QC decision mapped to the workflow vocabulary — `accept` and
`completed` become `OK`; `reject` and `revise` become `Cancel`. The callback URL
is validated before the request is made.

The richer result goes back to the *browser* as the response to
`/api/v1/task/complete`, for the UI to display:

```json
{
  "status": "completed",
  "task_id": "xyz-123",
  "response": {
    "decision": "OK",
    "text": "",
    "labels_modified": [1, 2],
    "time_spent_seconds": 145
  },
  "mask_path": "/data/output/mask01.nii.gz",
  "callback_status": 200
}
```

`mask_path` is `null` with a `mask_error` when the volume was no longer loaded
and the mask could not be saved, and `callback_error` appears instead of
`callback_status` when the forward failed — check both rather than assuming a
200 body means the workflow advanced.
