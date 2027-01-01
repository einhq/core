/**
 * Node-specific errors
 */

export class NodeError extends Error {
  constructor(message: string, public code: string) {
    super(message);
    this.name = 'NodeError';
  }
}

export class NodeNotFoundError extends NodeError {
  constructor(nodeId: string) {
    super(`Node not found: ${nodeId}`, 'NODE_NOT_FOUND');
    this.name = 'NodeNotFoundError';
  }
}

export class NodeAccessDeniedError extends NodeError {
  constructor(nodeId: string, operation: string) {
    super(
      `Access denied for operation '${operation}' on node: ${nodeId}`,
      'NODE_ACCESS_DENIED',
    );
    this.name = 'NodeAccessDeniedError';
  }
}

/** What a refusal to an access shown as a group adds to the VFS's own words (`NodeShownAsError`). */
const SHOWN_AS_REFUSAL = 'shown as a group, which changes nothing (show-as --off --session stops it for the sign-in)';

/**
 * Refused because the caller shows things as a group (`Access.showAs`: `show-as`, or a whole sign-in
 * with `show-as --session`), which writes nothing but a device's controls. The message says so and
 * how a sign-in stops, so a page can tell it from a missing permission (`SHOWN_AS_REFUSAL`).
 */
export class NodeShownAsError extends NodeAccessDeniedError {
  constructor(nodeId: string, operation: string) {
    super(nodeId, operation);
    this.message = `${this.message}: ${SHOWN_AS_REFUSAL}`;
    this.name = 'NodeShownAsError';
  }
}

/**
 * Refused because the node is, or holds, a hidden node the caller does not see now (`hidesHidden`):
 * removing or moving it would take away what they cannot see.
 */
export class NodeHoldsHiddenError extends NodeAccessDeniedError {
  constructor(path: string, operation: 'move' | 'remove', itself = false) {
    super(path, operation);
    this.message = `'${path}' ${itself ? 'is' : 'holds'} something hidden`;
    this.name = 'NodeHoldsHiddenError';
  }
}

export class NodeAlreadyExistsError extends NodeError {
  constructor(parentId: string, name: string) {
    super(
      `Node already exists in parent ${parentId} with name: ${name}`,
      'NODE_ALREADY_EXISTS',
    );
    this.name = 'NodeAlreadyExistsError';
  }
}

export class NodeInvalidOperationError extends NodeError {
  constructor(message: string) {
    super(message, 'NODE_INVALID_OPERATION');
    this.name = 'NodeInvalidOperationError';
  }
}

export class NodeTransactionError extends NodeError {
  constructor(message: string) {
    super(message, 'NODE_TRANSACTION_ERROR');
    this.name = 'NodeTransactionError';
  }
}

export class NodeVersionConflictError extends NodeError {
  constructor(nodeId: string) {
    super(`version conflict for node ${nodeId}: it was changed by another write`, 'NODE_VERSION_CONFLICT');
    this.name = 'NodeVersionConflictError';
  }
}

export class NodeNotSupportedError extends NodeError {
  constructor(message: string) {
    super(message, 'NODE_NOT_SUPPORTED');
    this.name = 'NodeNotSupportedError';
  }
}

export class NodeFrozenError extends NodeError {
  constructor(nodeId: string) {
    super(`file is frozen and cannot be modified: ${nodeId}`, 'NODE_FROZEN');
    this.name = 'NodeFrozenError';
  }
}

export class NodeReadonlyError extends NodeError {
  constructor(path: string) {
    super(`read-only mount, cannot modify: ${path}`, 'NODE_READONLY');
    this.name = 'NodeReadonlyError';
  }
}

/** The backend of a mount being made did not answer once it was set up. */
export class NodeBackendUnhealthyError extends NodeError {
  constructor(name: string) {
    super(`backend ${name} is not healthy`, 'NODE_BACKEND_UNHEALTHY');
    this.name = 'NodeBackendUnhealthyError';
  }
}

export class NodeBusyError extends NodeError {
  constructor(path: string) {
    super(`a filesystem is mounted at ${path}`, 'NODE_BUSY');
    this.name = 'NodeBusyError';
  }
}

/** A path whose softlinks lead round in a circle, or through more of them than are followed. */
export class NodeSoftlinkLoopError extends NodeError {
  constructor() {
    super('too many levels of symbolic links', 'NODE_SOFTLINK_LOOP');
    this.name = 'NodeSoftlinkLoopError';
  }
}

export class NodeTierImmutableError extends NodeError {
  constructor(nodeId: string) {
    super(`an update cannot change a file's storage tier, tier-move can: ${nodeId}`, 'NODE_TIER_IMMUTABLE');
    this.name = 'NodeTierImmutableError';
  }
}

/** A file whose bytes are not moved to another storage tier now, or not without being told to: they are in use, or shared. */
export class NodeBytesHeldError extends NodeError {
  constructor(message: string) {
    super(message, 'NODE_BYTES_HELD');
    this.name = 'NodeBytesHeldError';
  }
}
