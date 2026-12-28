import { isMetadataNotFoundError } from "./providers/metadataProvider.ts";

// minipc fork: an empty answer because a provider did not answer looks like one that has nothing,
// and an empty plan replaces a flow's tracks. These keep the difference: a failure counts once
// nothing was found, and "not found" is an answer.
export type FailureListener = { onFailure?: (error: unknown) => void };

export function lookupFailures() {
  let failure: unknown = null;
  const note = (error: unknown) => {
    if (!isMetadataNotFoundError(error)) failure = error;
    return null;
  };
  return {
    note,
    none: (error: unknown): never[] => {
      note(error);
      return [];
    },
    throwIf: (empty: boolean) => {
      if (empty && failure) throw failure;
    },
    tell: (onFailure: FailureListener["onFailure"], empty: boolean) => {
      if (empty && failure) onFailure?.(failure);
    },
  };
}

// Runs a lookup that reports its failure, and throws it.
export async function answered<T>(
  lookup: (options: Required<FailureListener>) => Promise<T>,
): Promise<T> {
  const failures: unknown[] = [];
  const result = await lookup({ onFailure: (error) => failures.push(error) });
  if (failures.length > 0) throw failures[0];
  return result;
}
