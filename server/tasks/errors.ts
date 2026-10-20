import { TaggedError } from "better-result";
import type { TaskName } from "./contracts";

export class TaskFailed extends TaggedError("TaskFailed")<{
  task: TaskName;
  message: string;
}> {}
