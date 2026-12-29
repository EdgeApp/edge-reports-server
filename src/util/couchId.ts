/**
 * Checks that an untrusted string is safe to look up as a CouchDB document id.
 *
 * Nano only escapes ids that don't match `/^_design|_local/`, so an id like
 * `_local/../../_all_dbs` becomes a request for any path on the database
 * server, using our own login. Ids like `_all_docs` or `..` survive escaping,
 * but still name something other than a document. We never store ordinary
 * documents under any of these.
 */
export function isSafeCouchId(id: unknown): id is string {
  return (
    typeof id === 'string' &&
    id !== '' &&
    id !== '.' &&
    id !== '..' &&
    !id.startsWith('_') &&
    !id.includes('_local')
  )
}
