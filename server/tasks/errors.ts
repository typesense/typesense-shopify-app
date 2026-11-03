import { TaggedError } from "better-result";
import type { TaskName } from "./contracts";

export class TaskFailed extends TaggedError("TaskFailed")<{
  task: TaskName;
  message: string;
}> {}

// work outside the tasks, refused for the reasons a task is
export class NotStarted extends TaggedError("NotStarted")<{
  message: string;
}> {}
