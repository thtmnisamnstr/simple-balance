/**
 * The money guide each empty page points at: its address under
 * smpl.money/learn, and what the link to it says.
 *
 * They are the guides an agent reads through `get_learn_article`, and nothing
 * in the pages told a person they were there. The words are the guide's own
 * title, except for the list of categories: its title is about a budget, and
 * somebody with no category yet has come to write down what they spend.
 */
export const GUIDES = {
  "track-your-spending": "How to track your spending",
  "budget-categories": "A list of categories, with examples",
  "balance-your-checking-account": "How to balance your checking account",
  "find-your-subscriptions": "How to find and keep track of your subscriptions",
  "net-worth": "What is net worth, and how do you calculate it?",
  "make-a-budget": "How to make a budget",
} as const;

export type Guide = keyof typeof GUIDES;

export const guideUrl = (guide: Guide) => `https://smpl.money/learn/${guide}/`;
