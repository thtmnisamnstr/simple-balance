import { betterAuth, type BetterAuthOptions, type BetterAuthPlugin } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { eq } from "drizzle-orm";
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, type Actor } from "../shared/domain.js";
import { APP_NAME } from "../shared/version.js";
import {
  isLedgerUserAuthorized,
  mayCreateProviderAccount,
  mayCreateAuthUser,
  mayCreateSession,
} from "./auth-policy.js";
import { getConfig, type LogLevel } from "./config.js";
import { mailEnabled, passwordResetMessage, sendMail, verificationMessage } from "./mail.js";
import { isBootstrapClaim } from "./registration-context.js";
import { revokeAllConnectedApps } from "./services/connected-apps.js";
import { getDb } from "./db/client.js";
import { authDatabase } from "./db/oauth-transaction.js";
import * as schema from "./db/schema.js";
import { user } from "./db/schema.js";
import { log } from "./log.js";
import { internalErrors } from "./metrics.js";
import { oauthPlugins } from "./oauth-provider.js";

/**
 * What this deployment asks Google for, said once.
 *
 * Better Auth puts `email profile openid` in front of whatever `scope` names
 * unless `disableDefaultScope` is set, so naming the three here as well sent
 * each of them twice on every sign-in. Google ignores the repeats, and the
 * consent screen and the authorization URL are what a person checking what
 * this app asks for actually reads.
 */
export function googleProviderOptions(clientId: string, clientSecret: string) {
  return {
    clientId,
    clientSecret,
    disableDefaultScope: true,
    scope: ["openid", "email", "profile"],
    prompt: "select_account" as const,
  };
}

/**
 * What the auth library says when something goes wrong, and where it says it.
 *
 * Two options, and each closes a way round `log`. `logger.log` sends the lines
 * the library writes on purpose through `fromLibrary`: the gate `LOG_LEVEL`
 * means everywhere, and the one that takes every email address out, where at
 * the default level the library logged the address of every sign-up naming an
 * account that already exists. `level` is given as well, so a line the gate
 * would drop is never redacted first; with a `log` function the library
 * formats nothing, so there are no colors to turn off.
 *
 * `onAPIError.throw` is for the errors nobody meant to log. Anything that is
 * not the library's own `APIError` otherwise falls through to its router's last
 * resort, which writes `# SERVER_ERROR:` and the error whole to `console` and
 * answers an empty 500: round the gate, and with everything the error carries.
 * A failed query's message holds its bound parameters, and in an auth route
 * those are addresses and OAuth tokens. Thrown on, it reaches Hono's `onError`
 * instead, which narrows it through `log.failure` like any other failure and
 * answers in the error envelope.
 *
 * `throw` rather than an `onError` that throws, which is how this was done on
 * 1.6: 1.7 catches what `onError` throws, logs it, and goes on to the last
 * resort anyway. The library's own errors are still answered by its router
 * either way, and `serverErrorReporting` below is what logs a 500 among them.
 *
 * Exported for `tests/auth-log.test.ts`, which drives the library's own routes
 * with exactly these options over an in-memory adapter. A refused Google
 * sign-up happens only past a database read, and these are the part of the
 * instance that decides what it logs and what it answers.
 */
export function authReporting(level: LogLevel): Pick<BetterAuthOptions, "logger" | "onAPIError"> {
  return {
    logger: {
      level,
      log: (lineLevel: LogLevel, message: unknown, ...parts: unknown[]) =>
        log.fromLibrary("Better Auth", lineLevel, message, ...parts),
    },
    onAPIError: {
      // Where Better Auth sends a person when a flow fails before reaching
      // anything of ours — an MCP client's authorization link naming a client
      // that does not exist, most often. Unset, production sends them to
      // `/?error=…`, which landed on the Overview with nothing on screen saying
      // why. The browser app answers this path with a page that does.
      errorURL: "/auth-error",
      throw: true,
    },
  };
}

/**
 * A line in the log for a request the library answered with a 500 of its own.
 *
 * It turns those into responses without an error reaching anything of ours, so
 * nothing else would say one had happened. What is logged is the body, which
 * is what the caller was told. A refusal is not logged: the response says it.
 */
export const serverErrorReporting: BetterAuthPlugin = {
  id: "simple-balance-error-reporting",
  onResponse: async (response) => {
    if (response.status < 500) return;
    const body = await response.clone().text();
    log.fromLibrary("Better Auth", "error", `Answered ${response.status}: ${body}`);
  },
};

function createAuthInstance() {
  const config = getConfig();
  // Both features act on password accounts. In google mode there are none, and
  // offering a reset there would mint a credential the account policy refuses.
  const canSendMail = config.localAuthEnabled && mailEnabled();
  return betterAuth({
    appName: APP_NAME,
    baseURL: config.baseUrl,
    basePath: "/api/auth",
    secret: config.authSecret,
    trustedOrigins: [config.baseUrl],
    ...authReporting(config.logLevel),
    // Counted in PostgreSQL rather than in the process. In memory the bound is
    // per replica, so it is multiplied by the replica count and a guesser only
    // has to spread their attempts; the table is the only place every replica
    // can agree on. A refused attempt costs one indexed read and one update,
    // which is what it costs to have a bound at all.
    rateLimit: {
      enabled: config.isProduction,
      storage: "database",
      modelName: "rateLimit",
      customRules: {
        // `api.ts` counts these, before the exchange rather than during it.
        "/oauth2/token": false,
        // The library limits every other path that takes a password to this,
        // and leaves whoever holds a stolen session a hundred guesses at once.
        "/verify-password": { window: 10, max: 3 },
      },
    },
    advanced: {
      trustedProxyHeaders: config.trustProxy,
      // Better Auth otherwise awaits sendVerificationEmail and
      // sendResetPassword inline. That puts a slow relay in front of a person
      // waiting on a sign-up button, and makes the response time differ
      // depending on whether the address was already taken, which is a way to
      // ask the server who has an account. Handing the promise off makes every
      // branch answer at the same speed.
      backgroundTasks: {
        handler: (promise: Promise<unknown>) => {
          void promise.catch((error) => {
            log.failure("A background auth task failed", error);
            // The response went out before this ran, so nothing else will
            // ever report it: no status carries it, and the person who asked
            // for the link sees the same "check your inbox" either way. A
            // relay that refuses is counted by `sendMail` itself, which does
            // not throw, so what arrives here is something nobody meant.
            internalErrors.inc({ surface: "auth_background" });
          });
        },
      },
      // Rate limiting counts per client address, read from x-forwarded-for.
      // That header is only worth believing because every request reaching this
      // handler has passed through withCountableClientAddress, which replaces
      // it with the peer address of the connection unless a proxy is trusted.
    },
    emailAndPassword: {
      enabled: config.localAuthEnabled,
      minPasswordLength: PASSWORD_MIN_LENGTH,
      maxPasswordLength: PASSWORD_MAX_LENGTH,
      // Both of these need somewhere to send a link. A deployment with no mail
      // server keeps the behavior it has always had: no reset, and an address
      // nobody is asked to prove. Configure SMTP_HOST and MAIL_FROM and the two
      // switch on together, because requiring an address to be confirmed
      // without being able to send the confirmation would lock everybody out.
      requireEmailVerification: canSendMail,
      // Somebody resetting a password is often doing it because somebody else
      // has it. Leaving that person's session open would defeat the point, so
      // a reset signs everybody out and the new password is what gets back in.
      revokeSessionsOnPasswordReset: true,
      onPasswordReset: async ({ user: resetUser }) => {
        await revokeAllConnectedApps(resetUser.id);
      },
      ...(canSendMail
        ? {
            sendResetPassword: async ({ user, url }) => {
              await sendMail({
                to: user.email,
                ...passwordResetMessage(url, config.baseUrl),
              });
            },
          }
        : {}),
    },
    ...(canSendMail
      ? {
          emailVerification: {
            sendVerificationEmail: async ({ user, url }) => {
              await sendMail({
                to: user.email,
                ...verificationMessage(url, config.baseUrl),
              });
            },
            sendOnSignUp: true,
            // Somebody who lost the first message can ask for another by
            // trying to sign in, which is what they will do anyway.
            sendOnSignIn: true,
            // Deliberately not autoSignInAfterVerification. The token is a
            // stateless JWT that stays valid for its hour, so anyone who came
            // by the link afterward would be signed in as its owner. Opening
            // it confirms the address; signing in still takes the password.
            expiresIn: 3600,
          },
        }
      : {}),
    account: {
      encryptOAuthTokens: true,
      accountLinking: {
        enabled: true,
        disableImplicitLinking: true,
        allowDifferentEmails: false,
        allowUnlinkingAll: false,
      },
    },
    database: drizzleAdapter(authDatabase, {
      provider: "pg",
      schema,
      usePlural: false,
      transaction: true,
    }),
    socialProviders: config.googleAuthEnabled
      ? { google: googleProviderOptions(config.googleClientId!, config.googleClientSecret!) }
      : {},
    databaseHooks: {
      user: {
        create: {
          before: async (newUser, context) => {
            if (!mayCreateAuthUser(newUser.email, context?.path, newUser.emailVerified)) {
              return false;
            }
            // Two local sign-ups are settled here rather than left to wait on
            // a message.
            //
            // The first is the account claimed with the code printed to the
            // server's own log, which proves control of this deployment better
            // than an inbox does. Asking for the round-trip as well would mean
            // a mail server configured slightly wrong locks the operator out of
            // the instance they just created, with the setup code spent.
            //
            // The second is any account made while no mail server is set. Such
            // a deployment never asked, so it must not withhold anything later:
            // otherwise the day somebody sets SMTP_HOST is the day everyone who
            // signed up before it stops being able to sign in.
            if (context?.path === "/sign-up/email" && (isBootstrapClaim() || !canSendMail)) {
              return { data: { ...newUser, emailVerified: true } };
            }
            return true;
          },
        },
      },
      session: {
        create: {
          before: async (newSession, context) => {
            // Through the hook's own adapter, which runs on the transaction's
            // connection. Every session this app creates comes from a request,
            // so there always is one; a caller with none is refused rather than
            // read for through the pool, which is the deadlock AGENTS.md names.
            const transactionAdapter = context?.context.internalAdapter;
            if (!transactionAdapter) return false;
            const linkedAccounts = await transactionAdapter.findAccounts(newSession.userId);
            return mayCreateSession(context?.path, linkedAccounts);
          },
        },
      },
      account: {
        create: {
          before: async (newAccount) => mayCreateProviderAccount(newAccount.providerId),
        },
      },
    },
    plugins: [serverErrorReporting, ...oauthPlugins(config.baseUrl)],
  });
}

type ConcreteAuth = ReturnType<typeof createAuthInstance>;
let authInstance: ConcreteAuth | undefined;

export function getAuth(): ConcreteAuth {
  if (authInstance) return authInstance;
  const created = createAuthInstance();
  authInstance = created;
  return created;
}

export async function getWebIdentity(headers: Headers) {
  const session = await getAuth().api.getSession({ headers });
  if (!session || !(await isLedgerUserAuthorized(session.user.id))) {
    return null;
  }
  return session;
}

export async function actorFromMcpSession(session: {
  userId: string;
  clientId: string;
  scopes: string[];
}): Promise<{ actor: Actor; scopes: Set<string> } | null> {
  const [authUser] = await getDb()
    .select({ id: user.id })
    .from(user)
    .where(eq(user.id, session.userId))
    .limit(1);
  if (!authUser || !(await isLedgerUserAuthorized(authUser.id))) {
    return null;
  }
  return {
    actor: {
      userId: authUser.id,
      source: "mcp",
      clientId: session.clientId,
    },
    scopes: new Set(session.scopes),
  };
}
