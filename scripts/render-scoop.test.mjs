import { describe, expect, it } from 'vitest';

import { renderScoop } from './render-scoop.mjs';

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

const EXPECTED = `{
    "version": "0.15.1",
    "description": "Push, pull and publish Translify translations from your repository",
    "homepage": "https://github.com/chesterbrains/translify-cli",
    "license": "MIT",
    "architecture": {
        "64bit": {
            "url": "https://github.com/chesterbrains/translify-cli/releases/download/v0.15.1/translify-windows-x64.exe",
            "hash": "${HASH['windows-x64.exe']}"
        }
    },
    "bin": [
        [
            "translify-windows-x64.exe",
            "translify"
        ]
    ]
}
`;

describe('renderScoop', () => {
  it('renders the whole manifest for a version', () => {
    expect(renderScoop('0.15.1', SUMS)).toBe(EXPECTED);
  });

  it.each(['v0.15.1', '0.15', '1.0.0-rc.1', '0.15.1; rm -rf /', '0.15.1\n', ''])('refuses version %j', (version) => {
    expect(() => renderScoop(version, SUMS)).toThrow('Version must be X.Y.Z');
  });

  it('refuses sums without the windows asset', () => {
    const sums = SUMS.split('\n')
      .filter((line) => !line.endsWith('translify-windows-x64.exe'))
      .join('\n');

    expect(() => renderScoop('0.15.1', sums)).toThrow('SHA256SUMS has no hash for translify-windows-x64.exe');
  });

  it('refuses a hash that is not 64 hex characters', () => {
    const sums = SUMS.replace(HASH['windows-x64.exe'], 'e'.repeat(10));

    expect(() => renderScoop('0.15.1', sums)).toThrow('SHA256SUMS has no hash for translify-windows-x64.exe');
  });

  it('reads the binary-mode marker sha256sum may write before the name', () => {
    expect(renderScoop('0.15.1', SUMS.replaceAll('  translify-', ' *translify-'))).toBe(EXPECTED);
  });

  // Scoop on Arm Windows falls back to 64bit (probed 2026-12-13), and the release job is the only updater.
  it('serves one architecture and carries no updater', () => {
    const manifest = JSON.parse(renderScoop('0.15.1', SUMS));

    expect(Object.keys(manifest.architecture)).toEqual(['64bit']);
    expect(manifest).not.toHaveProperty('checkver');
    expect(manifest).not.toHaveProperty('autoupdate');
  });
});
