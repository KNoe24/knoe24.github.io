# MineoVideo Encoder (website)

Static, dependency-free web app that turns an MP4 into a MineoVideo resource pack
(Minecraft 1.19.4, pack format 13, MVTX v1 texture format). Everything runs locally in the browser.

## Use it locally
Open `index.html` directly in Chrome/Edge (works from `file://`), or serve the folder:
`python3 -m http.server 8080` -> http://localhost:8080

## Deploy to GitHub Pages
1. Put the contents of this folder in a repository (root of a branch, or a `/docs` folder).
2. Repository -> Settings -> Pages -> "Deploy from a branch" -> pick the branch and folder.
3. Open `https://<user>.github.io/<repo>/`. All paths are relative, so repository subpaths work.
   `.nojekyll` stops Jekyll from processing the files.

## Browser requirements
CompressionStream (Chrome/Edge 80+, Firefox 113+, Safari 16.4+). requestVideoFrameCallback is used
for fast single-pass extraction; without it the encoder falls back to slower per-frame seeking.

## Multiple cutscenes
Load a video, set its trim/FPS/fit/fades and name, press **Add to pack**; repeat for every cutscene,
then **Encode pack**. All cutscenes share one resolution, one texture and 20 minutes of timeline.

## Play the result (proof-of-concept plugin 0.3.0-poc)
Put the same pack ZIP (or its `assets/mineovideo/videos.json`) in `plugins/MineoVideo/`, run
`/mvpoc reload`, then `/mvpoc warmup` once and `/mvpoc play <name>`. `/mvpoc list` shows all names.

## Not in this build
Audio (needs FFmpeg.wasm, planned for the audio phase), newer-version shader overlays, merging
into an existing pack. `js/template.js` is generated from `resourcepack-template/` by
`tools/web/embed_template.py`; do not edit it by hand.
