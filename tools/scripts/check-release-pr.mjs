// Decides whether a merged pull request may be published: it must have been opened by the
// release GitHub App and only bump the version of the released project. Anything else, such as
// a hand-made `release/*` branch that also edits a build script, is refused.
//
// Reads `{ author, files }` on stdin, where `files` is the response of GitHub's
// "list pull requests files" endpoint. Only uses Node built-ins: it runs before any install.

import { pathToFileURL } from 'node:url'

export const RELEASE_APP_LOGIN = 'sdk-release-manager[bot]'

const RELEASE_FILES = {
  'sdk-js': {
    changelog: 'packages/sdk-js/CHANGELOG.md',
    versioned: ['bun.lock', 'packages/sdk-js/package.json', 'packages/sdk-js/src/version.ts'],
  },
  'sdk-python': {
    changelog: 'packages/sdk-python/CHANGELOG.md',
    versioned: [
      'e2e/e2e-python/uv.lock',
      'packages/sdk-python/pyproject.toml',
      'packages/sdk-python/src/gladiaio_sdk/version.py',
      'packages/sdk-python/uv.lock',
    ],
  },
}

// `"version": "1.2.3",`, `version = "1.2.3"` and `export const SDK_VERSION = '1.2.3' as const`
const VERSION_LINE =
  /^(?:"version": "(\d+\.\d+\.\d+)",?|version = "(\d+\.\d+\.\d+)"|SDK_VERSION = "(\d+\.\d+\.\d+)"|export const SDK_VERSION = '(\d+\.\d+\.\d+)' as const)$/

function versionOf(line) {
  return VERSION_LINE.exec(line.trim())?.slice(1).find(Boolean)
}

/** Returns the reasons to refuse the pull request, empty when it can be published. */
export function checkReleasePr({ project, version, author, files }) {
  const allowed = RELEASE_FILES[project]
  if (!allowed) {
    return [`unknown project ${project}`]
  }

  const problems = []
  if (author !== RELEASE_APP_LOGIN) {
    problems.push(`opened by ${author}, expected ${RELEASE_APP_LOGIN}`)
  }
  if (!Array.isArray(files) || files.length === 0) {
    problems.push('no changed files')
    return problems
  }

  for (const { filename, status, patch } of files) {
    if (filename === allowed.changelog && ['added', 'modified'].includes(status)) {
      continue
    }
    if (!allowed.versioned.includes(filename)) {
      problems.push(`${filename} is not a release file of ${project}`)
      continue
    }
    // GitHub leaves `patch` out of diffs that are too large: refuse what cannot be checked.
    if (status !== 'modified' || !patch) {
      problems.push(`${filename} cannot be checked (${status})`)
      continue
    }
    const changed = patch.split('\n').filter((line) => /^[+-]/.test(line))
    const added = changed.filter((line) => line.startsWith('+'))
    const onlyBumps =
      added.length === 1 &&
      changed.length === 2 &&
      changed.every((line) => versionOf(line.slice(1))) &&
      versionOf(added[0].slice(1)) === version
    if (!onlyBumps) {
      problems.push(`${filename} changes more than the version to ${version}`)
    }
  }
  return problems
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [project, version] = process.argv.slice(2)
  let input = ''
  for await (const chunk of process.stdin) {
    input += chunk
  }
  const problems = checkReleasePr({ project, version, ...JSON.parse(input) })
  if (problems.length > 0) {
    console.error('This pull request is not a release opened by the Release workflow:')
    for (const problem of problems) {
      console.error(`- ${problem}`)
    }
    console.error('To publish what is on main anyway, run the Publish workflow manually.')
    process.exit(1)
  }
}
