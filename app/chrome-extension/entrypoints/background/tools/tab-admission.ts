const admission = Symbol('tabAdmission');

type Admission = {
  refusal?: string;
  refused: boolean;
  opened: number[];
};

export function withTabAdmission<T extends object>(args: T, state: Admission): T {
  return Object.defineProperty({ ...args }, admission, { value: state });
}

export function forwardTabAdmission<T extends object>(source: object, args: T): T {
  const state = (source as { [admission]?: Admission })[admission];
  return state ? withTabAdmission(args, state) : args;
}

export function hasTabAdmission(args: object): boolean {
  return admission in args;
}

export function checkTabAdmission(args: object): void {
  const state = (args as { [admission]?: Admission })[admission];
  if (state?.refusal) {
    state.refused = true;
    throw new Error(state.refusal);
  }
}

export function recordTabCreation(args: object, tabId: number | undefined): void {
  const state = (args as { [admission]?: Admission })[admission];
  if (state && typeof tabId === 'number') state.opened.push(tabId);
}
