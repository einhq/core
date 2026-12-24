/**
 * Where the node a pipeline instance is for lies now.
 *
 * An instance records its node's id beside the path it was at when the run was asked for. The id is
 * the node; the path stops leading to it once the node, or any folder above it, is moved or renamed.
 */

import { type Access, ADMIN_ACCESS } from '../../lib/access/mod.ts';
import type { DomainEvent } from '../../lib/events/mod.ts';
import type { JSONObject } from '../../types.ts';
import type { NodeVFS } from '../../vfs/node-vfs.ts';
import type { PipelineInstanceAttrs } from './types.ts';

type Subject = Pick<PipelineInstanceAttrs, 'triggerPath' | 'triggerNodeId'>;

/**
 * True if the instance's node is at the path the instance has for it, and is still the same node:
 * a path can come back as another one (`PipelineInstanceAttrs.triggerNodeId`). An instance with no
 * id, built by hand, is judged on the path existing.
 */
export async function subjectIsIntact(vfs: Pick<NodeVFS, 'get'>, subject: Subject, access: Access = ADMIN_ACCESS): Promise<boolean> {
  try {
    const { id } = await vfs.get(access, subject.triggerPath);
    return subject.triggerNodeId === undefined || id === subject.triggerNodeId;
  } catch {
    return false;
  }
}

/**
 * The path of the instance's node now: the one the instance has while that leads to it, else where
 * the node has gone since. Undefined when the node is deleted or in a trash.
 */
export async function subjectPath(vfs: Pick<NodeVFS, 'get' | 'resolveIdPaths'>, subject: Subject, access: Access = ADMIN_ACCESS): Promise<string | undefined> {
  if (await subjectIsIntact(vfs, subject, access)) return subject.triggerPath;
  const { triggerNodeId } = subject;
  if (triggerNodeId === undefined) return undefined;

  for (const triggerPath of (await vfs.resolveIdPaths(access, [triggerNodeId])).get(triggerNodeId) ?? []) {
    // A path under a mount point laid over it leads to another node, or to none.
    if (await subjectIsIntact(vfs, { triggerPath, triggerNodeId }, access)) return triggerPath;
  }
  return undefined;
}

/**
 * `event` with its subject at `path`. The other paths in its data that went with the subject go
 * along: a face's fact names the picture it is in, and an album renamed above both moves both.
 */
export function eventAt(event: DomainEvent, path: string): DomainEvent {
  if (event.subject === path) return event;

  // What the two paths end in alike did not move; what is left of each is the folder that did.
  const from = event.subject.split('/');
  const to = path.split('/');
  while (from.length > 1 && to.length > 1 && from.at(-1) === to.at(-1)) {
    from.pop();
    to.pop();
  }
  const [old, now] = [from.join('/'), to.join('/')];
  const moved = (value: JSONObject[string]): JSONObject[string] =>
    typeof value === 'string' && old !== '' && (value === old || value.startsWith(`${old}/`)) ? now + value.slice(old.length) : value;

  const data = event.data && Object.fromEntries(Object.entries(event.data).map(([key, value]) => [key, moved(value)]));
  return { ...event, subject: path, ...(data ? { data } : {}) };
}
