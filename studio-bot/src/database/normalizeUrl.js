/**
 * Normalizes PostgreSQL connection strings so that special characters in
 * credentials (such as `#`, `@`, `%`, etc.) do not corrupt the WHATWG URL
 * parser or cause `TypeError: Invalid URL` at runtime.
 *
 * In PostgreSQL connection URIs, characters like `#` in passwords are treated
 * by `new URL()` as the beginning of a fragment unless percent-encoded.
 *
 * @param {string} raw - Raw connection string from process.env.DATABASE_URL
 * @returns {string} - Normalized connection string with encoded userinfo
 */
export function normalizePostgresUrl(raw) {
    if (!raw || typeof raw !== 'string') return raw
    const trimmed = raw.trim()

    // Unix domain socket paths start with '/'
    if (trimmed.startsWith('/')) return trimmed

    const protoMatch = trimmed.match(/^(postgres(?:ql)?:\/\/)(.*)$/i)
    if (!protoMatch) return trimmed
    const proto = protoMatch[1]
    const rest = protoMatch[2]

    // Separate query string if present
    const qIdx = rest.indexOf('?')
    const beforeQuery = qIdx === -1 ? rest : rest.slice(0, qIdx)
    const query = qIdx === -1 ? '' : rest.slice(qIdx)

    // The last '@' before query params separates userinfo from host[:port][/dbname]
    const lastAt = beforeQuery.lastIndexOf('@')
    if (lastAt === -1) {
        return trimmed
    }

    const userInfo = beforeQuery.slice(0, lastAt)
    const hostAndPath = beforeQuery.slice(lastAt + 1)

    // Split userinfo into user and password at the first colon
    const firstColon = userInfo.indexOf(':')
    let user, pass
    if (firstColon === -1) {
        user = userInfo
        pass = null
    } else {
        user = userInfo.slice(0, firstColon)
        pass = userInfo.slice(firstColon + 1)
    }

    const safeEncode = (str) => {
        try {
            str = decodeURIComponent(str)
        } catch {
            // retain original string if decoding fails
        }
        return encodeURIComponent(str)
    }

    const encodedUser = safeEncode(user)
    const encodedPass = pass !== null ? ':' + safeEncode(pass) : ''

    return `${proto}${encodedUser}${encodedPass}@${hostAndPath}${query}`
}
