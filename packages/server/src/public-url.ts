/** The URL people reach the server at, or why it cannot be one. */
export function readPublicUrl(given: string): URL | string {
  let url: URL;
  try {
    url = new URL(given);
  } catch {
    return `\`${given}\` is not a URL: give one as \`https://design.example.com\`.`;
  }
  // The tokens and the cookies go in clear without TLS: only to this machine, to try it.
  const here = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && here)) {
    return `\`${given}\` must be an \`https:\` URL: the credentials would be sent in clear.`;
  }
  if (`${url.origin}/` !== url.href) {
    return `\`${given}\` must be the address alone, with no path: \`${url.origin}\`.`;
  }
  return url;
}
