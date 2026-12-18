# Hypermania

A focused, local-first chat interface for [Ollama](https://ollama.com) and [llama.cpp](https://github.com/ggml-org/llama.cpp). Hypermania streams responses as they arrive, renders completed answers as Markdown, and supports image prompts with vision-capable models.

## Highlights

- Connect to a local or trusted-network Ollama instance.
- Stream chats live, with a model selector in chat and advanced behavior controls on a dedicated Settings page.
- Reopen, continue, review, and delete completed conversations from local chat history.
- Save reusable prompts with dated version history and copy them into chat.
- Attach images or PDFs, preview the resulting pages, and send them to compatible vision models. PDFs are rendered locally into PNG page images, while native page text is retained for efficient follow-up questions. On follow-ups, retrieved excerpts precede the current question in the model request.
- Refresh installed models without restarting the UI.
- Run as a small Node.js service or install it with the included Linux systemd helper.

## Requirements

- [Node.js](https://nodejs.org/) 24.14.1 or newer.
- [Ollama](https://ollama.com/) installed and running.
- At least one local Ollama model. Use a vision model such as `qwen3-vl:8b` when you want to attach images.

## Quick start

```bash
git clone https://github.com/joeygallegos/Hypermania.git
cd Hypermania
npm install
npm start
```

Then open [http://localhost:3111](http://localhost:3111). By default, Hypermania connects to Ollama at `http://127.0.0.1:11434`.

> KaTeX is the sole production npm dependency and is served locally for math rendering. Sass is installed as a development dependency to compile the stylesheet before startup.

## Runtime upgrade troubleshooting

`npm start` checks the Node version before compiling styles. Hypermania requires Node 24.14.1 or newer for server-local SQLite. Node 18 can fail earlier with `ERR_REQUIRE_ESM` in Sass/Chokidar because the locked stylesheet tools also require a newer runtime. Upgrading only the stylesheet packages does not make SQLite work on Node 18.

If you already use nvm on the server, switch the project shell and reinstall the exact locked dependencies:

```bash
cd /opt/joey/Hypermania
nvm install 24.14.1
nvm use 24.14.1
node --version
npm ci --include=dev
npm start
```

Without nvm, install Node 24.14.1 or newer using your server's Node installation method, then verify `node --version` in the same shell before running `npm ci --include=dev` and `npm start`. Keep `data/` intact. If systemd launches Hypermania, its `ExecStart` uses the absolute Node path selected at installation; update/re-run the service installer with the new runtime rather than assuming an interactive shell switch updates the service.

## Configuration

Hypermania reads these environment variables at startup:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3111` | Port for the Hypermania web server. |
| `OLLAMA_BASE` | `http://127.0.0.1:11434` | Base URL of the Ollama server. |
| `LLAMA_CPP_BASE` | `http://127.0.0.1:8080` | Base URL of llama-server; used when the saved backend is llama.cpp. |
| `HYPERMANIA_DATA_FILE` | `<project>/data/hypermania.sqlite` | Absolute SQLite path; must remain outside static asset directories. Use a temporary path for test instances. |
| `HYPERMANIA_ORIGIN` | Request origin | Exact public origin, such as `https://chat.example.com`, required when a reverse proxy terminates TLS. No trailing slash; forwarded headers are not trusted. |
| `HYPERMANIA_LOG_FILE` | `<project>/hypermania.log` | Absolute path for the diagnostic log. Use a separate path for test or service instances. |
| `HYPERMANIA_DIAGNOSTICS_CIDR` | Disabled | One private LAN or loopback subnet allowed to use the diagnostics API, for example `192.168.1.0/24`. Restart after changing it. |

macOS and Linux:

```bash
PORT=3001 OLLAMA_BASE=http://192.168.1.50:11434 npm start
```

Windows PowerShell:

```powershell
$env:PORT = 3001
$env:OLLAMA_BASE = "http://192.168.1.50:11434"
npm start
```

Open **Settings → Connection** to choose **Ollama** or **llama.cpp**, edit their separate endpoint URLs, and select **Save connection**. Both endpoints are retained when switching backends; hostnames and IP addresses are supported, such as `http://ollama.lan:11434`. Changes take effect for subsequent user turns and persist in SQLite across restarts. An active turn retains its original backend, endpoint, model, and capabilities through retries and polishing. Inference configuration is separate from response preferences. Saved configuration takes precedence over both endpoint environment variables; those variables supply defaults only before the first save. Conflicting edits preserve all connection fields: use **Reload connection** to read the latest saved settings before reapplying your change. Edits typed during a pending save or reload are preserved, and leaving unsaved connection changes triggers the browser leave-page warning. A saved endpoint does not guarantee the model server is reachable; use **Refresh models** in Settings to verify it. Returning to chat checks the configuration revision and refreshes models when needed, preserving your draft and any still-available selection. Refreshes during a running turn are deferred until it finishes. If a send detects another configuration change, the chat exposes one **Refresh models** action so you can refresh without reloading the page.

Inference configuration uses `GET`/`PUT /api/inference/config`. Send `X-Hypermania-Storage: 1`; PUT requires JSON `{ revision, mutationId, value: { backend, ollamaBase, llamaCppBase } }`, where backend is `"ollama"` or `"llama.cpp"`. Use the revision returned by GET and a unique mutation ID; an identical retry is safe. Endpoint mutations require a loopback connection and same-origin access, and ignore forwarded client addresses. Open Settings through `localhost`, `127.0.0.1`, or `[::1]`; hostname aliases require an explicit `HYPERMANIA_ORIGIN` to establish trust. The legacy `/api/ollama/config` GET/POST route retains its body/response shape, now saves durably, and shares revision tracking. It also requires same-origin JSON mutations. Both endpoints reject credentials, paths, queries, and fragments in base URLs. If configuration storage is unavailable, inference fails visibly instead of falling back to a potentially different endpoint; check storage and endpoint environment defaults, then restart. Ollama remains the default. Installation/version verification and GPU benchmarking remain pending.

## llama.cpp setup

Run an existing `llama-server` with a supported chat template on `127.0.0.1:8080`. Context capacity belongs to llama-server (`--ctx-size`); Hypermania does not translate Ollama's `num_ctx`. Image uploads require a loaded multimodal model/projector and reported vision support. Current model metadata is read from `/v1/models`; older single-model servers can report vision through `/props`. Unknown vision capability is treated as unsupported. See the [official llama-server documentation](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md) for server options.

You can select llama.cpp in Settings, or use the local configuration API. With Hypermania running, this PowerShell example preserves the other configuration fields:

```powershell
$headers = @{ "X-Hypermania-Storage" = "1" }
$config = Invoke-RestMethod http://localhost:3111/api/inference/config -Headers $headers
$config.value.backend = "llama.cpp"
$config.value.llamaCppBase = "http://127.0.0.1:8080"
$payload = @{ revision = $config.revision; mutationId = [guid]::NewGuid().ToString(); value = $config.value } | ConvertTo-Json -Depth 5
Invoke-RestMethod http://localhost:3111/api/inference/config -Method Put -Headers $headers -ContentType "application/json" -Body $payload
```

Return focus to chat afterward to refresh the changed configuration. To switch back, fetch the latest configuration and save `backend = "ollama"`. Changing a backend while a turn is active affects later sends; there is no automatic failover. Model server errors, malformed SSE, and streams missing completion markers fail visibly. Reasoning returned in `reasoning_content` streams through the existing Thinking display. Named thinking levels are not advertised for llama.cpp in this phase; polishing requests disable reasoning with `reasoning_effort: "none"`. llama.cpp HTTP errors show the backend and status without exposing raw upstream error bodies.

For API clients, `GET /api/inference/models` and `POST /api/inference/model` (JSON `{ model }`) read the active backend. Create a turn using `POST /api/inference/turns` with `{ id: <UUID string>, model, revision: <configuration revision> }`, then include the returned `turnId` in every `/api/chat/jobs` request for that send. The response ID is the same UUID supplied as `id`; use it as `turnId`. Repeating an identical reservation recovers its snapshot, and job creation remains idempotent through `jobId`. Release the reservation with `DELETE /api/inference/turns/<id>` after the complete turn. The browser retries ambiguous reservation/cleanup failures and queues unconfirmed cleanup for a background retry on its next send. A stalled cleanup does not block new generation, and concurrent cleanup attempts for the same turn share one request. Up to 50 reservations are retained; abandoned inactive reservations expire after six hours. Active jobs protect their reservation; released snapshots do not remove retained job output. Server restart clears both in-memory reservations and jobs. Legacy `/api/ollama/*` discovery and `/api/chat` direct proxy routes still address Ollama; llama.cpp generation uses the retained-job path with a turn ID.

## Using Hypermania

- Hypermania reads models and capabilities from the selected backend. Ollama capability annotations query `/api/show` directly; each new turn still validates availability against a fresh model list. If optional capability lookup fails, installed Ollama models can continue text-only turns with image input and explicit thinking controls disabled until support can be verified. Open the compact model summary in the conversation header to change the model/thinking level or inspect capabilities. If Ollama is unavailable or has no installed models, the chat shows **Refresh models** and preserves your draft; Send stays disabled until an installed model is available.
- The chat gives the composer priority in short windows. The message editor grows as you type within a height limit, and **Expand/Collapse** provides more room for long prompts. **Stop** replaces Send during active model work. On small screens, **Menu** holds navigation and **Chats** opens history without leaving the conversation. **Read** toggles reading mode, which reduces chrome and hides the desktop history panel while keeping its Chats action available.
- On screens at least 1,440 pixels wide, both sent and received messages can grow to 1,200 pixels, within the available conversation space. Short messages stay compact.
- **Settings** opens in a separate tab to preserve the current draft and generation. Switch back to the original chat tab to resume that draft. **Open chat** in Settings opens another chat view. Thinking and context changes save automatically. The system instruction shows unsaved/saved feedback and requires **Save instruction**. Changes apply between sends, including the system instruction used by follow-up model stages.
- Scroll up to read earlier output without being pulled back by new chunks. Choose **Latest** to resume following the response. The **?** control provides keyboard and Keep working help by touch or keyboard.
- Changing the model in an existing chat affects the next response and keeps earlier messages as context. Each backend remembers its own selected model, shared across browsers on this server. New responses record both their model and backend from the starting turn snapshot. Older responses display **Model not recorded** or **Backend not recorded** when that attribution is missing; Hypermania does not guess it. Provenance is excluded from outbound prompts. Opening a chat from another backend does not override the current backend's remembered selection.
- Image uploads are blocked if the selected model does not support vision.
- A chat containing directly uploaded images can only be continued with a vision-capable model because those earlier images remain part of its context.
- PDF conversations include a complete document inventory and use a dedicated text-first, server-managed extraction stage for general document content. Each PDF is analyzed independently in bounded batches, with a separate context capped at 16K tokens (or the model's smaller known limit). Supported thinking controls are disabled for extraction; final synthesis keeps the chat's selected settings. Document jobs sharing an inference endpoint run sequentially through synthesis to avoid competing for GPU memory. Successful source-backed results are cached for retries and matching follow-up tasks; a changed question may require new extraction. Vision-capable models can review individual scanned, truncated, or layout-dependent pages. Inventory-only questions are answered directly from saved document metadata. Expand a sent message's PDF list to inspect saved source pages; citations such as `[D1:p3]` open the relevant page, and saved responses retain document-processing coverage. Financial calculations use signed integer cents and expose unresolved extraction or classification exceptions. Model extraction itself is fallible and does not independently reconcile every transaction against statement balances; treat incomplete or unverified results as provisional.
- In **Settings → Connection → PDF extraction model**, select an available model solely for PDF extraction. The list includes model download sizes when the backend reports them. **Use chat model** is the default; selecting a smaller model can reduce extraction memory requirements while the chat model produces the answer. Each backend remembers its own choice. Changes apply to new turns, and an unavailable configured extractor prompts you to select a different model. A vision-capable extractor is required for scanned or layout-dependent pages.
- **Thinking** is sent only when the selected model supports it. The model-options panel shows a thinking selector for capable models and shows the levels Ollama reports. Models with boolean-only thinking controls show **Auto**, **Off**, and **On**; **Low**, **Medium**, and **High** appear only for models that support named effort levels, such as GPT-OSS. Settings disables Thinking when the selected model does not advertise thinking controls and uses the same reported values as chat. Hypermania does not invent effort levels for models that do not advertise them, because unsupported values may be ignored, rejected, or resolved to the model's default.
- **Context length** is passed to Ollama as `options.num_ctx`. For llama.cpp, configure capacity on llama-server; the Settings control is disabled. Larger contexts consume more memory or VRAM.
- Progress identifies the PDF being prepared, then distinguishes waiting for the selected backend, receiving reasoning (when the model emits it), and generating an answer. During server-managed PDF analysis, progress shows the current document and its batch, finished batch attempts, failures, completed documents, and time since the last batch update. Waiting for another document job and evidence aggregation have separate elapsed statuses. After eight seconds without new model output, the regular generation label retains the last observed phase and shows elapsed time as `25s`, `8m50s`, or `1h30m25s`. Successful polls do not reset these timers. Reconnection, retry, polishing, and saving have separate statuses. These labels cannot identify Ollama's internal loading, queue, or prompt-processing stage, percentage complete, or remaining time.
- While a model emits reasoning, **Thinking:** shows a short sentence from that output, updating at most once every two seconds. It shows **Thinking…** until a readable sentence is available and disappears when the answer starts. This is a model-provided excerpt rather than a separately generated summary; quality and availability depend on the model. Stop, connection, and idle notices take priority. Excerpts can contain information from your prompt; they are displayed as literal text and are not added to diagnostic logs.
- **System instruction** is stored on the Hypermania server and sent before every conversation. It defaults to requesting English unless the user asks for another language; edit it in **Settings**, or save it blank to disable it.
- Markdown and TeX math are rendered after a response completes. During streaming, content stays plain text so the layout does not jump. Inline math may use `$...$` or `\(...\)`; display math may use `$$...$$` or `\[...\]`. Code spans and fenced code blocks remain literal. Currency in prose, including amounts such as `$400+` and `$200`, remains ordinary text; explicit `\\(...\\)` delimiters can disambiguate formulas.
- Chat generation runs on the Hypermania server, so a mobile browser can suspend the tab and catch up on missed response chunks when it returns. Recoverable results are held in server memory for up to six hours; restarting Hypermania clears them.
- The attachment button shows pending image/PDF counts. Choose **Show** to review or add files in a compact, scrollable tray; PDFs use filename rows and images retain small thumbnails. Adding files or sending collapses the tray to keep chat progress visible. You can inspect it during a request, while adding/removing files remains locked. Paste clipboard images into the message box to attach them, too. Failed sends retain pending files for retry; successful sends clear the pending tray.
- Press **Enter** to send a message; use **Shift+Enter** for a new line.
- Open **Manage prompts** in the header to launch the dedicated blue **Prompt library** management page in a new tab, preserving your current chat. Create or select a reusable prompt there. Edit its name or text and choose **Save version** to keep a dated snapshot; unchanged saves do not add versions. Expand **Version history** to review earlier text. **Copy prompt** copies the editor text to paste into chat. If clipboard access is blocked, the text is selected for manual copying. **Delete prompt** permanently removes that prompt and its versions.
- Saved prompts and all versions are stored on the server and shared by browsers connecting to it. Storage failures preserve editor text for copying. Use **Reload prompts** to read another browser's changes (copy unsaved edits first). Conflicting saves are rejected instead of overwriting newer data.
- Hypermania saves a submitted message and its images in the server's SQLite database before contacting the model. PDF context is saved after extraction, and the answer is saved after it finishes. The submitted message stays in history if generation fails or is stopped. Retrying the unchanged draft in the same tab reuses that message. If storage fails, use **Retry saving** before requesting a response. Browsers connecting to the same server share history. Use **Reload chats** to see changes from another browser.
- To follow a phone request on a PC, open **Chats** on the same Hypermania server and select the conversation. Visible tabs refresh the list and show the model's current phase. An open chat without a draft loads the finished answer once the sending tab saves it. If the sending tab is suspended when the model finishes, reopen it to finish saving the answer. Reconnecting in that tab uses its existing recovery checkpoint.
- To investigate missing context, reopen the chat and choose **Download chat debug** in **Chats**. Download once after reopening and again after sending the follow-up that shows the problem. The browser downloads `debug.json` with the loaded transcript, saved attachment data, current system instruction, and the exact main request body prepared since opening the chat. The backend can apply its own context limits. Review the file before sharing because it contains full chat, instruction, and attachment contents.
- Use **New chat** to start a blank conversation. Select a saved chat to review or continue it, or use its trash-can control to permanently remove it from shared server storage.
- Error recovery actions remain visible above scrollable explanations and diagnostic details, including on small screens. A stale model/connection state offers **Refresh models** instead of a request retry that cannot run yet; review the refreshed model and choose Send.
- Each conversation has a stable thread ID. Each send has a separate request ID that follows its PDF rendering, model generation, and log entries. Failed sends preserve the draft and attachments, offer a retry, and show the request ID as a safe support reference.
- Browser events and server request summaries are appended to `hypermania.log` beside `server.js`. To trace a reported failure, search that file for the request ID shown in the UI; matching entries also include the conversation `threadId` and, for model generations, the server `jobId`.

### LAN diagnostics API

Set `HYPERMANIA_DIAGNOSTICS_CIDR` to your LAN subnet and restart Hypermania. Connect to the server's LAN IP directly and send `X-Hypermania-Diagnostics: 1`. Any client on that subnet can read the diagnostics and saved chats without a token. Keep the log outside static asset directories, restrict access with the host firewall, and block all three paths on public reverse proxies. The processing and attempt APIs accept only their documented filters and return allowlisted metadata from two fixed server-configured files. File paths and raw file downloads are unavailable through these APIs. Log paths are fixed at startup, and runtime file aliases, hard links, and redirected directories are rejected. Rotate logs by renaming or copying regular files into another location; restart after changing their configured location.

1. Discover Ollama attempts without a confirmed final-answer save. Copy the `requestId` from the relevant row. Each upstream dispatch has its own `attemptId`, including fallback jobs. The list includes direct API calls and attempts whose conversation does not exist.
   ```bash
   curl -H 'X-Hypermania-Diagnostics: 1' 'http://192.168.1.50:3111/api/chat/attempts?hours=48'
   ```
2. Check where that request stalled. The timeline includes processing milestones and any retained job phase and output activity.
   ```bash
   curl -H 'X-Hypermania-Diagnostics: 1' 'http://192.168.1.50:3111/api/logs?hours=48&requestId=REQUEST_UUID'
   ```
3. If the request has a saved thread, open the transcript using its `threadId` or saved `conversationId`. This returns saved messages and reasoning, plus up to five retained outputs for the current saved prompt revision. Each retained output is capped at 32,768 characters per text field. Use `requestId` to select related retained jobs and `nextBefore` as `before` to read the previous page of saved messages.
   ```bash
   curl -H 'X-Hypermania-Diagnostics: 1' 'http://192.168.1.50:3111/api/chat/logs?threadId=THREAD_UUID'
   ```

The first two routes default to 24 hours, accept 1–168 hours, and support `threadId` and `requestId` filters. Each log read is limited to its last 8 MiB and responses return up to 500 rows. For additional attempt results, pass `nextBefore` as the `before` query parameter. Hypermania stores the metadata-only Ollama attempt journal beside SQLite as `<HYPERMANIA_DATA_FILE>.attempts.log`, independently of browser telemetry and chat transactions. Rotate this file as part of host maintenance and keep it outside static asset directories. Attempt tracking begins when diagnostics are enabled and survives restarts while the journal is retained. Check `coverage` for missing or unreadable files, malformed records, partial trailing records, scan caps, result caps, and attempt write failures since the process started. Retained jobs can supply their UUIDs while the journal is temporarily unavailable; if a dispatch could not be written and the process restarts, its UUID may be lost. A direct API request is canceled when its HTTP client disconnects; retained browser jobs continue according to their existing recovery policy.

An `unconfirmed` dispatch means Hypermania recorded the network attempt but did not observe an upstream response. `no_commit_recorded` means no final-answer receipt matched the saved prompt revision and dispatch time. `unknown` means storage could not be checked or there was no verified saved prompt reference. Set `includeCommitted=1` to include turns with a recorded answer commit. The transcript can include model reasoning and partial text held in memory. It omits attachment data and browser-only drafts, and a restart clears retained outputs.

## Linux systemd install

From a cloned project directory on a Linux machine, run:

```bash
sudo bash scripts/install-linux-service.sh
```

The installer:

- Copies the app to `/opt/hypermania` (excluding local logs and `node_modules`).
- Creates an unprivileged `hypermania` service user.
- Creates `/etc/hypermania/hypermania.env` for `PORT` and `OLLAMA_BASE`.
- Creates, enables, and starts `hypermania.service`.

When run in a terminal, it interactively asks for the install directory, service user, web port, and Ollama URL. Press Enter at a prompt to accept its shown default. For an unattended install, add `--non-interactive`.

Useful custom install example:

```bash
sudo bash scripts/install-linux-service.sh \
  --port 3001 \
  --ollama-base http://127.0.0.1:11434 \
  --non-interactive
```

After installation:

```bash
sudo systemctl status hypermania
sudo journalctl -u hypermania -f
sudo systemctl restart hypermania
sudo nano /etc/hypermania/hypermania.env
```

If you edit `hypermania.env`, restart the service for changes to apply. Re-running the installer stops the service during the update, preserves the existing environment file and installed `data/` directory, then starts the service. Source-checkout `data/` is excluded from the copy. The service account owns the data directory and diagnostic log. Application code remains root-owned, belongs to the service group, and grants that group read/traversal access without write access. The installer repairs restrictive copied code permissions within the installation directory; it does not change permissions on external parent directories.

## Service permission checks

Startup checks access using the account actually running Hypermania, before opening the HTTP listener. It checks application/page readability and directory traversal, database read/write access, the data directory permissions SQLite needs for journal files, and log write access. Missing data/log paths are checked through their closest existing parent without creating files. Failure identifies the current account, UID/GID, blocked paths, available ownership/mode metadata, and a remedy in the terminal or systemd journal. The app does not change ownership or elevate privileges.

Owning the entire code directory is not required: root-owned code works when the service account can read it and traverse every parent directory. The data directory and database must be accessible to the service account, not only to your SSH login. If Node cannot even read the launcher/code, its own permission error occurs before application checks can run. Filesystem access checks are a preflight; SQLite still validates actual database operations, and mount/ACL changes after startup can cause later failures.

Run a read-only permission check under the same account and Node executable as the service. For the default `hypermania` account and an apt-installed Node:

```bash
sudo -u hypermania /usr/bin/node /opt/joey/Hypermania/scripts/check-permissions.cjs
sudo journalctl -u hypermania -n 40 --no-pager
```

For a manual launch, `npm run check:permissions` checks your current account. When using custom `HYPERMANIA_DATA_FILE` or `HYPERMANIA_LOG_FILE` settings, supply those same environment values to the check. Configure permissions for the service account shown by `systemctl show hypermania -p User -p Group`; do not assume that a successful interactive `npm start` proves the service can access the same paths.

## Server storage and browser import

Hypermania uses Node's built-in SQLite at `data/hypermania.sqlite` beside `server.js`, independent of the working directory. No database service or additional npm dependency is required. Chats, prompts, response preferences, and backend-specific model selections are shared across this installation. There are no separate private user accounts. Completed chats are durable after the server acknowledges the save.

Open **Settings → Import browser data → Review browser import** to import older IndexedDB chats and localStorage prompt versions from the current browser profile and Hypermania address. The preview asks before sharing those records. Original browser data remains untouched. Repeating the import skips previously imported originals; conflicting or unreadable records are reported instead of replaced. Each other browser/profile/address must import its own data. Importing preferences is a separate checkbox; reload shared preferences afterward to update the Settings controls.

Preferences load before page controls initialize. **Reload preferences** reads changes saved elsewhere; chat also refreshes preferences when its window regains focus. Running requests retain their starting settings. A conflict preserves editor text for copying and requires reloading the latest data before reapplying edits. A failed chat save leaves the answer visible and exposes **Retry saving**, which does not run inference again. Copy an unsaved answer before reloading; a failed save is not durable.

Attachment strings are transferred in 4 MiB chunks and stored separately from chat text. Text-only follow-ups reuse stored attachments. Limits are 64 MiB per encoded image (about 48 MiB of original image bytes), 2 GiB of encoded attachment data per chat, and 64 MiB per metadata/prompt-library request. Requests exceeding limits fail explicitly without truncation. Prompt libraries support up to 10,000 prompts and 10,000 versions per prompt within the request limit. Unreferenced uploads expire after seven days, with cleanup at startup and hourly. Use one Hypermania process per data directory.

For backup, stop Hypermania (for systemd, `sudo systemctl stop hypermania`), copy the entire `data/` directory to a private backup location, then restart. To restore, stop the service, preserve a copy of the current directory, restore the backed-up directory, restore service-account ownership and restrictive permissions (directory `0700`, files `0600` on Linux), then restart. Startup checks SQLite integrity and schema version; the integrity scan takes longer as stored data grows. The synthetic 40 MiB rendered-image fixture is tested, but the 2 GiB ceiling is not a measured capacity guarantee. A corrupt or unsupported database is preserved and storage remains unavailable until repaired/restored. Never copy only the database file while the service is writing. This release automatically upgrades schema 1 or 2 to schema 3 for final-answer receipts and the document-analysis cache. The cache is private shared chat data, limited to 128 batch results and 16 MiB per conversation, and deleted with the conversation. Back up before updating and restore that backup if you roll back to an older schema version.

## Security and operations

- Hypermania listens on all network interfaces, has no authentication, and permits cross-origin API requests. Keep it on a trusted network. Use a firewall and authenticated reverse proxy before exposing it externally.
- Saved chats can include prompts, model reasoning, and attachment data. They remain unencrypted in the server data directory until deleted; deletion is not guaranteed forensic erasure. Everyone able to use this unauthenticated server can access its shared data.
- **Keep working** beside Send is enabled by default and remembered on this server. It removes Hypermania's generation deadline, so complex requests can continue beyond an hour. Turn it off to use the 30-minute limit. This policy also applies to follow-up answer generation.
- **Stop** disconnects the current model request and restores your submitted message and pending attachments for retry, discarding the unfinished answer. It does not shut down Ollama; Ollama must honor the request disconnect. If offline, Stop stays pending until Hypermania can confirm the outcome. A response that already finished may complete normally if it wins the race with Stop.
- In-progress and recently completed responses are retained in server memory for reconnecting browsers. The open page keeps retrying temporary connection failures and retrieves missed output from the same attempt without launching another generation. Retention remains bounded to 50 responses, 8 million characters per response, and six hours after completion. Real model/network errors and resource limits can still end a request.
- The browser asks before leaving a chat with a draft, active response, or unacknowledged save. Confirm a reload in the **same tab** to resume a submitted response, including polishing or saving. Hypermania reconnects to the existing job and replays a pending save with its original mutation ID. If another tab changed or deleted the chat after that save committed, copy any text you want to keep from the local view, then reload to see the current chat history.
- If the job expired or the server restarted before finishing, the submission returns to the composer when its browser checkpoint is available. The explanation stays visible as models reload. It sends again only when you choose **Send** or **Retry request**.
- Recovery starts when model generation is submitted. It depends on session storage and IndexedDB in the original tab and browser profile. Opening a new tab or clearing site data can lose access to the checkpoint. If browser storage is unavailable or full, keep the original page open. IndexedDB temporarily stores submitted text, chat context, attachments, and unsaved output on the device. Hypermania clears the checkpoint after a terminal outcome and prunes abandoned records after seven days when the chat page next opens.
- The browser endpoint control may be changed only over a loopback connection and saves durably. A local reverse proxy also connects over loopback: restrict access to configuration mutations at the proxy if it accepts remote clients. Forwarded headers do not establish client identity.
- Ollama must be reachable by the machine and account running Hypermania. For the default setup, ensure `ollama serve` or the Ollama system service is running.
- Direct image input requires a multimodal model. Text-only models can analyze native PDF text; pages needing visual extraction are reported as incomplete if vision is unavailable. PDF processing requires Poppler (`pdfinfo`, `pdftotext`, and `pdftoppm`) on the Hypermania server; PDFs are limited to 25 MB and 32 pages, and conversations are limited to 16 PDFs. Each extraction pass has a five-minute deadline, with at most 128 batches per analysis. Three consecutive failed batches stop the job. Any unfinished extraction prevents automatic final synthesis. Use **Retry request** to reuse successful cached batches or **Use available PDF evidence** to explicitly answer with validated cached evidence and disclosed omissions. That option appears only when usable cached results exist for the submitted task. Logs record bounded failure classifications without source text. With llama.cpp, the extraction request budget is independently capped, while the backend owns its allocated context size. When generic evidence is too large for final synthesis, bounded hierarchical selection preserves references and document representation. If reduction cannot fit the model context, analysis fails visibly and retains completed extraction results for a narrower request.
- Error banners identify an Ollama HTTP failure directly, such as **Ollama returned a 500 error**. Expand **Ollama error details** to inspect its bounded JSON error message as literal text; if no readable message was returned, the status and log guidance remain. Details can contain paths or request text, so review them before sharing. They remain in the transient UI/server response job and are not added to saved conversations or routine logs. Use the request reference to correlate safe lifecycle entries; Ollama's own logs may contain more information. Terminal Ollama timing and token/cache counters are logged when available, but prompts, file names, attachments, extracted text, and model output are not deliberately logged.
- If Ollama reports that a request exceeds the available context, choose a larger **Context length** in Settings and retry. A **64k** setting is available for models and systems that can allocate it. A new chat with a shorter prompt or fewer attachments reduces the input when a larger window is unavailable.
- `hypermania.log` grows over time; rotate or archive it as part of normal host maintenance.

## Development

The editable stylesheet is `public/style.scss`. Rebuild it after changes:

```bash
npm run build:styles
```

For live stylesheet compilation during development:

```bash
npm run watch:styles
```

Run the core regression suite with:

```bash
npm test
```

The suite validates saved-chat, document-context, and math-rendering contracts and starts an isolated Hypermania server with mock Ollama and PDF tools to test static assets, proxy streaming, PDF text extraction, bounded follow-up context, configuration, and common error responses.

Run the faster surface and diagnostic contract checks with:

```bash
npm run test:surface
```

These checks protect the intended mobile hierarchy, attachment and recovery controls, progress labels, accessibility attributes, and isolated logging configuration. They do not replace a real-browser layout test.

Run `npm run test:browser` with Playwright and Microsoft Edge available. If Playwright is installed outside the project, set `HYPERMANIA_PLAYWRIGHT` to its module directory. The runner uses isolated headless Edge sessions, a temporary database, and mock Ollama and llama.cpp endpoints. It covers backend switching with a preserved draft, mobile recovery controls, chat and prompt save conflicts, shared settings, and browser imports. Reload checks cover the leave-page guard, live streaming, polishing, Stop with a pending image, reuse of stored attachments, missing-job recovery after model discovery, and save replay after a concurrent edit or deletion.

To explore the UI with Bombadil, start a separate Hypermania instance on port 3000 with `HYPERMANIA_DATA_FILE` pointing to a temporary database and the inference endpoints pointing to a test backend. Bombadil can click controls that change stored data. Run with Chrome installed on Linux or Apple silicon macOS. On Windows, run the browser and the test instance in WSL.

```bash
npx bombadil browser test --headless --time-limit=5m --output-path ./bombadil-run http://localhost:3000
```

Use `npx bombadil browser inspect ./bombadil-run` to review the actions and screenshots. Bombadil checks for browser errors during exploration. Verify usability issues in a browser, and open Settings and the prompt library separately because their chat links open new tabs.

## Project layout

| Path | Purpose |
| --- | --- |
| `server.js` | Static-file server, backend discovery, and retained chat jobs. |
| `inference-backend.js`, `inference-turns.js` | llama.cpp protocol adapter and immutable server-owned turn snapshots. |
| `public/` | Browser interface, client logic, and styles. |
| `storage.js`, `storage-api.js` | Transactional SQLite persistence and storage-only HTTP access rules. |
| `data/` | Private runtime database and journals; excluded from Git and installer source copies. |
| `scripts/install-linux-service.sh` | Interactive or unattended Linux systemd installer. |
