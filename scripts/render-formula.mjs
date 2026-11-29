/* global console, process */
// Renders the Homebrew formula for one released version from that release's SHA256SUMS.
// Usage: node scripts/render-formula.mjs <version> <path to SHA256SUMS> > translify.rb
// The Homebrew workflow pushes the result to chesterbrains/homebrew-tap; nobody edits the formula by hand.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const RELEASES = 'https://github.com/chesterbrains/translify-cli/releases/download';

/** Hash of `translify-<asset>` in a `sha256sum` listing, or a refusal: an empty hash must never reach brew users. */
const hashOf = (sums, asset) => {
  for (const line of sums.split('\n')) {
    const match = /^([0-9a-f]{64})\s+\*?(\S+)$/.exec(line.trim());
    if (match && match[2] === `translify-${asset}`) return match[1];
  }

  throw new Error(`SHA256SUMS has no hash for translify-${asset}`);
};

/**
 * @param {string} version released version, `X.Y.Z` (no leading `v`, no prerelease suffix)
 * @param {string} sums text of the release's SHA256SUMS
 * @returns {string} the whole formula file
 */
export function renderFormula(version, sums) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Version must be X.Y.Z, got: ${JSON.stringify(version)}`);

  const binary = (asset) => `      url "${RELEASES}/v${version}/translify-${asset}"
      sha256 "${hashOf(sums, asset)}"`;

  // No `version` line: Homebrew reads it from the release URL, and its strict audit refuses a redundant one.
  return `class Translify < Formula
  desc "Push, pull and publish Translify translations from your repository"
  homepage "https://github.com/chesterbrains/translify-cli"
  license "MIT"

  on_macos do
    on_arm do
${binary('darwin-arm64')}
    end
    on_intel do
${binary('darwin-x64')}
    end
  end

  on_linux do
    on_arm do
${binary('linux-arm64')}
    end
    on_intel do
${binary('linux-x64')}
    end
  end

  def install
    bin.install Dir["translify-*"].first => "translify"
  end

  test do
    assert_equal version.to_s, shell_output("#{bin}/translify --version").strip
  end
end
`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [version, sumsPath] = process.argv.slice(2);
  try {
    if (!version || !sumsPath) throw new Error('Usage: node scripts/render-formula.mjs <version> <path to SHA256SUMS>');
    process.stdout.write(renderFormula(version, readFileSync(sumsPath, 'utf8')));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
