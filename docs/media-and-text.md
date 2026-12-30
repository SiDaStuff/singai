# Media, artifacts and complete text

Chat history, delegated task/context text, worker results, tool-result delivery and saved activity output retain their complete text. Document and artifact tools return complete content by default. A caller can still request a specific character or line range. Long responses keep their existing expandable and progressive rendering so typing remains responsive.

Worker inference uses the provider's output capacity. A provider output-limit response can continue while the execution budget remains available. Interrupted connections still have bounded recovery. Provider context windows, usage accounting, request-body protection, process deadlines, permissions and account isolation remain enforced. The app cannot provide infinite context or memory.

## Uploads

The defaults are 32 files per message, 128 MiB per file and 256 MiB decoded bytes per message. The server request-body default is 512 MiB to accommodate base64 and JSON overhead. Server configuration and hosting request limits may impose smaller limits.

Arbitrary file types are accepted as inert bytes. Acceptance does not execute the file or imply that every model or parser can understand its format. Original images are kept without silent resizing or transcoding. Attachment preparation publishes one UI update per batch.

Up to 32 files within the decoded-byte budget are forwarded with a turn. All saved files in the current conversation remain available to local Python, including files omitted from automatic forwarding. Files are partitioned by account and conversation.

## Python file access

Python runs in a fresh opaque browser worker on web and Workspace. It receives original uploaded bytes through the local Blob store, without sending those bytes back through the tool-request event stream.

- The /uploads directory contains uploaded files. The upload_paths dictionary maps original filenames to mounted paths. Duplicate names receive distinct mounted paths and remain addressable through files_by_id.
- Each files_by_id entry has the file ID, original name, MIME type, byte size and mounted path. Read binary files using Python binary file mode or pathlib.Path.read_bytes().
- The /artifacts directory contains current conversation artifacts. The artifact_paths dictionary maps artifact names to mounted paths. The artifacts dictionary retains complete text sources.
- Save deliverables under /outputs. Nested directories are supported. The singai_export_file helper can copy another sandbox file into that directory.
- Output files become persistent downloadable artifacts. The model receives names, sizes and artifact links. Binary payloads stay local.
- Standard output and standard error have no application character cutoff. The execution budget defaults to 60 seconds and can be selected up to 600 seconds. Startup and package installation have separate deadlines.

Pyodide-compatible packages may be installed with micropip. Packages that require unsupported native binaries or codecs remain unavailable. File access alone does not provide an MP3 decoder or a media conversion engine. The model must check available libraries before promising a particular conversion.

## Inline previews

Models can emit ordinary Markdown links and media references.

- An artifact link uses the fragment #artifact/ followed by the exact URL-encoded artifact filename. It opens the existing artifact panel.
- A local media reference uses #attachment/ followed by an attachment ID or exact filename. Image-style Markdown shows supported images, audio or video inline.
- Image-style Markdown with a direct HTTPS media URL offers a click-to-load preview. External content runs in an opaque media frame with no app-origin access, referrer or cross-origin credentials. Servers must allow anonymous cross-origin media requests. The source link remains available when previewing fails.
- Image-style Markdown with a link title of link produces a clickable link card. Titles of image, video or audio select a media type when a URL has no extension.

Generated artifact files use the existing preview, export and workspace-notification workflow, including Python exports. External pages are opened through links. Arbitrary remote page scripts are not inserted into the app.

## Haptics

The Comfort settings include the existing Haptic feedback preference. Interaction, send, completion and error feedback use the Android bridge in Workspace and browser vibration when available. Feedback honors the preference, document visibility and a short tap throttle. Hardware, browser and operating-system settings determine whether a pulse is felt.
