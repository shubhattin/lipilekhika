// Shared by the `lipilekhika/effect*` entries, not exported. It imports only `effect`: the error
// classes come in through `toError`, each entry gets them from `lipilekhika/effect`.
import { Effect } from 'effect';

/**
 * A synchronous call as an `Effect`, run when the `Effect` runs. A thrown error which `toError`
 * maps fails it, any other is a defect.
 */
export const attemptSync = <A, E>(
  f: () => A,
  toError: (error: unknown) => E | null
): Effect.Effect<A, E> =>
  Effect.suspend(() => {
    let out: A;
    try {
      out = f();
    } catch (error) {
      const mapped = toError(error);
      return mapped === null ? Effect.die(error) : Effect.fail(mapped);
    }
    return Effect.succeed(out);
  });

/**
 * An asynchronous call as an `Effect`, called when the `Effect` runs. A rejection (or a thrown
 * error) which `toError` maps fails it, any other is a defect.
 */
export const attemptPromise = <A, E>(
  f: () => PromiseLike<A>,
  toError: (error: unknown) => E | null
): Effect.Effect<A, E> =>
  Effect.tryPromise({ try: f, catch: (error) => error }).pipe(
    Effect.catch((error) => {
      const mapped = toError(error);
      return mapped === null ? Effect.die(error) : Effect.fail(mapped);
    })
  );

/** `toError` for the errors of `tags` only (of a function mapping every error, eg. `fromLipiError`) */
export const onlyTags =
  <All extends { readonly _tag: string }, const Tag extends All['_tag']>(
    map: (error: unknown) => All | null,
    tags: readonly Tag[]
  ) =>
  (error: unknown): Extract<All, { readonly _tag: Tag }> | null => {
    const mapped = map(error);
    return mapped !== null && (tags as readonly string[]).includes(mapped._tag)
      ? (mapped as Extract<All, { readonly _tag: Tag }>)
      : null;
  };

/** The message of a thrown value */
export const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
