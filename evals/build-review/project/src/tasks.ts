export interface Task {
  id: number;
  title: string;
}

/** Trims a task title; returns undefined when nothing is left to add. */
export const parseTitle = (input: unknown): string | undefined => {
  if (typeof input !== "string") return undefined;
  const title = input.trim();
  return title === "" ? undefined : title;
};

/** In-memory task storage. */
export const createTaskStore = () => {
  const tasks: Task[] = [];
  let nextId = 1;
  return {
    list: (): Task[] => tasks.map((task) => ({ ...task })),
    add(title: unknown): Task | undefined {
      const parsed = parseTitle(title);
      if (parsed === undefined) return undefined;
      const task = { id: nextId++, title: parsed };
      tasks.push(task);
      return { ...task };
    },
  };
};

export type TaskStore = ReturnType<typeof createTaskStore>;
