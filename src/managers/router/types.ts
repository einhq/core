import type { ManagerIf } from '../types.ts';

export type RelayEventConsumer = (routingKey: string, payload: unknown) => Promise<void>;
export type RelayEventUnsubscriber = () => void;

export interface RouterManagerIf extends ManagerIf {
  publish(routingKey: string, payload: unknown): void;
  on(handler: RelayEventConsumer): RelayEventUnsubscriber;
  /** Flush startup queue and switch to live delivery. Call once after boot. */
  release(): void;
  /**
   * Runs `work` once what has been published so far is no longer held for the boot: now, after
   * {@link release}, and otherwise when that comes. Not run when the process ends before it.
   */
  onRelease(work: () => Promise<void>): Promise<void>;
}
