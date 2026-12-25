import { describe, expect, it } from "vitest";
import { GUIDES, guideUrl, type Guide } from "../src/client/guides.js";
import { LEARN_PACK } from "../src/server/learn/pack.js";

/**
 * The guides the empty pages link to, held to the pack an agent reads them
 * from: an address the site moved is a dead link on the page somebody new is
 * looking at, and a title it changed is a link that says another thing.
 */
describe("the guides the empty pages link to", () => {
  const articles = new Map(LEARN_PACK.articles.map((article) => [article.slug, article]));
  const slugs = Object.keys(GUIDES) as Guide[];

  it("are guides that exist, at the address the site gives them", () => {
    expect(slugs.length).toBeGreaterThan(4);
    for (const slug of slugs) expect(guideUrl(slug)).toBe(articles.get(slug)?.url);
  });

  it("say the guide's own title, apart from the one about a budget", () => {
    const renamed = slugs.filter((slug) => GUIDES[slug] !== articles.get(slug)?.title);
    expect(renamed).toEqual(["budget-categories"]);
    expect(articles.get("budget-categories")?.title).toMatch(/budget/i);
    expect(GUIDES["budget-categories"]).not.toMatch(/budget/i);
  });
});
