/**
 * Optional referral id: `--ref <id>` or `HYDRADB_REF`. A bad value is ignored,
 * so setup behaves as if none was given.
 *
 * The charset matches the homepage command: letters, digits, `.`, `_`, `:`
 * and `-`, at most 100 characters. Claim links keep their secret in the
 * fragment (`/claim#token`); `ref` goes in the query string before that.
 */

/** Same characters the homepage accepts, and short enough to put on a link. */
export const REF_SHAPE = /^[A-Za-z0-9._:-]{1,100}$/;

/** The id when it is usable; otherwise undefined. */
export function parseRef(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const id = value.trim();
  return REF_SHAPE.test(id) ? id : undefined;
}

/** `--ref` wins when it is usable; otherwise `HYDRADB_REF`. */
export function resolveRef(flag: unknown, envValue: unknown): string | undefined {
  return parseRef(flag) ?? parseRef(envValue);
}

/** Sign-up and claim pages the tool prints. Other links are left alone. */
function isSignupOrClaim(url: URL): boolean {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  return path === "/sign-up" || path === "/signup" || path === "/sign-in" || path === "/signin" || path === "/claim";
}

/** `url` with `ref=<id>` in the query string, before any `#` fragment. */
export function withRef(url: string, ref: string | undefined): string {
  if (!ref) return url;
  try {
    const parsed = new URL(url);
    if (!isSignupOrClaim(parsed)) return url;
    // Keep a ref the link already carries, so a second pass does not add another.
    if (!parsed.searchParams.has("ref")) parsed.searchParams.set("ref", ref);
    return parsed.toString();
  } catch {
    return url;
  }
}

// Stop at a backslash: in --json output a newline is the two characters \ and n,
// and a URL must not swallow the text that follows it.
const URL_IN_TEXT = /https?:\/\/[^\s<>"'`\\]+/g;

/** Trailing punctuation that belongs to the sentence, not the URL. */
function splitUrl(raw: string): { url: string; tail: string } {
  const trimmed = raw.replace(/[),.;:]+$/g, "");
  return { url: trimmed, tail: raw.slice(trimmed.length) };
}

/** Every sign-up or claim URL in `text`, with `ref` appended. */
export function withRefInText(text: string, ref: string | undefined): string {
  if (!ref || !text) return text;
  return text.replace(URL_IN_TEXT, (raw) => {
    const { url, tail } = splitUrl(raw);
    return withRef(url, ref) + tail;
  });
}
