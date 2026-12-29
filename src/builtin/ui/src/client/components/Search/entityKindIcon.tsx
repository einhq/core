import { IconAdjustments } from '@tabler/icons-react';
import { kindStyleOf } from '../Icon/kindStyle.ts';

/** The icon of a kind, as a list of kinds shows it; `all` stands for every one of them. */
export function entityKindIcon(value: string, size = 18) {
  const Icon = value === 'all' ? IconAdjustments : kindStyleOf(value).icon;
  return <Icon size={size} />;
}
