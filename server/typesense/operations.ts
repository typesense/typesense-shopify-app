import type { Client } from "typesense";
import type Collection from "typesense/lib/Typesense/Collection";
import type Collections from "typesense/lib/Typesense/Collections";
import type { DocumentSchema } from "typesense/lib/Typesense/Documents";

type Request = (...args: never) => Promise<unknown>;

type Resources = Omit<Client, "configuration" | "apiCall">;

// every overload of a member, such as collections() and collections(name)
type Overloads<F> = F extends { (...args: infer _A): infer R1; (...args: infer _B): infer R2 }
  ? R1 | R2
  : F extends (...args: never) => infer R
    ? R
    : F;

// each async method is a request, named by the accessors that reach it, such as collections.documents.import
type Requests<T, Path extends string> = T extends unknown
  ? {
      [K in keyof T & string]: T[K] extends Request
        ? `${Path}${K}`
        : Overloads<T[K]> extends object
          ? Requests<Overloads<T[K]>, `${Path}${K}.`>
          : never;
    }[keyof T & string]
  : never;

export type Operation = Requests<Resources, "">;

// a promise marked with the request that made it. the mark exists only in types
export type Labelled<P, O extends string> = P & { readonly operation?: O };

// each overload kept with its answer marked, and an accessor reaches the marked resource
type Relabel<F, Path extends string> = F extends {
  (...args: infer A1): infer R1;
  (...args: infer A2): infer R2;
}
  ? { (...args: A1): Step<R1, Path>; (...args: A2): Step<R2, Path> }
  : F extends (...args: infer A) => infer R
    ? (...args: A) => Step<R, Path>
    : never;

type Step<R, Path extends string> =
  R extends Promise<unknown> ? Labelled<R, Path> : R extends object ? Tagged<R, `${Path}.`> : R;

type Tagged<T, Path extends string> = {
  [K in keyof T & string]: T[K] extends (...args: never) => unknown
    ? Relabel<T[K], `${Path}${K}`>
    : T[K] extends object
      ? Tagged<T[K], `${Path}${K}.`>
      : T[K];
};

// a rebuilt overload loses its type parameters. collections keeps its document type, written out by hand
type LabelledCollections = {
  collections(): Tagged<Collections, "collections.">;
  collections<T extends DocumentSchema = object>(name: string): Tagged<Collection<T>, "collections.">;
};

// the client as a request sees it. the client itself fits, the marks are optional
export type LabelledClient = Omit<Tagged<Resources, "">, "collections"> & LabelledCollections;
