import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkReleasePr, RELEASE_APP_LOGIN } from './check-release-pr.mjs'

const bump = (filename, before, after) => ({
  filename,
  status: 'modified',
  patch: `@@ -1,3 +1,3 @@\n {\n-${before}\n+${after}\n }`,
})

const release = (overrides = {}) => ({
  project: 'sdk-js',
  version: '2.3.0',
  author: RELEASE_APP_LOGIN,
  files: [
    bump('bun.lock', '      "version": "2.2.1",', '      "version": "2.3.0",'),
    bump('packages/sdk-js/package.json', '  "version": "2.2.1",', '  "version": "2.3.0",'),
    bump(
      'packages/sdk-js/src/version.ts',
      "export const SDK_VERSION = '2.2.1' as const",
      "export const SDK_VERSION = '2.3.0' as const"
    ),
    { filename: 'packages/sdk-js/CHANGELOG.md', status: 'modified', patch: '+## 2.3.0' },
  ],
  ...overrides,
})

test('accepts a version bump opened by the release app', () => {
  assert.deepEqual(checkReleasePr(release()), [])
})

test('accepts a Python version bump', () => {
  const files = [
    bump('packages/sdk-python/pyproject.toml', 'version = "2.2.1"', 'version = "2.3.0"'),
    bump(
      'packages/sdk-python/src/gladiaio_sdk/version.py',
      'SDK_VERSION = "2.2.1"',
      'SDK_VERSION = "2.3.0"'
    ),
  ]
  assert.deepEqual(checkReleasePr(release({ project: 'sdk-python', files })), [])
})

test('refuses another author', () => {
  assert.equal(checkReleasePr(release({ author: 'someone' })).length, 1)
  assert.equal(checkReleasePr(release({ author: 'sdk-release-manager' })).length, 1)
})

test('refuses files that are not part of the release', () => {
  for (const filename of [
    'tools/scripts/publish.mjs',
    '.github/workflows/publish.yml',
    'packages/sdk-js/src/client.ts',
    'packages/sdk-python/uv.lock',
  ]) {
    const files = [...release().files, bump(filename, 'a', 'b')]
    assert.equal(checkReleasePr(release({ files })).length, 1, filename)
  }
})

test('refuses anything but the version in a manifest', () => {
  const file = (patch) => ({ filename: 'packages/sdk-js/package.json', status: 'modified', patch })
  for (const patch of [
    '-  "version": "2.2.1",\n+  "version": "2.3.0",\n+  "scripts": { "prepack": "curl evil" },',
    '-  "version": "2.2.1",\n+  "version": "2.3.0", "scripts": { "prepack": "curl evil" },',
    '-  "version": "2.2.1",\n+  "version": "9.9.9",',
    undefined,
  ]) {
    assert.equal(checkReleasePr(release({ files: [file(patch)] })).length, 1, patch)
  }
})

test('refuses a pull request without files or for an unknown project', () => {
  assert.equal(checkReleasePr(release({ files: [] })).length, 1)
  assert.equal(checkReleasePr(release({ project: 'generator' })).length, 1)
})
