// What the package renderers (Homebrew formula, Scoop manifest) share: where a release's binaries live, and how
// a version and a hash are read. Both renderers refuse rather than guess, so nothing half-right reaches the tap.

export const RELEASES = 'https://github.com/chesterbrains/translify-cli/releases/download';

/** A released version is `X.Y.Z`: no leading `v`, no prerelease suffix. */
export function assertVersion(version) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Version must be X.Y.Z, got: ${JSON.stringify(version)}`);
}

/** Hash of `translify-<asset>` in a `sha256sum` listing, or a refusal: an empty hash must never reach users. */
export function hashOf(sums, asset) {
  for (const line of sums.split('\n')) {
    const match = /^([0-9a-f]{64})\s+\*?(\S+)$/.exec(line.trim());
    if (match && match[2] === `translify-${asset}`) return match[1];
  }

  throw new Error(`SHA256SUMS has no hash for translify-${asset}`);
}
