/**
 * What keeps one bad render from taking the rest down (docs/09, render errors): a message
 * row, the typing line or an inbox row that throws while painting is swapped for its
 * `fallback`, and the conversation around it keeps working. Sentry already hears about it
 * (`onCaughtError` in main.tsx).
 *
 * `resetKey` tries again when what it paints changes (an edited message, a new list of
 * names): the new data may paint fine.
 */
import { Component, type ReactNode } from 'react';

interface Props {
  readonly fallback: ReactNode;
  readonly resetKey?: unknown;
  readonly children: ReactNode;
}

interface State {
  readonly failed: boolean;
  readonly resetKey: unknown;
}

export class RenderBoundary extends Component<Props, State> {
  constructor(props: Props) {
    super(props);
    this.state = { failed: false, resetKey: props.resetKey };
  }

  static getDerivedStateFromError(): Partial<State> {
    return { failed: true };
  }

  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    return Object.is(props.resetKey, state.resetKey)
      ? null
      : { failed: false, resetKey: props.resetKey };
  }

  override render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}
