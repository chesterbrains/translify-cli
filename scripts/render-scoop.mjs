/* global console, process */
// Renders the Scoop manifest for one released version from that release's SHA256SUMS.
// Usage: node scripts/render-scoop.mjs <version> <path to SHA256SUMS> > translify.json
// The Homebrew workflow pushes the result to chesterbrains/homebrew-tap as bucket/translify.json, beside the
// formula; nobody edits the manifest by hand.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { RELEASES, assertVersion, hashOf } from './release-sums.mjs';

const ASSET = 'windows-x64.exe';

/**
 * @param {string} version released version, `X.Y.Z` (no leading `v`, no prerelease suffix)
 * @param {string} sums text of the release's SHA256SUMS
 * @returns {string} the whole manifest file
 */
export function renderScoop(version, sums) {
  assertVersion(version);

  const manifest = {
    version,
    description: 'Push, pull and publish Translify translations from your repository',
    homepage: 'https://github.com/chesterbrains/translify-cli',
    license: 'MIT',
    // One binary, x64. Scoop on Arm Windows falls back to `64bit` and runs it under emulation.
    architecture: {
      '64bit': {
        url: `${RELEASES}/v${version}/translify-${ASSET}`,
        hash: hashOf(sums, ASSET),
      },
    },
    // The download keeps its release name; the shim is what makes the command `translify`.
    bin: [[`translify-${ASSET}`, 'translify']],
  };

  // No `checkver` or `autoupdate`: the release job is the only thing that moves this file.
  return `${JSON.stringify(manifest, null, 4)}\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [version, sumsPath] = process.argv.slice(2);
  try {
    if (!version || !sumsPath) throw new Error('Usage: node scripts/render-scoop.mjs <version> <path to SHA256SUMS>');
    process.stdout.write(renderScoop(version, readFileSync(sumsPath, 'utf8')));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
