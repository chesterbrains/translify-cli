import { describe, expect, it } from 'vitest';

import { renderFormula } from './render-formula.mjs';

const HASH = {
  'darwin-arm64': 'a'.repeat(64),
  'darwin-x64': 'b'.repeat(64),
  'linux-arm64': 'c'.repeat(64),
  'linux-x64': 'd'.repeat(64),
  'windows-x64.exe': 'e'.repeat(64),
};

// The format `sha256sum translify-* > SHA256SUMS` writes in the release workflow.
const SUMS = `${Object.entries(HASH)
  .map(([asset, hash]) => `${hash}  translify-${asset}`)
  .join('\n')}\n`;

const EXPECTED = `class Translify < Formula
  desc "Push, pull and publish Translify translations from your repository"
  homepage "https://github.com/chesterbrains/translify-cli"
  license "MIT"

  on_macos do
    on_arm do
      url "https://github.com/chesterbrains/translify-cli/releases/download/v0.15.1/translify-darwin-arm64"
      sha256 "${HASH['darwin-arm64']}"
    end
    on_intel do
      url "https://github.com/chesterbrains/translify-cli/releases/download/v0.15.1/translify-darwin-x64"
      sha256 "${HASH['darwin-x64']}"
    end
  end

  on_linux do
    on_arm do
      url "https://github.com/chesterbrains/translify-cli/releases/download/v0.15.1/translify-linux-arm64"
      sha256 "${HASH['linux-arm64']}"
    end
    on_intel do
      url "https://github.com/chesterbrains/translify-cli/releases/download/v0.15.1/translify-linux-x64"
      sha256 "${HASH['linux-x64']}"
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

describe('renderFormula', () => {
  it('renders the whole formula for a version', () => {
    expect(renderFormula('0.15.1', SUMS)).toBe(EXPECTED);
  });

  it.each(['v0.15.1', '0.15', '1.0.0-rc.1', '0.15.1; rm -rf /', '0.15.1\n', ''])('refuses version %j', (version) => {
    expect(() => renderFormula(version, SUMS)).toThrow('Version must be X.Y.Z');
  });

  it.each(['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'])('refuses sums without %s', (asset) => {
    const sums = SUMS.split('\n')
      .filter((line) => !line.endsWith(`translify-${asset}`))
      .join('\n');

    expect(() => renderFormula('0.15.1', sums)).toThrow(`SHA256SUMS has no hash for translify-${asset}`);
  });

  it('refuses a hash that is not 64 hex characters', () => {
    const sums = SUMS.replace(HASH['darwin-arm64'], 'a'.repeat(10));

    expect(() => renderFormula('0.15.1', sums)).toThrow('SHA256SUMS has no hash for translify-darwin-arm64');
  });

  it('reads the binary-mode marker sha256sum may write before the name', () => {
    const sums = SUMS.replaceAll('  translify-', ' *translify-');

    expect(renderFormula('0.15.1', sums)).toBe(EXPECTED);
  });

  // `brew audit --strict` refuses an explicit version equal to the one it reads from the URL, and the tap's
  // check would then never promote a formula.
  it('leaves the version to the release URL', () => {
    expect(renderFormula('0.15.1', SUMS)).not.toMatch(/^\s*version /m);
  });

  it('does not mention the windows asset', () => {
    expect(renderFormula('0.15.1', SUMS)).not.toContain('windows');
  });
});
