import { FileUp, Landmark, Telescope } from "lucide-react";
import type { ComponentType, ReactNode } from "react";
import { Button, GuideLink } from "./components.js";
import { Link } from "./router.js";

function Way({
  icon: Icon,
  title,
  action,
  children,
}: {
  icon: ComponentType<{ size?: number }>;
  title: string;
  action: ReactNode;
  children: ReactNode;
}) {
  return (
    <li className="panel">
      <span className="empty-icon">
        <Icon size={24} />
      </span>
      <h3>{title}</h3>
      <p>{children}</p>
      {action}
    </li>
  );
}

/**
 * What somebody meets on the day they sign up, which is the day most people who
 * are going to use this write anything down.
 *
 * Three ways on, side by side and none of them recommended, because they are
 * for three people: one with a file from the bank, one who would rather type,
 * and one who wants to see what this is before giving it anything.
 */
export function FirstSteps({ onNewAccount }: { onNewAccount: () => void }) {
  return (
    <section className="first-steps" aria-labelledby="first-steps-title">
      <div>
        <h2 id="first-steps-title">Three ways to start</h2>
        <p>
          Your balances, and what came in and went out, show up here once there is an account. No
          bank login, ever: you bring the files or type the entries yourself.
        </p>
      </div>
      <ul>
        <Way
          icon={FileUp}
          title="Bring in a bank file"
          action={
            <Link className="button button-primary" to="/import">
              Go to Import/Export
            </Link>
          }
        >
          Download your transactions from your bank’s site and choose the file. The account is
          opened for you, and nothing counts until you have looked it over.
        </Way>
        <Way
          icon={Landmark}
          title="Add an account by hand"
          action={<Button onClick={onNewAccount}>New account</Button>}
        >
          Give it a name and what it holds today. Add transactions as they happen, or import them
          later.
        </Way>
        <Way
          icon={Telescope}
          title="Look at an example first"
          action={
            <Link className="button button-primary" to="/example">
              See example
            </Link>
          }
        >
          One month of a made-up person’s money, on a page of its own. None of it goes into your
          books.
        </Way>
      </ul>
      <GuideLink guide="track-your-spending" />
    </section>
  );
}
