/** Letting an app or phone in: the page that asks, and what a phone is called there. */

import type { AppPassword, AppSignIn } from '@ein/api';
import { dayAgo, shortDate } from './datetime.ts';

/** The page where the app that waits with `token` is let in. */
export const connectPath = (token: string): string => `/connect/${encodeURIComponent(token)}`;

/** The part of `navigator.userAgentData` that names the phone, which Chrome has on a secure page. */
type AgentData = { getHighEntropyValues?: (hints: string[]) => Promise<{ model?: string }> };

/**
 * What to call the phone the app `kind` runs on, until its person says otherwise: its model where
 * the browser tells it, since the page opens on the phone itself.
 */
export async function suggestedName(kind: AppSignIn['kind'], browser: { userAgent: string; userAgentData?: AgentData }): Promise<string> {
  if (kind === 'ios') return /iPad|Macintosh/.test(browser.userAgent) ? 'iPad' : 'iPhone';
  if (kind !== 'android') return '';
  const model = await browser.userAgentData?.getHighEntropyValues?.(['model']).then((values) => values.model, () => undefined);
  return model?.trim() || 'Phone';
}

/** When an app password was last used, and from where: `Last used today from 192.0.2.7`. */
export const lastUsedText = ({ createdAt, lastUsedAt, lastFrom }: AppPassword, now = Date.now()): string =>
  lastUsedAt === undefined ? `Made on ${shortDate(createdAt, now)}, not used yet` : `Last used ${dayAgo(lastUsedAt, now)}${lastFrom ? ` from ${lastFrom}` : ''}`;
