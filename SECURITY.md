# Security and trust boundaries

This plugin renders lecture material that already exists in your workspace. It
does not fetch, log in, or call a model. That makes its surface small, but the
boundaries are still explicit.

## What it reads

- `<workspace>/<bundle>/lecture.json`, `captions.vtt`/`.srt`, `frames.json`,
  `notes.json`, and still images referenced by `frames.json`.
- Nothing outside the workspace. A bundle path is resolved under the workspace
  and rejected if it is absolute, contains `..`, or escapes through a symlink
  whose real target is outside.
- Frame images are resolved under the bundle directory, with the same check,
  and only the extension allowlist is copied (`.png/.jpg/.jpeg/.webp/.gif/.svg/.avif`).

## What it never touches

- No network requests, no ZJU login, no cookies, no browser credentials.
- No `~/.dsh` files, no environment secrets, no telemetry.
- No model calls: a note is either caption text or an explicit `notes.json`
  override. The page says which one it is.

## What it writes

- Only under `<workspace>/.dsh-lecture-dual/pages/<id>/` (`index.html`,
  `page.json`, copied frame images). The configured `outputDir` is also checked
  to be inside the workspace.
- Frame copies are byte-for-byte copies of the declared file. No image is
  generated, re-drawn, upscaled, or substituted.

## Serving

The host route serves only files under the pages root. Any page id or file
segment is percent-decoded and re-checked with the same workspace-relative
guard; `..` and absolute paths return 400/404. Only the allowlisted content
types are sent, with `no-store` for HTML.

SVG frames are rendered through `<img>`, so scripts inside an SVG do not run in
the page context. The generated page has no external stylesheet, script, font
or image URL: it opens offline from its directory.

## Honest limits

- **A frame is captured only if the file was already fetched elsewhere.** A
  missing login, a blocked download, or a bad path becomes an empty box. The
  page never claims otherwise and never fills it with artwork.
- **The `t=` jump parameter is unverified.** The page appends it to the replay
  URL because that is the only generic convention available; whether the
  platform honours it is not asserted anywhere in the UI.
- **Notes are not summaries unless you supply them.** Mechanical caption
  joining is labelled `字幕原文`; an override is labelled with its own `basis`.
- **No OCR.** This plugin cannot read text inside slide images, and does not
  pretend to.

## Reporting

Open an issue at
<https://github.com/dingchenhui0618-arch/dsh-lecture-dual/issues> with a
reproduction that contains no credentials or lecture material you do not own.
