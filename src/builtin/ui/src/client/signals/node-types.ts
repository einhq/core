import { signal } from '@preact/signals-react';
import type { NodeTypeLook } from '@ui/ui-cache';

/** Core's own node types the shell names in a sentence, and the patterns of their pages. */
export const CORE_TYPES: Record<string, NodeTypeLook> = {
  directory: { noun: 'folder', pattern: 'system' },
  file: { noun: 'file', pattern: 'media' },
  device: { noun: 'device', pattern: 'device', facts: [{ text: 'class' }] },
  track: { noun: 'track', pattern: 'track' },
};

/**
 * What the shell calls a node of each type, the pattern of its pages and what marks it among other
 * kinds, from every module's `nodeTypes` over core's own. Filled when the manifest is read
 * (`loadUiManifest`).
 */
export const nodeTypeLooks = signal<Record<string, NodeTypeLook>>(CORE_TYPES);

/** What a sentence calls a node of `type`: "item" for a type neither core nor an installed module names. */
export const nounOf = (type: string): string => nodeTypeLooks.value[type]?.noun ?? 'item';

/** The pattern of `type`'s pages, as its module names it, or undefined. */
export const patternOf = (type: string): string | undefined => nodeTypeLooks.value[type]?.pattern;
