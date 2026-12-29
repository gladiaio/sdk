/**
 * Canonical UUID (8-4-4-4-12 hex). Job IDs are interpolated into request paths, so anything
 * else (`/`, `..`, `?`, `#`, absolute URLs, ...) is rejected to prevent path traversal.
 */
const JOB_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Return `jobId` if it is a canonical UUID, otherwise throw.
 */
export function assertValidJobId(jobId: unknown): string {
  if (typeof jobId !== 'string' || !JOB_ID_PATTERN.test(jobId)) {
    throw new Error(`Invalid job id ${JSON.stringify(jobId)}: expected a UUID`)
  }
  return jobId
}

/**
 * Build `${basePath}/${jobId}` (or `${basePath}/${jobId}/${suffix}`) after validating `jobId`.
 */
export function buildJobUrl(basePath: string, jobId: string, suffix?: string): string {
  const path = `${basePath}/${assertValidJobId(jobId)}`
  return suffix ? `${path}/${suffix}` : path
}
