import { Worker } from "node:worker_threads";
import { inTurn } from "./db/fair-share.js";

/** Read in a few milliseconds at worst, which is less than a thread costs. */
const INLINE_CHARACTERS = 256 * 1024;

/**
 * Read a file somebody sent, off the one thread that answers everybody when it
 * is large enough to be felt, and one at a time then: reading ten megabytes of
 * tiny rows takes a second and hundreds of megabytes of memory.
 *
 * `workerData` goes under a name of its own, because the module is loaded in
 * place as well and has to know which of the two it is.
 */
export async function readFileOffThread<Reading extends object, Read>(
  file: { characters: number; module: URL; name: string },
  reading: Reading,
  inPlace: (reading: Reading) => Read,
): Promise<Read> {
  if (file.characters <= INLINE_CHARACTERS) return inPlace(reading);
  return inTurn("csv", async () => {
    const worker = new Worker(file.module, { workerData: { [file.name]: reading } });
    try {
      return await new Promise<Read>((resolve, reject) => {
        worker.once("message", resolve);
        worker.once("error", reject);
        worker.once("exit", () => reject(new Error("The file reader stopped without an answer")));
      });
    } finally {
      // Awaited, so the next file in line starts once this one's memory is free.
      await worker.terminate();
    }
  });
}
