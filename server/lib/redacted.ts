const INSPECT = Symbol.for("nodejs.util.inspect.custom");

// a secret that prints as <redacted> in logs, json and the console
export class Redacted<T = string> {
  readonly #value: T;

  constructor(value: T) {
    this.#value = value;
  }

  value(): T {
    return this.#value;
  }

  toString(): string {
    return "<redacted>";
  }

  toJSON(): string {
    return "<redacted>";
  }

  [INSPECT](): string {
    return "<redacted>";
  }
}
