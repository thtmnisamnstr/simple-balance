import { MutationCache, QueryCache, QueryClient } from "@tanstack/react-query";
import {
  changedSinceRead,
  namesMissingTag,
  outcomeUnknown,
  signedOut,
  worthAskingAgain,
  wroteInPart,
} from "./api.js";

export function createQueryClient() {
  // The one place that hears every refusal. The shell decides on this query
  // whether anybody is signed in, so reading it again is what brings the
  // sign-in screen up in place of a page of refusals.
  const readSessionAgain = () => client.invalidateQueries({ queryKey: ["session"] });
  const client: QueryClient = new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 15_000,
        retry: (failures, error) => failures < 1 && worthAskingAgain(error),
        // The browser's idea of being online is whether the machine has a
        // network, and a ledger on this machine or this house needs none. Left
        // to it, a read waited behind "Loading" and a save behind its spinner,
        // forever, without one request being made.
        networkMode: "always",
        refetchOnReconnect: true,
      },
      mutations: { networkMode: "always" },
    },
    queryCache: new QueryCache({
      onError: (error, query) => {
        if (signedOut(error) && query.queryKey[0] !== "session") void readSessionAgain();
      },
    }),
    mutationCache: new MutationCache({
      // Said once here rather than by each page, because which screens a bulk
      // write changed is what its page lists for a success, and a write that
      // stopped part-way changed them just as much.
      // A tag a form still holds and the server has not is one deleted since the
      // form read them, and its chip says so once they are read again.
      onError: (error) => {
        if (wroteInPart(error)) return client.invalidateQueries();
        if (namesMissingTag(error)) return client.invalidateQueries({ queryKey: ["tags"] });
        // None of these is returned, because a mutation waits for what is and
        // the refusal would show only once the reads had come back, or had
        // failed as the write did.
        if (signedOut(error)) void readSessionAgain();
        // The row on screen is not what is in the books: it changed since it
        // was read, or it is not known whether this write went in.
        else if (changedSinceRead(error) || outcomeUnknown(error)) void client.invalidateQueries();
        return undefined;
      },
    }),
  });
  return client;
}
