import { MutationCache, QueryClient } from "@tanstack/react-query";
import { wroteInPart } from "./api.js";

export function createQueryClient() {
  const client: QueryClient = new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 15_000,
        retry: 1,
      },
    },
    mutationCache: new MutationCache({
      // Said once here rather than by each page, because which screens a bulk
      // write changed is what its page lists for a success, and a write that
      // stopped part-way changed them just as much.
      onError: (error) => (wroteInPart(error) ? client.invalidateQueries() : undefined),
    }),
  });
  return client;
}
