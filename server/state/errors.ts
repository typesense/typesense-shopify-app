import { TaggedError } from "better-result";

export class BuildInProgress extends TaggedError("BuildInProgress")<{
  resource: string;
  buildId: string;
  message: string;
}> {}

export class BuildNotFound extends TaggedError("BuildNotFound")<{
  buildId: string;
  message: string;
}> {}
