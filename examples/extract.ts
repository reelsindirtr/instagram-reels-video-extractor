/**
 * CLI example: print the media found in a public Instagram post or Reel as JSON.
 *
 *   node examples/extract.ts "https://www.instagram.com/reel/<shortcode>/"
 *
 * Requires Node.js 22.6+ and yt-dlp on PATH (or set YTDLP_PATH).
 */
import { getPost, IgError, parseLink } from "../src/instagram.ts";

const input = process.argv[2];
if (!input) {
  console.error('Usage: node examples/extract.ts "<instagram post or reel url>"');
  process.exit(1);
}

const link = parseLink(input);
if (!link) {
  console.error("Not a valid Instagram link.");
  process.exit(1);
}
if ("unsupported" in link) {
  console.error(`Unsupported link type: ${link.unsupported}. Use a post, reel or IGTV link.`);
  process.exit(1);
}

try {
  const post = await getPost(link);
  console.log(JSON.stringify(post, null, 2));
} catch (e) {
  if (e instanceof IgError) {
    console.error(`[${e.code}] ${e.message}`);
    process.exit(2);
  }
  throw e;
}
