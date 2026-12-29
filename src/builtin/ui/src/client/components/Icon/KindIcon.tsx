import { useSignals } from '@preact/signals-react/runtime';
import { kindColors } from '../../lib/entity-kind.ts';
import { kindStyleOf } from './kindStyle.ts';

/** A kind's icon in its colour, before the name of what is of it: a shelf's title, a line of a list that mixes kinds. */
export function KindIcon({ kind, size = 18 }: { kind: string; size?: number }) {
  useSignals();
  const { icon: Icon, color } = kindStyleOf(kind);
  return <Icon size={size} style={{ flex: 'none', color: kindColors(color)['--mrx-kind-hue'] }} />;
}
