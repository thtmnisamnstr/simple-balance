import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Bot,
  CircleDollarSign,
  FileUp,
  Hash,
  History,
  Landmark,
  LayoutDashboard,
  LayoutTemplate,
  LogOut,
  Moon,
  Menu,
  ReceiptText,
  ChartColumn,
  Repeat,
  Settings,
  Sparkles,
  Sun,
  Tags,
  Target,
  UserRound,
  X,
} from "lucide-react";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import {
  addressCarriesLedgerText,
  isPlanSurfacePath,
  betweenPages,
  Navigate,
  NavLink,
  Route,
  Routes,
  useLocation,
  useSearchParams,
} from "./router.js";
import { ACCESS_LEVELS, isLedgerScope, STARTING_LEVEL } from "./agent-access.js";
import {
  answered,
  api,
  json,
  refusalSentence,
  signedOut,
  type AuthPublicOptions,
  type Session,
} from "./api.js";
import { authClient } from "./auth-client.js";
import { Alert, Button, Field, iconName, Input, Note } from "./components.js";
import { PageBoundary } from "./error-boundary.js";
import AccountsPage from "./pages/AccountsPage.js";
import AccountDetailPage from "./pages/AccountDetailPage.js";
import ActivityPage from "./pages/ActivityPage.js";
import AgentPage from "./pages/AgentPage.js";
import ExamplePage from "./pages/ExamplePage.js";
import CategoriesPage from "./pages/CategoriesPage.js";
import CategoryDetailPage from "./pages/CategoryDetailPage.js";
import PayeeDetailPage from "./pages/PayeeDetailPage.js";
import PayeesPage from "./pages/PayeesPage.js";
import TagDetailPage from "./pages/TagDetailPage.js";
import TagsPage from "./pages/TagsPage.js";
import DashboardPage from "./pages/DashboardPage.js";
import DuplicateReviewPage from "./pages/DuplicateReviewPage.js";
import TransferMatchesPage from "./pages/TransferMatchesPage.js";
import BudgetSetUpPage from "./pages/BudgetSetUpPage.js";
import BudgetsPage from "./pages/BudgetsPage.js";
import ReconcilePage from "./pages/ReconcilePage.js";
import BudgetYearPage from "./pages/BudgetYearPage.js";
import ReportsPage from "./pages/ReportsPage.js";
import ImportPage from "./pages/ImportPage.js";
import TemplateDetailPage from "./pages/TemplateDetailPage.js";
import RecurrencesPage from "./pages/RecurrencesPage.js";
import TemplatesPage from "./pages/TemplatesPage.js";
import { AdSlot, HouseAd } from "./ads.js";
import { useSearchAsRead } from "./SavedFilters.js";
import { PlanPage } from "./pages/PlanPage.js";
import SettingsPage from "./pages/SettingsPage.js";
import StagingPage from "./pages/StagingPage.js";
import TransactionsPage from "./pages/TransactionsPage.js";
import { detectedCurrency, detectedTimezone } from "./locale.js";
import { clearCachedTheme, useThemeSetting } from "./theme.js";
import { TimezoneProvider } from "./timezone.js";
import {
  AGENT_SIGN_IN_DAYS,
  tiersWithin,
  widestTier,
  type LedgerTier,
} from "../shared/agent-access.js";
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "../shared/domain.js";
import { APP_NAME } from "../shared/version.js";

/**
 * Reading order rather than alphabetical: where the money is and what moved it,
 * then the work waiting on you, then the things that file and repeat it, then
 * what it all adds up to. Budgets and Reports sit after Recurring because they
 * answer questions about a ledger somebody has already been keeping, not
 * something they do to it. Budgets comes first of the two: it is the question
 * with an intention behind it, and Reports is the one with none.
 */
const nav = [
  { to: "/", label: "Overview", icon: LayoutDashboard, end: true },
  { to: "/accounts", label: "Accounts", icon: Landmark },
  { to: "/transactions", label: "Transactions", icon: ReceiptText },
  { to: "/staged", label: "Staged", icon: Sparkles },
  { to: "/categories", label: "Categories", icon: Tags },
  { to: "/payees", label: "Payees", icon: UserRound },
  { to: "/tags", label: "Tags", icon: Hash },
  { to: "/templates", label: "Templates", icon: LayoutTemplate },
  { to: "/recurrences", label: "Recurring", icon: Repeat },
  { to: "/budgets", label: "Budgets", icon: Target },
  { to: "/reports", label: "Reports", icon: ChartColumn },
  { to: "/import", label: "Import/Export", icon: FileUp },
  { to: "/activity", label: "Activity", icon: History },
  { to: "/settings", label: "Settings", icon: Settings },
];

/**
 * A path the browser will read as a path on this site.
 *
 * `location.pathname` is whatever was typed, and `//elsewhere.example` is a
 * legal path that `window.location.assign` treats as a protocol-relative URL
 * to another origin. A backslash in that position is folded to a slash too.
 * Signing in must land back on this site, so anything else goes to the
 * overview instead.
 */
export function samePagePath(path: string) {
  return /^\/[^/\\]/.test(path) ? path : "/";
}

/**
 * Where signing in goes back to: the authorization an agent started, or the
 * page the sign-in screen is standing on.
 *
 * Without the fragment. The skip link leaves `#main` in the address, and
 * `location.assign` to the address a page is already at loads nothing when
 * there is a `#` in it, so the right password left somebody looking at the
 * form. A backslash is legal in a query, and Better Auth refuses to come back
 * to an address with one.
 */
export function returnAddress({ pathname, search }: { pathname: string; search: string }) {
  if (pathname !== "/sign-in") return samePagePath(pathname + search.replaceAll("\\", "%5C"));
  const asked = new URLSearchParams(search);
  return asked.has("client_id") && asked.has("redirect_uri")
    ? `/api/auth/mcp/authorize${search}`
    : "/";
}

/**
 * The deployment's privacy policy and terms of use, as links, or nothing.
 *
 * One function for both places that draw them, the sign-in screen and the
 * sidebar, so the words and their order cannot drift apart between the screen
 * somebody signs up on and the pages they use afterward. The words are the
 * documents' names in full: California's online privacy law asks for a link
 * that says "privacy", and "Terms" alone is a word somebody has to guess at.
 *
 * A new tab, as the privacy link always opened, because both are read partway
 * through something — a form half filled in, a ledger open — that following
 * the link should not throw away.
 */
function LegalLinks({
  documents,
  className,
}: {
  documents: AuthPublicOptions | undefined;
  className: string;
}) {
  const privacy = documents?.privacyPolicyUrl;
  const terms = documents?.termsOfUseUrl;
  if (!privacy && !terms) return null;
  return (
    <div className={`legal-links ${className}`}>
      {privacy ? (
        <a href={privacy} target="_blank" rel="noreferrer">
          Privacy policy
        </a>
      ) : null}
      {terms ? (
        <a href={terms} target="_blank" rel="noreferrer">
          Terms of use
        </a>
      ) : null}
    </div>
  );
}

/**
 * What creating an account accepts, in one sentence, for the button that does
 * the creating: the email form's "Create account", and "Continue with Google".
 *
 * One function for both so the two cannot come to say different things. Google
 * gets its own because that button creates an account too: config refuses to
 * start with Google on and an `ALLOWED_EMAILS` that admits nobody, so whoever
 * the list admits and has no account yet gets one from that press, with no
 * form in between. Only where there are terms to accept: a deployment with no
 * terms asks nobody to agree to any.
 */
function TermsAcceptance({
  id,
  withGoogle = false,
  documents,
}: {
  id: string;
  withGoogle?: boolean;
  documents: AuthPublicOptions;
}) {
  if (!documents.termsOfUseUrl) return null;
  return (
    <p className="auth-terms" id={id}>
      By creating an account{withGoogle ? " with Google" : ""} you accept the{" "}
      <a href={documents.termsOfUseUrl} target="_blank" rel="noreferrer">
        terms of use
      </a>
      {documents.privacyPolicyUrl ? (
        <>
          , and the{" "}
          <a href={documents.privacyPolicyUrl} target="_blank" rel="noreferrer">
            privacy policy
          </a>{" "}
          says how your information is used
        </>
      ) : null}
      .
    </p>
  );
}

function SignIn({
  error,
  interrupted,
}: {
  error?: Error;
  /** Whether a ledger was open on this page until a moment ago. */
  interrupted: boolean;
}) {
  const location = useLocation();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [setupToken, setSetupToken] = useState("");
  const confirmationInput = useRef<HTMLInputElement>(null);
  const termsNotice = useId();
  const googleTermsNotice = useId();
  const [localFormError, setLocalFormError] = useState("");
  // Null until somebody picks, so the screen can open on whichever form is
  // the likely one once the server says which deployment this is.
  const [registering, setRegistering] = useState<boolean | null>(null);
  const [recovering, setRecovering] = useState(false);
  const [resetRequested, setResetRequested] = useState(false);
  const [awaitingVerification, setAwaitingVerification] = useState(false);
  // Back from one of the two panels that stand in for the form, whose button
  // went with its panel. The form takes focus then, and never on a page load.
  const [cameBack, setCameBack] = useState(false);
  const options = useQuery({
    queryKey: ["auth-methods"],
    queryFn: () => api<AuthPublicOptions>("/api/auth/methods"),
    retry: false,
  });
  const oauthParams = new URLSearchParams(location.search);
  const isMcpAuthorization =
    location.pathname === "/sign-in" &&
    oauthParams.has("client_id") &&
    oauthParams.has("redirect_uri");
  const returnTo = returnAddress(location);
  const canRegister = options.data?.localRegistrationOpen ?? false;
  const setup = canRegister && (registering ?? options.data?.awaitingFirstAccount ?? false);
  const localAuth = useMutation({
    mutationFn: async () => {
      // A type narrowing, and never a sentence anybody reads: the form whose
      // submit runs this renders only once the options have answered, and a
      // query that answered keeps its data through a failed refetch.
      if (!options.data) throw new Error("Authentication options are unavailable");
      if (setup) {
        if (password !== confirmation) throw new Error("Passwords do not match");
        const response = await answered(
          fetch("/api/auth/sign-up/email", {
            method: "POST",
            credentials: "include",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name, email, password, setupToken }),
          }),
        );
        if (!response.ok) {
          throw new Error(
            refusalSentence(
              await response.json().catch(() => null),
              "Your account could not be created. Try again in a moment, and if it keeps happening, tell whoever runs this server.",
            ),
          );
        }
        // With verification on there is no session yet, and sending somebody to
        // a ledger they cannot open would only bounce them back here.
        if (options.data.emailVerificationRequired) {
          setAwaitingVerification(true);
          return;
        }
      } else {
        const result = await answered(
          authClient.signIn.email({
            email,
            password,
            rememberMe: true,
          }),
        );
        if (result.error) {
          // The password was right; the address has just never been confirmed.
          // Saying so, on the same panel as after signing up, is more use than
          // repeating the refusal. Another link is already on its way.
          if (
            result.error.code === "EMAIL_NOT_VERIFIED" ||
            result.error.message === "Email not verified"
          ) {
            setAwaitingVerification(true);
            return;
          }
          throw new Error(
            refusalSentence(result.error, "Signing in did not finish. Try again in a moment."),
          );
        }
      }
      // Assigning the address already open is a move to its `#` when it has one,
      // and the skip link leaves one behind: the page would stay as it is, on
      // this screen, signed in.
      const target = new URL(returnTo, window.location.href);
      if (target.href === window.location.href) window.location.reload();
      else window.location.assign(returnTo);
    },
  });
  const googleAuth = useMutation({
    mutationFn: async () => {
      const { error: refused } = await authClient.signIn.social({
        provider: "google",
        callbackURL: returnTo,
        // Carries the authorization parameters back, so a failed attempt
        // returns to a page that can still finish the flow rather than to a
        // bare sign-in screen.
        errorCallbackURL: `/sign-in${
          isMcpAuthorization ? `${location.search}&auth_error=google` : "?auth_error=google"
        }`,
      });
      // The client goes to Google by itself when it may. What it is refused
      // with is worded for whoever wrote the request, so it is not repeated.
      if (refused) {
        throw new Error(
          refused.status === 429
            ? "That was too many tries in a row. Wait a moment, then try again."
            : "Google sign-in could not start. Reload this page and try again.",
        );
      }
    },
  });
  const requestReset = useMutation({
    mutationFn: async () => {
      // The answer is the same whether or not the address is known here, so
      // that asking is not a way to find out who has an account. A refusal is
      // about the asking, too many of them or a server that failed, so saying
      // it tells nobody either.
      const { error: refused } = await answered(
        authClient.requestPasswordReset({
          email,
          redirectTo: "/reset-password",
        }),
      );
      if (refused) {
        throw new Error(
          refusalSentence(refused, "The link could not be sent. Try again in a moment."),
        );
      }
      setResetRequested(true);
    },
  });
  const backToSignIn = () => {
    setRecovering(false);
    setResetRequested(false);
    setAwaitingVerification(false);
    setCameBack(true);
  };
  const submitReset = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setLocalFormError("");
    requestReset.mutate();
  };
  const submitLocal = (event: FormEvent<HTMLFormElement>) => {
    if (setup && password !== confirmation) {
      event.preventDefault();
      setLocalFormError("Passwords do not match");
      return;
    }
    event.preventDefault();
    setLocalFormError("");
    localAuth.mutate();
  };
  return (
    <main className="auth-shell">
      <section className="auth-card">
        <div className="brand-mark large">
          <CircleDollarSign size={31} />
        </div>
        <span className="eyebrow">Personal finance</span>
        <h1>Your money should add up.</h1>
        <p>
          Every account on one page, with a running balance beside every row. When a total looks
          wrong, you can open it and find the entry that made it wrong. Nothing counts until you say
          so.
        </p>
        {/* The two things somebody weighs before handing a page their money. The
            second is said where a plan is sold, because that is the deployment
            a stranger signs up to and wonders how it is paid for. */}
        <p className="auth-promise">
          No bank login, ever.
          {options.data?.billingAvailable && !options.data.adsAvailable
            ? " No advertising from other companies."
            : null}
        </p>
        {interrupted ? (
          <Alert kind="info" takeFocus>
            You are signed out. Anything you were typing was not saved. Sign in to come back to the
            page you were on.
          </Alert>
        ) : null}
        {error && !signedOut(error) ? <Alert>{error.message}</Alert> : null}
        {options.isPending ? <p role="status">Loading sign-in options…</p> : null}
        {options.error ? <Alert>{options.error.message}</Alert> : null}
        {oauthParams.has("auth_error") && !options.isPending ? (
          <Alert>
            {googleRefusal(oauthParams.get("error"), options.data?.localEnabled ?? false)}
          </Alert>
        ) : null}
        {awaitingVerification ? (
          <div className="local-auth-form">
            <h2>Confirm your email address</h2>
            {/* 13.3's shape: the press that got here was the only button on
                screen, `loading` disabled it so the browser had already blurred
                it, and the answer replaced it with this panel. A `Note` is a
                plain `<p>`, so the outcome was neither focused nor announced —
                a keyboard user got silence and a focus ring that had gone.
                `info` rather than `success` because two different outcomes
                arrive here: an account that was just created, and a sign-in
                refused because the address was never confirmed. A green tick
                over the second one would be the wrong signal, and the sentence
                itself is true of both. */}
            <Alert kind="info" takeFocus>
              A message is on its way to {email}. Open the link in it to confirm the address. Until
              that is done the account cannot be signed in to. The link lasts an hour, and trying to
              sign in again sends a fresh one.
            </Alert>
            <Button
              type="button"
              variant="secondary"
              onClick={() => {
                backToSignIn();
                setRegistering(false);
                setPassword("");
                setConfirmation("");
              }}
            >
              Back to sign in
            </Button>
          </div>
        ) : recovering ? (
          <form className="local-auth-form" onSubmit={submitReset}>
            <h2>Reset your password</h2>
            {resetRequested ? (
              <>
                {/* The same shape again: "Send reset link" disabled itself while
                    it worked and this replaced it, so there was nothing left to
                    hold focus and nothing with a role to announce. */}
                <Alert kind="success" takeFocus>
                  If {email} has an account here, a link to choose a new password is on its way. It
                  works once and expires in an hour.
                </Alert>
                <Button type="button" variant="secondary" onClick={backToSignIn}>
                  Back to sign in
                </Button>
              </>
            ) : (
              <>
                <Note>
                  Tell us the address on the account and we will send a link to choose a new
                  password.
                </Note>
                <Field label="Email address">
                  <Input
                    required
                    autoFocus
                    name="email"
                    type="email"
                    autoComplete="username"
                    value={email}
                    onChange={(event) => setEmail(event.target.value)}
                  />
                </Field>
                {requestReset.error ? <Alert>{requestReset.error.message}</Alert> : null}
                <Button type="submit" loading={requestReset.isPending}>
                  Send reset link
                </Button>
                <p className="auth-switch">
                  <button type="button" className="link-button" onClick={backToSignIn}>
                    Back to sign in
                  </button>
                </p>
              </>
            )}
          </form>
        ) : options.data?.localEnabled ? (
          <form
            className="local-auth-form"
            method="post"
            action={setup ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email"}
            // Submitted here rather than natively, even mid-authorization. A
            // native post hands the browser whatever the endpoint returns, and
            // a refused password or a closed registration returns JSON, which
            // leaves somebody staring at a raw error object on an API URL with
            // no way back into the flow. Signing in and then navigating to the
            // authorization endpoint reaches the same consent screen and keeps
            // failures on this page, where they can be read and retried.
            onSubmit={submitLocal}
          >
            <h2>{setup ? "Create your account" : "Sign in with your email"}</h2>
            {setup ? (
              <Field label="Your name">
                <Input
                  required
                  name="name"
                  autoComplete="name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
              </Field>
            ) : null}
            <Field label="Email address">
              <Input
                required
                autoFocus={cameBack}
                name="email"
                type="email"
                autoComplete="username"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
              />
            </Field>
            <Field
              label="Password"
              hint={setup ? `At least ${options.data.minimumPasswordLength} characters` : undefined}
            >
              <Input
                required
                name="password"
                type="password"
                minLength={options.data.minimumPasswordLength}
                maxLength={PASSWORD_MAX_LENGTH}
                autoComplete={setup ? "new-password" : "current-password"}
                value={password}
                onChange={(event) => {
                  const nextPassword = event.target.value;
                  setPassword(nextPassword);
                  if (confirmationInput.current) {
                    confirmationInput.current.setCustomValidity(
                      confirmationInput.current.value === nextPassword
                        ? ""
                        : "Passwords do not match",
                    );
                  }
                }}
              />
            </Field>
            {setup ? (
              <Field label="Confirm password">
                <Input
                  required
                  ref={confirmationInput}
                  type="password"
                  minLength={options.data.minimumPasswordLength}
                  maxLength={PASSWORD_MAX_LENGTH}
                  autoComplete="new-password"
                  value={confirmation}
                  onChange={(event) => {
                    setConfirmation(event.target.value);
                    event.currentTarget.setCustomValidity(
                      event.target.value === password ? "" : "Passwords do not match",
                    );
                  }}
                />
              </Field>
            ) : null}
            {setup && (options.data.setupTokenRequired || options.data.setupTokenOffered) ? (
              <Field
                label="Setup code"
                hint={
                  options.data.setupTokenRequired
                    ? "Copy this one-time code from the server startup logs"
                    : "Only needed to claim this server with an address its allow list turns away. Copy it from the server startup logs; leave it blank otherwise."
                }
              >
                <Input
                  required={options.data.setupTokenRequired}
                  name="setupToken"
                  autoComplete="one-time-code"
                  value={setupToken}
                  onChange={(event) => setSetupToken(event.target.value)}
                />
              </Field>
            ) : null}
            {localFormError ? <Alert>{localFormError}</Alert> : null}
            {localAuth.error ? <Alert>{localAuth.error.message}</Alert> : null}
            {/* Directly above the button it is about, so it is read before
                the press rather than after, and tied to the button as its
                description, so somebody who tabs straight to it on a screen
                reader is told the same thing. */}
            {setup ? <TermsAcceptance id={termsNotice} documents={options.data} /> : null}
            <Button
              type="submit"
              loading={localAuth.isPending}
              aria-describedby={setup && options.data.termsOfUseUrl ? termsNotice : undefined}
            >
              {setup ? "Create account" : "Sign in"}
            </Button>
            {/* Only offered when there is a mail server to send the link. */}
            {!setup && options.data.passwordResetAvailable ? (
              <p className="auth-switch">
                <button
                  type="button"
                  className="link-button"
                  onClick={() => {
                    setRecovering(true);
                    setLocalFormError("");
                    localAuth.reset();
                  }}
                >
                  Forgot your password?
                </button>
              </p>
            ) : null}
            {/* Nothing to switch to until somebody has claimed the deployment,
                and nothing to switch to when registration is closed. */}
            {canRegister && !options.data.awaitingFirstAccount ? (
              <p className="auth-switch">
                {setup ? "Already have an account?" : "New here?"}{" "}
                <button
                  type="button"
                  className="link-button"
                  onClick={() => {
                    setRegistering(!setup);
                    setLocalFormError("");
                    localAuth.reset();
                  }}
                >
                  {setup ? "Sign in" : "Sign up"}
                </button>
              </p>
            ) : null}
          </form>
        ) : null}
        {options.data?.googleEnabled ? (
          <>
            {options.data.localEnabled ? (
              <div className="auth-divider">
                <span>or</span>
              </div>
            ) : null}
            {/* Whichever form is showing, because this press creates an
                account on either: signing in with Google as somebody the list
                admits and nobody has seen yet is signing up. Above the button
                and its description, as the email form's is. */}
            <TermsAcceptance id={googleTermsNotice} withGoogle documents={options.data} />
            {googleAuth.error ? <Alert>{googleAuth.error.message}</Alert> : null}
            <Button
              className="google-button"
              aria-describedby={options.data.termsOfUseUrl ? googleTermsNotice : undefined}
              loading={googleAuth.isPending}
              onClick={() => googleAuth.mutate()}
            >
              <svg aria-hidden viewBox="0 0 24 24">
                <path
                  fill="#4285F4"
                  d="M21.6 12.2c0-.7-.1-1.5-.2-2.2H12v4.3h5.4a4.6 4.6 0 0 1-2 3v2.8h3.5c2-1.9 3.2-4.6 3.2-7.9Z"
                />
                <path
                  fill="#34A853"
                  d="M12 22c2.9 0 5.3-1 7-2.6l-3.5-2.8c-1 .7-2.1 1-3.5 1a6.1 6.1 0 0 1-5.7-4.2H2.7v2.9A10 10 0 0 0 12 22Z"
                />
                <path
                  fill="#FBBC05"
                  d="M6.3 13.4A6 6 0 0 1 6 12c0-.5.1-1 .3-1.4V7.7H2.7A10 10 0 0 0 2 12c0 1.5.3 3 .9 4.3l3.4-2.9Z"
                />
                <path
                  fill="#EA4335"
                  d="M12 6.3c1.6 0 3 .5 4.1 1.6l3.1-3A10 10 0 0 0 2.7 7.7l3.6 2.9A6.1 6.1 0 0 1 12 6.3Z"
                />
              </svg>
              Continue with Google
            </Button>
            <small>
              Who may register with Google is set by the server.
              {options.data.localEnabled
                ? " If you already have an account with a password, connect Google once in Settings before using this button."
                : null}
            </small>
          </>
        ) : null}
        {/* On the screen where an address is first asked for, whichever form
            is showing, which is where California's online privacy law expects
            the policy to be conspicuous. */}
        <LegalLinks documents={options.data} className="auth-legal" />
      </section>
      <aside className="auth-art" aria-hidden>
        <div className="auth-orbit orbit-one" />
        <div className="auth-orbit orbit-two" />
        <div className="auth-ledger-card">
          <span>July cash flow</span>
          <strong>+$1,248.20</strong>
          <div>
            <i />
            <i />
            <i />
            <i />
            <i />
            <i />
            <i />
          </div>
        </div>
      </aside>
    </main>
  );
}

const scopeDescriptions: Record<string, string> = {
  openid: "Confirm who you are",
  profile: "See your name",
  email: "See your email address",
};

function describeScope(scope: string) {
  const words = isLedgerScope(scope)
    ? ACCESS_LEVELS[scope as LedgerTier].allows
    : scopeDescriptions[scope];
  return words ? ` — ${words}` : null;
}

type ConsentRequest = {
  clientId: string | null;
  clientName: string;
  scopes: string[];
  /** Where approving sends the code. The name above is the client's own claim. */
  redirectHost: string | null;
  redirectIsLoopback: boolean;
  /**
   * The account whose ledger is being granted. Optional because a bundle newer
   * than the server it talks to — the split deployment mid-rollout — meets a
   * reply without it.
   */
  accountEmail?: string;
  /**
   * What this client was let do before, or null for one that is new here. A
   * server that does not send it grants everything asked whatever the page
   * says, so without it nothing is offered to choose.
   */
  grantedScopes?: string[] | null;
};

/**
 * Where the choice starts: what this client was given last time, or the
 * starting level, and never past what it asked for.
 */
function firstChoice({ scopes, grantedScopes }: ConsentRequest): LedgerTier | null {
  const offered = tiersWithin(scopes);
  const before = widestTier(grantedScopes ?? []) ?? STARTING_LEVEL;
  return offered.includes(before) ? before : (offered.at(-1) ?? null);
}

/** How far into the ledger an agent may go, of what it asked for. */
export function AccessChoice({
  levels,
  chosen,
  disabled,
  onChoose,
}: {
  levels: readonly LedgerTier[];
  chosen: LedgerTier | null;
  disabled?: boolean;
  onChoose: (level: LedgerTier) => void;
}) {
  const group = useId();
  return (
    <fieldset className="commit-choice">
      <legend>What may it do?</legend>
      {levels.map((level) => (
        <label key={level}>
          <input
            type="radio"
            name={group}
            checked={chosen === level}
            disabled={disabled}
            onChange={() => onChoose(level)}
          />
          <span>
            <strong>{ACCESS_LEVELS[level].label}</strong>
            <small>
              {ACCESS_LEVELS[level].allows}
              {level === STARTING_LEVEL ? " A good place to start." : null}
            </small>
          </span>
        </label>
      ))}
    </fieldset>
  );
}

/**
 * Nothing on this screen is read from the URL except the consent code, which
 * only names a record. What the client is called and what it is asking for
 * come back from the server, so a crafted link cannot show one grant while
 * approving another.
 */
export function OAuthConsent() {
  const [params] = useSearchParams();
  const consentCode = params.get("consent_code") ?? "";
  const [error, setError] = useState("");
  // Which answer is in flight, not merely that one is. A single boolean put
  // the spinner on "Allow access" when Deny was pressed — the busy state on the
  // button nobody touched, while the pressed one only grayed out.
  const [deciding, setDeciding] = useState<null | boolean>(null);
  const [chosen, setChosen] = useState<LedgerTier | null>(null);
  const request = useQuery<ConsentRequest>({
    queryKey: ["consent-request", consentCode],
    enabled: Boolean(consentCode),
    retry: false,
    queryFn: () =>
      api<ConsentRequest>(
        `/api/auth/oauth2/consent-request?consent_code=${encodeURIComponent(consentCode)}`,
      ),
  });
  const levels = request.data?.grantedScopes === undefined ? [] : tiersWithin(request.data.scopes);
  const access = levels.length ? (chosen ?? firstChoice(request.data!)) : null;
  // Said before it happens: an agent already at work loses what it was not
  // allowed again, and that is not something to find out from the agent.
  const givesUp =
    access !== null &&
    tiersWithin(request.data?.grantedScopes ?? []).length > levels.indexOf(access) + 1;
  // Everything asked for that is not decided by the choice: who the person is,
  // and the ledger's one level where there is no choosing. How long it stays
  // signed in has a sentence of its own.
  const others = (request.data?.scopes ?? []).filter(
    (scope) => scope !== "offline_access" && !(levels.length > 1 && isLedgerScope(scope)),
  );
  const decide = async (accept: boolean) => {
    setDeciding(accept);
    try {
      const response = await answered(
        fetch("/api/auth/oauth2/consent", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            accept,
            consent_code: consentCode,
            ...(access ? { access } : {}),
          }),
        }),
      );
      const unfinished = "Your answer did not go through. Try again in a moment.";
      const payload = (await response.json().catch(() => null)) as { redirectURI?: string } | null;
      if (!response.ok || !payload?.redirectURI) {
        throw new Error(refusalSentence(payload, unfinished));
      }
      window.location.assign(payload.redirectURI);
    } catch (caught) {
      setError((caught as Error).message);
      // Only here: the success path navigates away, so clearing it there would
      // un-busy a screen that is leaving.
      setDeciding(null);
    }
  };
  const unavailable =
    !consentCode || request.isError
      ? request.error instanceof Error && consentCode
        ? request.error.message
        : "This authorization link is not one this server issued."
      : "";
  return (
    <main className="auth-shell consent-shell">
      <section className="auth-card">
        <div className="brand-mark large">
          <Bot size={29} />
        </div>
        <span className="eyebrow">Agent authorization</span>
        <h1>Allow access to your ledger?</h1>
        {unavailable ? (
          <>
            <Alert>{unavailable}</Alert>
            {/* There is no answer to give, so without this the page had
                nothing on it to press. */}
            <Button type="button" onClick={() => window.location.assign("/")}>
              Go to {APP_NAME}
            </Button>
          </>
        ) : !request.data ? (
          <p role="status">Checking what this client is asking for…</p>
        ) : (
          <>
            {/* One paragraph: the screen's stack gives consecutive paragraphs no
                gap, so a second one read as a line break in the first. */}
            <p className="consent-request">
              {/* Isolated, so a name written right to left does not carry the
                  sentence after it along. */}
              <strong>
                <bdi>{request.data.clientName}</bdi>
              </strong>{" "}
              is requesting access to{" "}
              {request.data.accountEmail ? (
                <>
                  the private ledger of <strong>{request.data.accountEmail}</strong>.
                </>
              ) : (
                "your private ledger."
              )}
              {request.data.redirectHost ? (
                <>
                  {" "}
                  Allowing it sends you back to <strong>{request.data.redirectHost}</strong>.
                  {request.data.redirectIsLoopback
                    ? " That address is this computer, so the client is a program running on your own machine."
                    : " Allow access only if you recognize it."}
                </>
              ) : null}
            </p>
            <div className="consent-terms">
              {levels.length > 1 ? (
                <AccessChoice
                  levels={levels}
                  chosen={access}
                  disabled={deciding !== null}
                  onChoose={setChosen}
                />
              ) : null}
              {givesUp ? (
                <Note>
                  This is less than it can do now. It loses the rest as soon as you allow this.
                </Note>
              ) : null}
              {others.length ? (
                <ul className="scope-list">
                  {others.map((scope) => (
                    <li key={scope}>
                      <strong>{scope}</strong>
                      {describeScope(scope)}
                    </li>
                  ))}
                </ul>
              ) : null}
              <Note>
                {request.data.scopes.includes("offline_access")
                  ? `It stays signed in until it goes ${AGENT_SIGN_IN_DAYS} days without being used. You can end its access in Settings at any time.`
                  : "Its access ends after one hour, and then it has to ask you again."}
              </Note>
            </div>
            {error ? <Alert>{error}</Alert> : null}
            <div className="form-actions">
              <Button
                disabled={deciding !== null}
                loading={deciding === false}
                variant="secondary"
                onClick={() => decide(false)}
              >
                Deny access
              </Button>
              <Button
                disabled={deciding !== null}
                loading={deciding === true}
                onClick={() => decide(true)}
              >
                Allow access
              </Button>
            </div>
          </>
        )}
      </section>
    </main>
  );
}

/**
 * Start a new account on the timezone and currency the browser already implies.
 *
 * Every account used to begin at UTC and USD, which for most of the world is
 * wrong, and wrong in a way that misdates entries rather than merely looking
 * odd: something recorded on a California evening falls on tomorrow in UTC.
 *
 * Runs once, and only when nobody has chosen yet, so it cannot overwrite a
 * setting somebody picked on purpose, including a deliberate UTC. That is what
 * `chosen` is for. It covers whichever way the account was created, because it
 * keys off the preferences rather than off a sign-up route.
 *
 * The `chosen` check here only saves a pointless request. `ifUnchosen` is what
 * makes the rule true: this page holds the session it loaded with, and somebody
 * choosing a timezone in Settings on another tab or another device while it is
 * open would otherwise have that choice overwritten by this guess.
 */
function useAdoptBrowserRegion(session: Session) {
  const queryClient = useQueryClient();
  const asked = useRef(false);
  useEffect(() => {
    if (session.preferences.chosen || asked.current) return;
    asked.current = true;
    const timezone = detectedTimezone();
    const defaultCurrency = detectedCurrency();
    if (
      timezone === session.preferences.timezone &&
      defaultCurrency === session.preferences.defaultCurrency
    ) {
      return;
    }
    void api("/api/v1/preferences", {
      ...json({ timezone, defaultCurrency, ifUnchosen: true }),
      method: "PUT",
    })
      .then(() => queryClient.invalidateQueries({ queryKey: ["session"] }))
      // Nothing here is worth interrupting somebody for: the defaults still
      // work, and Settings can change them.
      .catch(() => undefined);
  }, [queryClient, session.preferences]);
}

function Shell({ session }: { session: Session }) {
  /*
   * The deployment's capabilities, for the privacy and terms links below and
   * the terms the plan tab links. This is the same `["auth-methods"]` query
   * the sign-in screen ran, so it is served from the cache rather than fetched
   * again.
   */
  const deployment = useQuery({
    queryKey: ["auth-methods"],
    queryFn: () => api<AuthPublicOptions>("/api/auth/methods"),
    retry: false,
  });
  const [mobileNav, setMobileNav] = useState(false);
  const signOut = useMutation({
    mutationFn: async () => {
      const { error } = await answered(authClient.signOut());
      if (error) {
        throw new Error(
          refusalSentence(error, "Signing out did not finish. Try again in a moment."),
        );
      }
      // Before the reload, so the boot script does not paint the next
      // person's sign-in screen in this person's theme.
      clearCachedTheme();
      window.location.reload();
    },
    // The page behind the drawer is where it says so.
    onError: () => setMobileNav(false),
  });
  const location = useLocation();
  const searchAsRead = useSearchAsRead();
  const main = useRef<HTMLElement>(null);

  /**
   * No ad on the plan and billing tab, which three documents promise and which
   * the content security policy does not deliver.
   *
   * The policy is the obvious place to look and the wrong one: under
   * `SB_CSP_REPORT_ONLY` nothing on that page is enforced at all, so a slot
   * left mounted there would put live Google ads beside the payment form rather
   * than an empty box. And that page is the one whose entire purpose is selling
   * their removal.
   *
   * Read from the router's location rather than `window`, because this has to
   * be right for a client-side arrival as well as a document load, and it uses
   * the router's own predicate so the two cannot disagree about which spellings
   * are that page.
   */
  //
  // Nor wherever the address carries a payee's name, which an ad request would
  // send to Google as the page it was on — see addressCarriesLedgerText.
  const ads =
    isPlanSurfacePath(location.pathname) ||
    addressCarriesLedgerText(location.search, document.referrer, window.location.origin)
      ? null
      : session.ads;
  const hamburger = useRef<HTMLButtonElement>(null);
  const drawerClose = useRef<HTMLButtonElement>(null);
  useAdoptBrowserRegion(session);

  /**
   * Where focus and scroll go when the route changes.
   *
   * This router navigates with `pushState`, which moves neither: following a
   * link from the foot of the transactions table landed the next page
   * mid-scroll with focus on an anchor that no longer existed, so a keyboard
   * user's next Tab started from wherever the browser decided.
   *
   * Focus goes to `<main>` rather than to the page's `<h1>`. Both satisfy the
   * rule; the region is better, because a screen reader entering it announces
   * the landmark and reads from the top, where focusing the heading announces
   * one line and leaves the reader to find the rest. `<main>` carries
   * `tabIndex={-1}` for this and for the skip link.
   *
   * Keyed on the pathname alone, deliberately. Every filter, sort and page
   * change on this app rewrites the query string, and moving focus on those
   * would take it out of the control somebody is still using.
   */
  const previousPath = useRef(location.pathname);
  useEffect(() => {
    // Not on the first render: nothing has navigated yet, and stealing focus
    // on load is worse than leaving it where the browser put it.
    if (previousPath.current === location.pathname) return;
    previousPath.current = location.pathname;
    window.scrollTo({ top: 0 });
    main.current?.focus();
  }, [location.pathname]);

  /**
   * The drawer is only a dialog while it is a drawer.
   *
   * This one `<aside>` is the permanent sidebar above 780px and a modal drawer
   * below it, so the dialog semantics have to be conditional or a wide window
   * gets a navigation landmark announcing itself as a modal. Rather than read
   * the width in two places, the state is closed when the query stops matching
   * — which also fixes the case of opening the drawer and then widening the
   * window, which used to leave a scrim over a page nobody could dismiss.
   */
  useEffect(() => {
    if (!mobileNav) return;
    const narrow = window.matchMedia("(max-width: 780px)");
    const onChange = () => {
      if (!narrow.matches) setMobileNav(false);
    };
    narrow.addEventListener("change", onChange);
    return () => narrow.removeEventListener("change", onChange);
  }, [mobileNav]);

  // Focus into the drawer when it opens and back to the hamburger when it
  // closes, which is what a `<dialog>` would do and what this cannot inherit.
  const wasOpen = useRef(false);
  // Except when the drawer closed because a link in it was followed. The route
  // change has already moved focus to `<main>`, in the effect above, and
  // handing it to the hamburger afterward took it straight back out of the
  // page somebody had just asked for.
  const closingForNavigation = useRef(false);
  useEffect(() => {
    if (mobileNav) drawerClose.current?.focus();
    else if (wasOpen.current && !closingForNavigation.current) hamburger.current?.focus();
    closingForNavigation.current = false;
    wasOpen.current = mobileNav;
  }, [mobileNav]);

  // And Escape closes it, the third thing a `<dialog>` gives for nothing. On
  // the document rather than on the drawer, because focus may be on the scrim.
  useEffect(() => {
    if (!mobileNav) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMobileNav(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [mobileNav]);
  const theme = useThemeSetting(session);
  const initials = session.user.name
    .split(/\s+/)
    .map((word) => word[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();
  return (
    <div className="app-shell">
      {/* First in the DOM and first in the tab order, which is the whole point:
          a keyboard user meets it before the eleven navigation links. A plain
          anchor rather than a `Link`, so the browser moves focus to the
          fragment itself; `<main>` is not focusable on its own, which is why it
          carries `tabIndex={-1}`. */}
      <a className="skip-link" href="#main" inert={mobileNav}>
        Skip to main content
      </a>
      <aside
        id="app-navigation"
        className={`sidebar ${mobileNav ? "open" : ""}`}
        {...(mobileNav ? { role: "dialog", "aria-modal": true, "aria-label": "Navigation" } : {})}
      >
        <div className="brand">
          <span className="brand-mark">
            <CircleDollarSign size={23} />
          </span>
          <div>
            <strong>{APP_NAME}</strong>
            <small>Personal finance</small>
          </div>
          <button
            ref={drawerClose}
            className="mobile-close"
            {...iconName("Close navigation")}
            onClick={() => setMobileNav(false)}
          >
            <X size={19} />
          </button>
        </div>
        <nav aria-label="Main navigation">
          {nav.map(({ to, label, icon: Icon, end }) => (
            <NavLink
              key={to}
              // The date range travels; a payee name does not, nor what the page
              // being left was narrowed to.
              to={{ pathname: to, search: betweenPages(searchAsRead) }}
              end={end}
              onClick={() => {
                if (to !== location.pathname) closingForNavigation.current = true;
                setMobileNav(false);
              }}
            >
              <Icon size={18} />
              <span>{label}</span>
            </NavLink>
          ))}
        </nav>
        <div className="sidebar-foot">
          <div className="user-chip">
            {session.user.image ? <img src={session.user.image} alt="" /> : <span>{initials}</span>}
            <div>
              <strong>{session.user.name}</strong>
              <small>{session.user.email}</small>
            </div>
          </div>
          {/* A plain button rather than a switch, and never `aria-pressed`: a
              two-state control cannot honestly report a three-valued setting,
              and this one says what it will do rather than what is on. The icon
              names the destination the same way the label does. Pressing it
              while the setting is "Follow my system" resolves the machine and
              sets the opposite explicitly, which is what somebody reaching for
              a toggle is asking for. */}
          <button
            type="button"
            className="theme-toggle"
            {...iconName(
              theme.resolved === "dark" ? "Switch to light mode" : "Switch to dark mode",
            )}
            onClick={() => theme.setTheme(theme.resolved === "dark" ? "light" : "dark")}
          >
            {theme.resolved === "dark" ? <Sun size={17} /> : <Moon size={17} />}
          </button>
          <button className="sign-out" {...iconName("Sign out")} onClick={() => signOut.mutate()}>
            <LogOut size={17} />
          </button>
        </div>
        {/* Reachable from every page, which is what Google's policy asks of a
            deployment serving ads — and what anybody looking for either
            document expects anyway. Under the foot rather than in it: the row
            had room for one short link between two icon buttons, and every
            pixel a second one took came out of the name beside the avatar.
            Absent when the operator has configured neither. */}
        <LegalLinks documents={deployment.data} className="sidebar-legal" />
      </aside>
      {mobileNav ? (
        <button
          className="nav-scrim"
          aria-label="Close navigation"
          onClick={() => setMobileNav(false)}
        />
      ) : null}
      {/* `inert` while the drawer is open, which is the platform's answer to
          "Tab walks the page behind the scrim": it takes the whole column out
          of the tab order and out of the accessibility tree in one attribute,
          where a hand-rolled trap has to enumerate what is focusable and be
          wrong about the next thing somebody adds. The scrim is outside this
          column on purpose, so it stays reachable and Escape is not the only
          way out. */}
      <div className="main-column" inert={mobileNav}>
        <header className="mobile-header">
          <button
            ref={hamburger}
            onClick={() => setMobileNav(true)}
            {...iconName("Open navigation")}
            aria-expanded={mobileNav}
            aria-controls="app-navigation"
          >
            <Menu size={21} />
          </button>
          <div className="brand">
            <span className="brand-mark">
              <CircleDollarSign size={21} />
            </span>
            <strong>{APP_NAME}</strong>
          </div>
        </header>
        <main className="content" id="main" tabIndex={-1} ref={main}>
          {signOut.error ? (
            <Alert takeFocus>You may still be signed in. {signOut.error.message}</Alert>
          ) : null}
          <TimezoneProvider
            timezone={session.preferences.timezone}
            monthStarts={session.preferences.monthStarts}
          >
            <PageBoundary>
              <Routes>
                <Route
                  path="/"
                  element={<DashboardPage defaultCurrency={session.preferences.defaultCurrency} />}
                />
                <Route path="/accounts" element={<AccountsPage session={session} />} />
                <Route path="/accounts/:accountId" element={<AccountDetailPage />} />
                {/* Without an id it is the open one, or the form that starts one. */}
                <Route path="/accounts/:accountId/reconcile" element={<ReconcilePage />} />
                <Route
                  path="/accounts/:accountId/reconcile/:reconciliationId"
                  element={<ReconcilePage />}
                />
                <Route path="/budgets" element={<BudgetsPage session={session} />} />
                <Route path="/budgets/set-up" element={<BudgetSetUpPage />} />
                <Route path="/budgets/year" element={<BudgetYearPage />} />
                <Route path="/reports" element={<ReportsPage />} />
                <Route path="/reports/:report" element={<ReportsPage />} />
                <Route path="/transactions" element={<TransactionsPage />} />
                <Route path="/staged" element={<StagingPage />} />
                {/* Without an id it starts the run at the first flagged row,
                    which is how the queue is entered from the list. */}
                <Route path="/staged/duplicates" element={<DuplicateReviewPage />} />
                <Route path="/staged/duplicates/:id" element={<DuplicateReviewPage />} />
                <Route path="/staged/transfers" element={<TransferMatchesPage />} />
                <Route path="/staged/transfers/:id" element={<TransferMatchesPage />} />
                <Route path="/categories" element={<CategoriesPage />} />
                <Route path="/categories/:categoryId" element={<CategoryDetailPage />} />
                <Route path="/payees" element={<PayeesPage />} />
                <Route path="/payees/transactions" element={<PayeeDetailPage />} />
                <Route path="/tags" element={<TagsPage />} />
                <Route path="/tags/:tagId" element={<TagDetailPage />} />
                <Route path="/templates" element={<TemplatesPage />} />
                <Route path="/templates/:templateId" element={<TemplateDetailPage />} />
                <Route path="/recurrences" element={<RecurrencesPage />} />
                <Route
                  path="/import"
                  element={<ImportPage defaultCurrency={session.preferences.defaultCurrency} />}
                />
                <Route path="/activity" element={<ActivityPage />} />
                {/* Reached from the first screen: a look at somebody else’s money, and
                    so not one of the places in the sidebar that hold your own. */}
                <Route path="/example" element={<ExamplePage />} />
                <Route path="/settings" element={<SettingsPage session={session} />} />
                <Route path="/settings/agents/:clientId" element={<AgentPage />} />
                {/* A separate document, not a tab rendered in place, and the
                    reason is the content security policy: the payment form loads
                    a script and an iframe from Stripe, which every other page in
                    this app forbids. A policy belongs to the document it was
                    served with, so reaching this by a client-side push would keep
                    the strict one and Elements would fail to load with nothing to
                    say why. The link into it is a plain anchor for that reason. */}
                <Route
                  path="/settings/plan"
                  element={
                    <PlanPage session={session} termsOfUseUrl={deployment.data?.termsOfUseUrl} />
                  }
                />
                <Route path="*" element={<Navigate to="/" replace />} />
              </Routes>
            </PageBoundary>
          </TimezoneProvider>
        </main>
        {/* Outside `<main>`, and that is an accessibility decision rather than a
            layout one. `<main>` is what the skip link targets and what focus
            moves to on every route change, and a screen reader entering it
            reads from the top — so a slot inside it put an advertisement in
            front of the page on every navigation, for exactly the people least
            able to skip past it. Below the content, they are reached by
            continuing rather than by being interrupted.

            Each names itself, so somebody navigating by landmark can pass them.
            Neither is `aria-hidden`: an ad is content, and hiding it from a
            screen reader while showing it to everybody else is concealment
            dressed as accessibility. */}
        <AdSlot placement={ads} slotId={ads?.bannerSlotId} label="Advertisement" />
        {/* Off unless the operator asked for a second unit, which is what
            `footerSlotId` being absent means. An addition to the first rather
            than a replacement. */}
        <AdSlot placement={ads} slotId={ads?.footerSlotId} label="Advertisement" />
        {/* This product's own ad for its paid plan, in the banner's place: the
            server never sends it alongside `ads`, so both units above render
            nothing whenever it renders. Last in the column, which is what lets
            the stylesheet pin it to the window's foot. Not on the plan tab.

            Not behind the payee-name rule `ads` carries. That rule exists
            because an AdSense request sends Google the page's address, and
            this sends nothing anywhere. */}
        <HouseAd
          shown={!isPlanSurfacePath(location.pathname) && session.houseAd}
          label="Advertisement"
        />
      </div>
    </div>
  );
}

/**
 * Where the link in a reset email lands.
 *
 * Better Auth checks the token before it redirects here, so arriving with one
 * means it was real and unexpired at that moment. It is still spent on the
 * request below rather than trusted a second time.
 */
function ResetPassword() {
  const params = new URLSearchParams(window.location.search);
  const token = params.get("token") ?? "";
  const rejected = params.get("error");
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [confirmError, setConfirmError] = useState("");
  const confirmInput = useRef<HTMLInputElement>(null);
  const [done, setDone] = useState(false);
  const submit = useMutation({
    mutationFn: async () => {
      const result = await answered(
        authClient.resetPassword({
          token,
          newPassword: password,
        }),
      );
      if (result.error) {
        throw new Error(
          refusalSentence(
            result.error,
            "Your password could not be changed. Try again in a moment.",
          ),
        );
      }
      setDone(true);
    },
  });
  const unusable = Boolean(rejected) || !token;
  return (
    <main className="auth-shell consent-shell">
      <section className="auth-card">
        <div className="brand-mark large">
          <CircleDollarSign size={31} />
        </div>
        <span className="eyebrow">{APP_NAME}</span>
        {unusable ? (
          <>
            <h1>That link has expired.</h1>
            <p>
              Reset links work once and last an hour. Ask for a new one and it will arrive in a
              moment.
            </p>
            <Button type="button" onClick={() => window.location.assign("/sign-in")}>
              Back to sign in
            </Button>
          </>
        ) : done ? (
          <>
            <h1>Your password is changed.</h1>
            <Alert kind="success" takeFocus>
              Sign in with the new password. Every browser and agent that was signed in has been
              signed out.
            </Alert>
            <Button type="button" onClick={() => window.location.assign("/sign-in")}>
              Sign in
            </Button>
          </>
        ) : (
          <>
            <h1>Choose a new password.</h1>
            <form
              className="local-auth-form"
              onSubmit={(event) => {
                event.preventDefault();
                const mismatch = password !== confirmation;
                setConfirmError(mismatch ? "Passwords do not match" : "");
                if (mismatch) {
                  // As Settings' password form does, and for its reason: a
                  // field's error is not a live region, so focus is what
                  // gets it read out.
                  submit.reset();
                  confirmInput.current?.focus();
                  return;
                }
                submit.mutate();
              }}
            >
              <Field label="New password" hint={`At least ${PASSWORD_MIN_LENGTH} characters`}>
                <Input
                  required
                  type="password"
                  minLength={PASSWORD_MIN_LENGTH}
                  maxLength={PASSWORD_MAX_LENGTH}
                  autoComplete="new-password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                />
              </Field>
              <Field label="Confirm new password" error={confirmError || undefined}>
                <Input
                  ref={confirmInput}
                  required
                  type="password"
                  minLength={PASSWORD_MIN_LENGTH}
                  maxLength={PASSWORD_MAX_LENGTH}
                  autoComplete="new-password"
                  value={confirmation}
                  onChange={(event) => setConfirmation(event.target.value)}
                />
              </Field>
              {submit.error ? <Alert>{submit.error.message}</Alert> : null}
              <Button type="submit" loading={submit.isPending}>
                Change password
              </Button>
            </form>
          </>
        )}
      </section>
    </main>
  );
}

/**
 * What each code Better Auth sends to `/auth-error` means, in this app's words.
 *
 * Only the code is read, and only when it is a short plain token, the shape
 * Better Auth itself sanitizes it to. The description beside it is whatever
 * the address said, so a crafted link could put any sentence on this
 * product's own screen; it is never shown.
 */
const authErrorSentences: Record<string, string> = {
  invalid_client:
    "That authorization link names an app this server does not know. Go back to the app you were connecting and start again from there.",
  invalid_redirect:
    "That authorization link would send you to an address the app never registered. Go back to the app you were connecting and start again from there.",
  invalid_request:
    "The app asking for access sent a request this server cannot accept. Go back to it and start again.",
  invalid_scope:
    "The app asked for access this server does not offer. Go back to it and start again.",
  unsupported_response_type:
    "The app asking for access sent a request this server cannot accept. Go back to it and start again.",
  access_denied: "Access was not granted, so nothing was connected.",
  state_mismatch: "That sign-in was started in another window or took too long. Start it again.",
  state_not_found: "That sign-in was started in another window or took too long. Start it again.",
  please_restart_the_process: "That sign-in took too long to finish. Start it again.",
  account_not_linked:
    "That Google account is not connected to an account here. Sign in with your password, then connect Google under Settings.",
  unable_to_link_account:
    "That Google account could not be connected. Sign in with your password and try again from Settings.",
};

/**
 * Why Google brought somebody back to the sign-in screen without signing them
 * in, and what is left to try. Trying again never gets past an account Google
 * was not connected to, so that one is said by name; and a password is offered
 * only where this server still takes one, since only a session opened with it
 * can connect the two.
 */
function googleRefusal(code: string | null, takesPasswords: boolean) {
  if (code === "account_not_linked") {
    return takesPasswords
      ? authErrorSentences.account_not_linked
      : "There is an account here with that address, but it is not connected to this Google account, and this server takes no passwords to sign in and connect it with. Ask whoever runs this server.";
  }
  return takesPasswords
    ? "Google sign-in did not complete. Try again, or sign in with your email and password."
    : "Google sign-in did not complete. Try again in a moment.";
}

function AuthError() {
  const raw = new URLSearchParams(window.location.search).get("error") ?? "";
  const code = /^[A-Za-z0-9_'-]{1,64}$/.test(raw) ? raw : "";
  return (
    <main className="auth-shell consent-shell">
      <section className="auth-card">
        <div className="brand-mark large">
          <CircleDollarSign size={31} />
        </div>
        <span className="eyebrow">{APP_NAME}</span>
        <h1>That did not work.</h1>
        <p>
          {authErrorSentences[code.toLowerCase()] ??
            "Something went wrong while signing in or connecting an app. Start again from where you began."}
        </p>
        {code ? <Note>{`Error code: ${code}`}</Note> : null}
        <Button type="button" onClick={() => window.location.assign("/")}>
          Go to {APP_NAME}
        </Button>
      </section>
    </main>
  );
}

/**
 * Signed in at the address an agent's request waits in, by some other way than
 * the form here: in the tab a link from the mail opened, most often, with this
 * one looked at again afterward. On to what the agent asked, because the
 * Overview would drop the request with the address and leave it waiting.
 */
function ResumeAuthorization({ at }: { at: string }) {
  useEffect(() => window.location.replace(at), [at]);
  return (
    <div className="loading-screen">
      <span className="brand-mark large">
        <CircleDollarSign size={29} />
      </span>
      <p role="status">Opening the request to connect…</p>
    </div>
  );
}

export default function App() {
  const session = useQuery({
    queryKey: ["session"],
    // `optional=true` answers a signed-out visitor `200 null` rather than a 401
    // the browser would log as a failed request on every visit.
    queryFn: () => api<Session | null>("/api/v1/session?optional=true"),
    retry: false,
  });
  // Whether this page has had a ledger open, which is what makes the sign-in
  // screen an interruption rather than a front door.
  const [opened, setOpened] = useState(false);
  if (session.data && !opened) setOpened(true);
  // Answered before anything is decided about the session, because somebody
  // resetting a password is by definition unable to sign in. The query above
  // stays unconditional so the hooks do not change shape under a navigation.
  if (window.location.pathname === "/reset-password") return <ResetPassword />;
  // The same, for a flow that failed before it reached anything signed in.
  if (window.location.pathname === "/auth-error") return <AuthError />;
  if (session.isPending) {
    return (
      <div className="loading-screen">
        <span className="brand-mark large">
          <CircleDollarSign size={29} />
        </span>
        <p role="status">Opening your ledger…</p>
      </div>
    );
  }
  // Only with no session to show the app by. A read that failed over one that
  // was good is a dropped connection, and swapping the whole app for this
  // screen would throw away whatever somebody was typing in it.
  if (session.error && !session.data && !signedOut(session.error)) {
    return (
      <main className="auth-shell consent-shell">
        <section className="auth-card">
          <div className="brand-mark large">
            <CircleDollarSign size={29} />
          </div>
          <span className="eyebrow">Connection problem</span>
          <h1>Your ledger could not be opened.</h1>
          <Alert>{session.error.message}</Alert>
          <Button type="button" onClick={() => session.refetch()}>
            Try again
          </Button>
        </section>
      </main>
    );
  }
  if (!session.data || signedOut(session.error)) {
    return <SignIn error={session.error ?? undefined} interrupted={opened} />;
  }
  if (window.location.pathname === "/oauth/consent") return <OAuthConsent />;
  if (window.location.pathname === "/sign-in" && returnAddress(window.location) !== "/") {
    return <ResumeAuthorization at={returnAddress(window.location)} />;
  }
  return <Shell session={session.data} />;
}
