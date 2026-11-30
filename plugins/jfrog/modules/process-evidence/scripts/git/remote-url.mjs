// A git remote URL can carry a token (`https://user:ghp_…@github.com/…`).
// Remotes are uploaded with every session, so the credentials are removed
// first. The user's git config is never changed.

const URL_FORM = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)(.*)$/s;
// `user@host:path` with no scheme. The host part has no `/` or `\`, so a
// Windows path such as `C:\repo` does not match.
const SCP_FORM = /^([^@/\\\s]+)@([^:/\\\s]+:(?!\/).*)$/s;
const HTTP_SCHEMES = new Set(["http", "https"]);

/**
 * The remote without its secrets:
 * - a password is always dropped;
 * - an http(s) user is dropped too, since it is often the token itself
 *   (`https://ghp_…@github.com/…`), unless it is the conventional `git`;
 * - an ssh or scp-style user (`git@github.com:org/repo.git`) is kept;
 * - a URL's query and fragment are dropped (`?private_token=…`), since git
 *   does not need them to name a repository.
 * Anything else, such as a local path, is returned as it is.
 * @param {unknown} remote
 * @returns {string | null} null when the remote is empty
 */
export function redactRemoteUrl(remote) {
  if (remote == null || remote === "") return null;
  const text = String(remote);
  const url = URL_FORM.exec(text);
  if (url) {
    const [, scheme, authority, rest] = url;
    const path = rest.replace(/[?#].*$/s, "");
    const at = authority.lastIndexOf("@");
    if (at < 0) return `${scheme}://${authority}${path}`;
    const user = userOf(authority.slice(0, at));
    const keepUser =
      user && (!HTTP_SCHEMES.has(scheme.toLowerCase()) || user === "git");
    return `${scheme}://${keepUser ? user + "@" : ""}${authority.slice(at + 1)}${path}`;
  }
  const scp = SCP_FORM.exec(text);
  if (scp && scp[1].includes(":")) return `${userOf(scp[1])}@${scp[2]}`;
  return text;
}

function userOf(userinfo) {
  const colon = userinfo.indexOf(":");
  return colon < 0 ? userinfo : userinfo.slice(0, colon);
}
