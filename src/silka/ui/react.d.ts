declare module 'react' {
  export type ReactNode = string | number | boolean | null | undefined | ReactElement;

  export interface ReactElement {
    readonly type: unknown;
    readonly props: Record<string, unknown>;
    readonly key: string | null;
  }

  export type Dispatch<A> = (value: A) => void;
  export type SetStateAction<S> = S | ((prev: S) => S);
  export type StateSetter<S> = Dispatch<SetStateAction<S>>;

  export function useState<S>(initial: S | (() => S)): [S, StateSetter<S>];
  export function useRef<T>(initial: T): { current: T };
  export function useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void;
  export function createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): ReactElement;

  const React: {
    createElement: typeof createElement;
  };
  export default React;
}
