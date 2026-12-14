import { useEffect, useState } from "react";

export function useTimedPresentation<S, I, V extends { readonly nextWakeAt?: number }>(
  machine: {
    initial: () => S;
    step: (state: S, input: I, now: number) => { state: S; view: V };
    same: (a: S, b: S) => boolean;
  },
  input: I
): V {
  const [state, setState] = useState(machine.initial);
  const [tick, setTick] = useState(0);
  const now = Date.now();
  const { state: nextState, view } = machine.step(state, input, now);

  useEffect(() => {
    if (!machine.same(state, nextState)) {
      setState(nextState);
    }
  }, [machine, state, nextState]);

  useEffect(() => {
    if (view.nextWakeAt === undefined) return;
    const delay = Math.max(16, view.nextWakeAt - Date.now());
    const timer = setTimeout(() => setTick(value => value + 1), delay);
    return () => clearTimeout(timer);
  }, [view.nextWakeAt, tick]);

  return view;
}
