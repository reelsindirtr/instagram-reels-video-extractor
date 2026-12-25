# Instagram Reels Video Extractor

Standalone extractor engine for public Instagram posts and Reels. Give it a post, Reel or IGTV link and it returns the direct media URLs: MP4 video variants (best quality first), photos, carousel items, thumbnails and the separate audio track when Instagram provides one.

This repository contains only the extractor engine. It is written in TypeScript for Node.js and reads public post metadata with [yt-dlp](https://github.com/yt-dlp/yt-dlp). No Instagram login or cookies are used.

## Features

- Parses Instagram links: `/p/`, `/reel/`, `/reels/`, `/tv/`, username-prefixed links and share links with `?igsh=`
- Detects unsupported link types (stories, highlights, profiles, audio pages) instead of failing silently
- Lists progressive MP4 variants sorted by resolution, plus a separate M4A audio track for videos
- Handles photo posts and carousels (one media item per slide)
- In-memory and disk cache, request de-duplication, a concurrency queue and a circuit breaker for Instagram rate limits
- Optional takedown list through `BLOCKED_IG_CODES` or `data/blocked-posts.txt`

## Requirements

- Node.js 22.6 or newer (runs TypeScript files directly)
- yt-dlp installed and available on `PATH`, or pointed to with `YTDLP_PATH`

## Install

```bash
git clone https://github.com/reelsindirtr/instagram-reels-video-extractor.git
cd instagram-reels-video-extractor
npm install
```

## Usage

Command line:

```bash
node examples/extract.ts "https://www.instagram.com/reel/<shortcode>/"
```

The example prints the result as JSON.

As a library:

```ts
import { getPost, parseLink, IgError } from "./src/instagram.ts";

const link = parseLink("https://www.instagram.com/reel/<shortcode>/");
if (link && !("unsupported" in link)) {
  try {
    const post = await getPost(link);
    for (const media of post.media) {
      console.log(media.type, media.variants[0]?.url);
    }
  } catch (err) {
    if (err instanceof IgError) console.error(err.code, err.message);
  }
}
```

## Configuration

All settings are optional environment variables.

| Variable | Default | Purpose |
| --- | --- | --- |
| `YTDLP_PATH` | `yt-dlp` | Path to the yt-dlp binary |
| `YTDLP_CONCURRENCY` | `3` | Maximum yt-dlp processes running at the same time |
| `YTDLP_PROXY` | empty | Optional proxy for Instagram requests |
| `YTDLP_FALLBACK_PROXIES` | empty | Optional comma-separated backup proxies, used only while the direct route is rate-limited |
| `BLOCKED_IG_CODES` | empty | Comma-separated shortcodes that must not be resolved |
| `DATA_DIR` | `./data` | Folder for the disk cache |

## Project layout

```
src/instagram.ts       Extractor engine (link parser, yt-dlp reader, format mapping, cache)
examples/extract.ts    Command-line usage example
```

## Responsible use

Only download content you own or have permission to use, and respect Instagram's terms and the rights of content creators.

## License

[MIT](LICENSE)

## Online Tool / Credit

If you want to use this tool online without installing anything, visit our website at [Reels Video İndir](https://reelsindir.com.tr/) (Instagram Reels İndir and Instagram Video İndir).
