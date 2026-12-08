# ZitiCap

**Captions that sound like you.** A transcription and caption studio by BKDziti that runs entirely in the browser — on a phone or a laptop — and deploys to GitHub Pages with no server.

Upload a video → get every word transcribed with its own timestamp → fix text and timing on a real timeline → style it → export a video that is identical to the original except for the captions.

## What it does

| | |
|---|---|
| **Transcribe** | Whisper, word-level timestamps. Runs **on-device** (free, private, GPU-accelerated via WebGPU, CPU fallback) or with **your own Groq or OpenAI key** for Large-v3-Turbo accuracy at cloud speed. Only audio is uploaded in cloud mode, never the video. |
| **Edit** | Caption list with editable text and in/out times (↑/↓ nudges 0.1 s, ⇧ 1 s, ⌥ 10 ms). Split at cursor or playhead, merge, add, delete, undo/redo. Per-word timing chips. Find & replace, filler-word removal, case tools, global sync shift, regroup to a new pacing. Reading-speed (CPS) warnings. |
| **Timeline** | Waveform, drag captions to move them, drag edges to retime, zoom in to drag individual word boundaries. Snaps to the playhead and neighbours. Pinch-zoom on touch, Ctrl/⌘ + wheel on desktop. |
| **Style** | Six presets (Ziti Pop, Sauce Box, Karaoke, Headline, Broadcast, Clean) plus full control: font, weight, size, case, colour, outline, shadow, background box, word highlight (colour / box / karaoke fill / reveal), position (drag it on the video), width, alignment, animation. |
| **Export** | Burned-in MP4/WebM at the **source's exact resolution, aspect ratio, frame rate, frame timestamps and color space** — or **1080p / 4K** (aspect ratio kept: 3840×2160, 2160×3840, 2160×2160, 2160×2700 …), resized on the GPU in the video's own color space with a Catmull-Rom bicubic filter and captions rendered natively at the new size. Audio packets are copied bit-for-bit. Also SRT, WebVTT, word-timed VTT, styled ASS, plain transcript, and a project file. |
| **Word fixes** | Names a speech model can't know are corrected automatically: "Big Ziti", "Big ZD", "BKD Ziti"… → **BKDziti**. Add your own (clients, dishes, places). Their spelling is protected, so ALL-CAPS styles still write **BKDziti**. |

## How export keeps everything else identical

Built on WebCodecs (via [Mediabunny](https://mediabunny.dev)), with no ffmpeg.wasm involved:

1. Decode each frame with the hardware decoder and keep it in its native YUV form (I420, NV12, 4:2:2, 4:4:4, 10/12-bit).
2. Render captions with the *same* renderer the preview uses (laid out in video-pixel units, so the preview is the export) onto a transparent overlay, mapped into the file's stored orientation.
3. Convert the caption colors into the **source's own color space** (matrix, full/limited range, BT.709/BT.601/BT.2020 primaries, SDR/HLG/PQ transfer, with graphics white at the BT.2408 reference level for HDR) and alpha-blend them into the Y/U/V planes. Pixels outside the captions are never converted, and frames without captions go to the encoder untouched.
4. Encode with the source codec when the device supports it (otherwise H.264), at a bitrate matched to the source, and label the output with the color space the decoded frames are in — written into the file's own color box (`colr` / WebM Colour) even when the device's encoder doesn't report one. Rotation stays as metadata, just like the original.
5. Copy every audio packet untouched, keep metadata tags, and write a fast-start MP4 (index first) to on-disk browser storage (OPFS), so long 4K files don't exhaust phone memory.

**Memory on phones.** A phone browser tab gets far less memory than a laptop, and iOS reloads the page when it runs out. The export is built to stay small no matter how long the video is:

- Audio is copied in step with the video (about a second ahead), instead of racing to the end and piling up in memory.
- The output goes to disk in 4 MB pieces through a storage worker, which releases each piece as it's written (Chrome's other disk writer keeps pieces around until the browser gets round to cleaning up).
- A caption is drawn and read back once while it sits still, not on every frame.
- Before exporting, ZitiCap closes the speech model's worker and pauses the preview player, so their memory goes to the export.
- It checks free storage first and says so plainly if there isn't room, or if the browser blocks on-device storage (Private Browsing), instead of crashing halfway through.
- Saving is careful too. Safari copies the whole video into the page's memory to hand it to the share sheet, so both video players let go of their files first, and the finished video isn't loaded into a player until you tap to watch it. The export stays on the device until the next one, so if the page ever reloads before you've saved it, reopen the project and it's still there, with Download (to the Files app, no copy in memory) as the lighter way out.

On a 4-minute 1080p phone video, peak browser memory dropped from about 850 MB to about 500 MB, at the same speed, with pixel-identical output.

**Frames the browser won't hand over.** Safari, and Chrome on a Mac with hardware decoding, keep 10-bit HEVC frames (iPhone HDR video, the iPhone camera's default) as opaque GPU images. Drawing those on a canvas would tone-map HDR to SDR and color-manage everything to sRGB. Instead ZitiCap uploads each frame to WebGL with color management off, *measures* the browser's remaining YUV→RGB step on that device with test colors in the video's own color space, and reverses it in a shader — getting the source's own Y′CbCr back, HDR included — then continues exactly like the direct path. If the measurement shows the browser is still converting colors, it falls back to a canvas path and says so in the export notes.

Verified on test files (Rec.709 1080p30, untagged 1080×1920 29.97 fps, Rec.601 full-range, 10-bit HDR HLG BT.2020, rotated portrait, VP9/Opus WebM). Resolution, rotation, frame count, frame rate, duration and color tags match, audio is byte-identical, and luma PSNR is 50–56 dB away from the captions.

Color is checked patch by patch (color bars, near-black steps, skin, sauce-red, basil-green), each file decoded with its own color tags as a player would: the direct path matches the source within 0–1 levels out of 255 (Rec.709, Rec.601, full-range, untagged, rotated, 720p→1080p, 10-bit HLG in VP9 and AV1), and the GPU read path within 1–3 levels — below what's visible. Both the container's color box and the bitstream carry the source's color space.

Notes: browsers' encoders here are 8-bit, so a 10-bit HDR source keeps its HDR color space (BT.2020 + HLG/PQ) at 8-bit depth. Untagged sources are labelled with the color space they decode as (BT.709 for HD), because encoders can't write "unspecified", so they look identical.

## Word timing that follows the sound

Speech models time words from what they *think* they heard, and pauses are where they slip: the last word before a pause gets stretched across the silence or dropped into it, so it shows up seconds late. ZitiCap checks every word against the soundtrack's loudness, 10 ms at a time ([`timing.ts`](src/lib/timing.ts)):

- silence at either end of a word is trimmed off;
- a word that landed entirely in silence moves back onto the nearest speech no other word claims;
- words that only came with phrase timing (some cloud responses) are spread over the speech in the phrase, not over its pauses.

When speech can't be told apart from the background (a music bed, a loud room), timing is left as the model gave it. On-device Whisper also aligns words only against the real audio, not the silent padding it adds to fill its 30-second window.

Caption pacing follows broadcast/streaming guidance for the "Subtitle standard" preset: at most 42 characters × 2 lines, 5/6 s to 7 s on screen, balanced line breaks, no dangling articles or prepositions, and flicker-free gap closing.

## Use it anywhere

| Device | How |
|---|---|
| **iPhone / iPad** | Open the link in Safari (iOS 17+; iOS 26 recommended) → Share → **Add to Home Screen**. When picking a video, tap **Options → Current** so iOS gives you the original file, not a compressed copy. After export, **Save / Share → Save Video** puts it in Photos. For long videos, close the camera and other tabs before exporting, and use a regular tab (Private Browsing can't write to on-device storage). If Save / Share ever closes the page on a very long video, reopen the project: the export is still there. Tap **Download** (it goes to Files), then in Files tap Share → **Save Video**. |
| **Android** | Open the link in Chrome → ⋮ → **Install app** (or Add to Home screen). Exports save to Downloads or share straight to apps. |
| **Mac / PC** | Chrome, Edge, Safari or Firefox. Drag a video onto the page. Keyboard: Space/K play, J/L ±2 s, ←/→ ±1 s, `,`/`.` frame step, `[`/`]` set caption in/out, S split, M merge, ⌘/Ctrl+Z undo. |

The layout adapts to phones (portrait and landscape), tablets, split-screen and desktops.

Projects autosave in the browser (IndexedDB). The first on-device transcription downloads the model once (Base ≈ 80 MB); after that it's cached.

## Deploy to GitHub Pages

1. Repo **Settings → Pages → Build and deployment → Source: GitHub Actions**.
2. Merge to `main`. The workflow in `.github/workflows/deploy.yml` builds and publishes.
3. Your app is at `https://<user>.github.io/ziticap/`. All paths are relative, so it also works on a custom domain.

## Develop

```bash
npm install
npm run dev        # http://localhost:5173
npm run build      # type-check + production build into dist/
npm test           # word-timing tests (Node's built-in runner)
npm run preview    # serve the production build
```

Stack: Vite, Preact, TypeScript, Mediabunny (WebCodecs mux/demux/encode), Transformers.js (Whisper ONNX, WebGPU/WASM), self-hosted Fontsource fonts. No backend.

### Layout

```
src/lib/render.ts      caption renderer (shared by preview + export)
src/lib/exporter.ts    WebCodecs burn-in pipeline
src/lib/composite.ts   caption blending in the source's YUV planes and color space
src/lib/scale.ts       GPU YUV resize (1080p / 4K), Catmull-Rom
src/lib/opaque.ts      reads opaque GPU frames (iPhone HDR on Safari / Chrome Mac) back to the source's YUV
src/lib/yuv.ts         GPU RGB → YUV converter (compatibility path)
src/lib/opfs.worker.ts disk-backed export writer (sync access handle, frees memory as it writes)
src/lib/vocab.ts       word fixes (BKDziti) and protected spellings
src/lib/transcribe.ts  on-device + cloud transcription, silence-aware chunking
src/lib/whisper.worker.ts  Whisper in a Web Worker (word alignment kept inside the real audio)
src/lib/timing.ts      snaps word times to the actual speech (pauses, late last words)
src/lib/audio.ts       streaming 16 kHz decode, waveform peaks, WAV encode
src/lib/segment.ts     words → captions (pacing rules)
src/lib/edit.ts        split/merge/retime/retext (keeps word timing through edits)
src/lib/formats.ts     SRT / VTT / ASS / TXT export, SRT/VTT import
src/ui/*               editor UI
tests/*                word-timing tests on synthetic speech
```

## Browser support

Chrome/Edge 94+ (desktop and Android), Safari 17+ (iOS/iPadOS 17+, macOS), Firefox 130+. On-device transcription is fastest with WebGPU (Chrome, Edge, Safari 26).

Built-in fallbacks keep exports working across devices:
- **Export storage:** written straight to disk (OPFS) through a sync-access-handle worker (Chrome, Firefox, Safari/iOS 15.2+), or `createWritable` where workers can't, so long 4K exports don't run out of memory; in memory only as a last resort, and only for files small enough to fit.
- **Decoders that hand over RGB frames** (common on phones) use a GPU path that converts back with the source's matrix and range and keeps its color tags.
- **4K** needs the device's encoder to support it (all recent iPhones, most Android phones from the last few years, any Mac/PC). If it can't, the app says so and Original still works.

---

ZitiCap is made by **BKDziti**: rethinking food, media and interaction, online and in person.
