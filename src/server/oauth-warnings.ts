import { isLoopbackHostname } from "./config.js";
import { log } from "./log.js";

/**
 * What an agent's sign-in may still say and a later release will refuse.
 *
 * 0.2.2 took all of it, so this release does as well, and tells whoever runs
 * the server while there is time to change the agent. Nothing is given away by
 * either: a code goes only to the address registered, and a token is only ever
 * good here.
 *
 * Anybody may register an agent and start a sign-in, so a line repeats nothing
 * a stranger wrote but a host, as the URL parser left it. Each is said once,
 * and after a hundred no more are.
 */
const said = new Set<string>();
const MOST_SAID = 100;

function sayOnce(line: string) {
  if (said.has(line) || said.size >= MOST_SAID) return;
  said.add(line);
  log.warn(line);
}

const parsed = (value: string) => (URL.canParse(value) ? new URL(value) : null);
/** No host is longer, and a query string may hold one that is. */
const hostOf = (url: URL) => url.host.slice(0, 253) || "somewhere with no host";

/** Where an agent asks to be sent back to, once its registration or request was taken. */
export function warnOfRedirect(redirectUri: string) {
  const url = parsed(redirectUri);
  if (!url) {
    sayOnce(
      "An agent gave an address to come back to that is not a URL. A later release will " +
        "refuse it. Update the agent, or tell whoever makes it.",
    );
  } else if (url.protocol === "http:" && !isLoopbackHostname(url.hostname)) {
    sayOnce(
      `An agent comes back to ${hostOf(url)} over plain http, which anybody on the way can ` +
        "read. A later release will refuse it. Give the agent an https address.",
    );
  }
}

/** Which server an agent said it wanted, once it was let in to this one. */
export function warnOfResource(resources: readonly string[], baseUrl: string) {
  const here = new URL(baseUrl);
  for (const resource of resources) {
    const url = parsed(resource);
    if (url?.origin === here.origin) continue;
    sayOnce(
      `An agent asked for access to ${url ? hostOf(url) : "something that is not a URL"} and ` +
        `was given it to ${here.host}, which is this server. A later release will refuse it. ` +
        "Check the address the agent has, and APP_BASE_URL.",
    );
  }
}
