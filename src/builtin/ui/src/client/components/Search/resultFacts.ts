import type { SearchResult } from '../../hooks/useSearch.ts';
import { factText } from '../../lib/kind-facts.ts';
import { nodeTypeLooks } from '../../signals/node-types.ts';
import { deviceFacts } from '../Devices/DeviceCard.tsx';

/** What a hit's card and its line in a list say beside its name: what its type's `facts` name, and for a device what it is. */
export const resultFacts = ({ type, attrs }: SearchResult): string => {
  if (type !== 'device') return factText(nodeTypeLooks.value[type]?.facts, attrs);
  return deviceFacts({ class: typeof attrs?.class === 'string' ? attrs.class : undefined });
};
