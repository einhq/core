import { IconQuestionMark } from '@tabler/icons-react';
import { createElement } from 'react';
import { ENTITY_KIND_STYLES, type EntityKind, type EntityKindStyle } from '../../lib/entity-kind.ts';
import { nodeTypeLooks } from '../../signals/node-types.ts';
import { TablerIcon, type TablerIconProps } from './TablerIcon.tsx';

/** One component for each icon's name, so that what draws it again keeps it. */
const named = new Map<string, EntityKindStyle['icon']>();

const iconNamed = (name: string): EntityKindStyle['icon'] => {
  let icon = named.get(name);
  if (!icon) {
    icon = ((props: Omit<TablerIconProps, 'name'>) => createElement(TablerIcon, { ...props, name })) as unknown as EntityKindStyle['icon'];
    named.set(name, icon);
  }
  return icon;
};

/**
 * How a kind is told from the others: core's own vocabulary (`ENTITY_KIND_STYLES`), and for a node
 * type a module brings, the noun, icon and colour its `nodeTypes` name. `kind` is what a search
 * answers or a card is given, `type` the node's type, where the kind has no word for it.
 */
export const kindStyleOf = (kind: string | undefined, type: string | undefined = kind): EntityKindStyle => {
  if (kind && kind !== 'other' && kind in ENTITY_KIND_STYLES) return ENTITY_KIND_STYLES[kind as EntityKind];
  const look = type === undefined ? undefined : nodeTypeLooks.value[type];
  if (!look) return ENTITY_KIND_STYLES.other;
  return {
    label: look.noun[0].toUpperCase() + look.noun.slice(1),
    color: look.color ?? ENTITY_KIND_STYLES.other.color,
    icon: look.icon ? iconNamed(look.icon) : IconQuestionMark,
  };
};
