/**
 * Manifest validation for `mod setup`.
 *
 * The point is that a module which cannot work says so at install time, with a message naming
 * what is missing, rather than half-installing and failing later inside a pipeline step where
 * the cause is several layers away from the symptom. `mod setup` registers bins on PATH,
 * services and pipelines — all of which are live the moment they land — so a partially wired
 * module is worse than one that refused to install.
 */

import { canParse, greaterThanRange, parse, parseRange, satisfies, tryParseRange } from '@std/semver';
import { inRange } from './version.ts';
import { join } from '@std/path';
import type { Access } from '../lib/access/mod.ts';
import { validateRepairs } from '../lib/repairs/mod.ts';
import type { NodeVFS } from '../vfs/mod.ts';
import type { CoreFit } from '../lib/api/mod.ts';
import { awayFolder } from './away.ts';
import { validateConfigOption } from '../lib/config/registry.ts';
import { contributionsOf, validateContributions } from '../lib/contributions/registry.ts';
import { manifestConfigOptions, MODULE_API_VERSION, type ModuleManifest } from './types.ts';
import { checkModuleMaps } from './resolve.ts';
import type { SetupProblem } from './setup-state.ts';
import { readModJson } from './utils.ts';

export type ValidationResult = {
  /** Problems that must stop the install. */
  errors: string[];
  /** Things worth saying but not worth refusing over. */
  warnings: string[];
};

/** As `ValidationResult`, its errors with the other modules they tell of. */
type SetupValidation = Omit<ValidationResult, 'errors'> & { errors: SetupProblem[] };

/**
 * How a core that provides the module API `api`, this one's by default, stands to the range a module
 * asks for; nothing when it asks for none that parses.
 */
export const coreFit = (coreApi: string | null | undefined, api = MODULE_API_VERSION): CoreFit | undefined => {
  const range = coreApi ? tryParseRange(coreApi) : undefined;
  if (!range) return undefined;
  const provided = parse(api);
  if (satisfies(provided, range)) return 'fits';
  return greaterThanRange(provided, range) ? 'too-new' : 'too-old';
};

/** Check `coreApi` against the contract this core provides. */
export const checkCoreApi = (manifest: ModuleManifest): ValidationResult => {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!manifest.coreApi) {
    // An unversioned module still installs: this is a warning, not an error.
    warnings.push(`${manifest.name}: no coreApi declared, assuming ${MODULE_API_VERSION}`);
    return { errors, warnings };
  }

  let range;
  try {
    range = parseRange(manifest.coreApi);
  } catch {
    errors.push(`${manifest.name}: coreApi is not a valid semver range: ${manifest.coreApi}`);
    return { errors, warnings };
  }

  if (!satisfies(parse(MODULE_API_VERSION), range)) {
    const cure = coreFit(manifest.coreApi) === 'too-new'
      ? `EiN is too new for it, and a newer release of ${manifest.name} is needed`
      : 'EiN is too old for it: update EiN first';
    errors.push(`${manifest.name}: needs @ein/client ${manifest.coreApi}, this core provides ${MODULE_API_VERSION}: ${cure}`);
  }

  return { errors, warnings };
};

/** A service's name, as the installation knows its services, and a caret range of its interface. */
const SERVICE_NAME = /^[a-z][a-z0-9-]*$/;
const CARET_RANGE = /^\^\d+\.\d+(\.\d+)?$/;

/**
 * Check `services`, each a service's name and a caret range, which is what the installation picks
 * an image line by (`^0.4.4` the line 0.4, `^1.2.0` the line 1), and `optionalServices`, each a
 * service's name and what it does for the module.
 */
export const checkServices = (manifest: ModuleManifest): ValidationResult => {
  const errors: string[] = [];
  const optional = manifest.optionalServices ?? {};
  if (typeof optional !== 'object' || Array.isArray(optional)) {
    errors.push(`${manifest.name}: optionalServices must map a service's name to what it does`);
  } else {
    for (const [service, does] of Object.entries(optional)) {
      if (!SERVICE_NAME.test(service)) errors.push(`${manifest.name}: invalid service name '${service}'`);
      else if (typeof does !== 'string' || !does.trim()) errors.push(`${manifest.name}: optional service '${service}' needs a sentence on what it does`);
    }
  }
  if (manifest.services === undefined) return { errors, warnings: [] };
  if (typeof manifest.services !== 'object' || manifest.services === null || Array.isArray(manifest.services)) {
    return { errors: [...errors, `${manifest.name}: services must map a service's name to a range`], warnings: [] };
  }
  for (const [service, range] of Object.entries(manifest.services)) {
    if (!SERVICE_NAME.test(service)) errors.push(`${manifest.name}: invalid service name '${service}'`);
    else if (typeof range !== 'string' || !CARET_RANGE.test(range)) {
      errors.push(`${manifest.name}: service '${service}' needs a caret range such as ^0.4.0, not ${JSON.stringify(range)}`);
    }
  }
  return { errors, warnings: [] };
};

const SHA256 = /^[0-9a-f]{64}$/;

/** Check `etcVersions`, each an `etc/` file's name and the SHA-256 checksums of versions of it. */
export const checkEtcVersions = (manifest: ModuleManifest): ValidationResult => {
  const versions: unknown = manifest.etcVersions;
  if (versions === undefined) return { errors: [], warnings: [] };
  if (typeof versions !== 'object' || versions === null || Array.isArray(versions)) {
    return { errors: [`${manifest.name}: etcVersions must map a file in etc/ to the checksums of its versions`], warnings: [] };
  }
  const errors = Object.entries(versions)
    .filter(([, sums]) => !Array.isArray(sums) || !sums.every((sum) => typeof sum === 'string' && SHA256.test(sum)))
    .map(([file]) => `${manifest.name}: etcVersions['${file}'] must be a list of SHA-256 checksums in lowercase hex`);
  return { errors, warnings: [] };
};

/** A module-relative path that stays inside the module, or the reason it is not one. */
const insideModule = (field: string, value: unknown): string | undefined => {
  if (typeof value !== 'string' || value.length === 0) return `${field} must be a non-empty string`;
  if (value.startsWith('/') || value.split(/[\\/]/).includes('..')) return `${field} must stay inside the module: ${value}`;
  return undefined;
};

/**
 * A route path: absolute, of literal and `:param` segments (as module-build checks it). `/` itself
 * is the shell's home page, not a module's.
 */
const ROUTE_PATH = /^(\/(:?[A-Za-z0-9_.~-]+))+$/;

/** Whether `value` is one extension a name may end with, as `ui.open` and `ui.shareLinks` take one. */
const isExtension = (value: unknown): boolean => typeof value === 'string' && /^\.[^./]+$/.test(value);

/** Whether `value` is a list of node types, as `ui.open` and `ui.shareLinks` take one. */
const isTypeList = (value: unknown): boolean => Array.isArray(value) && value.length > 0 && value.every((type) => typeof type === 'string' && type !== '');

/** A worker's name in `ui.workers` (as module-build checks it). */
const WORKER_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** Validate the UI contribution without assuming a repository layout. */
export const checkUi = (manifest: ModuleManifest): ValidationResult => {
  const errors: string[] = [];
  if (manifest.ui !== undefined && (typeof manifest.ui !== 'object' || manifest.ui === null || Array.isArray(manifest.ui))) {
    errors.push(`${manifest.name}: ui must be an object`);
    return { errors, warnings: [] };
  }

  const routes: unknown = manifest.ui?.routes;
  if (routes !== undefined) {
    if (typeof routes !== 'object' || routes === null || Array.isArray(routes) || Object.keys(routes).length === 0) {
      errors.push(`${manifest.name}: ui.routes must map at least one route path to its page file`);
    } else {
      for (const [path, page] of Object.entries(routes)) {
        if (!ROUTE_PATH.test(path)) errors.push(`${manifest.name}: ui.routes: '${path}' is not a path below '/' of literal and :param segments`);
        const problem = insideModule(`ui.routes['${path}']`, page);
        if (problem) errors.push(`${manifest.name}: ${problem}`);
        else if (!(page as string).endsWith('.tsx')) errors.push(`${manifest.name}: ui.routes['${path}'] must be a .tsx page: ${page}`);
      }
    }
  }
  const workers = (manifest.ui as { workers?: unknown } | undefined)?.workers;
  if (workers !== undefined) {
    if (typeof workers !== 'object' || workers === null || Array.isArray(workers)) {
      errors.push(`${manifest.name}: ui.workers must map a worker's name to its script`);
    } else {
      if (routes === undefined) errors.push(`${manifest.name}: ui.workers needs ui.routes, whose pages start them`);
      for (const [name, script] of Object.entries(workers)) {
        if (!WORKER_NAME.test(name)) errors.push(`${manifest.name}: ui.workers: '${name}' is not a name of letters, digits, - and _`);
        const problem = insideModule(`ui.workers['${name}']`, script);
        if (problem) errors.push(`${manifest.name}: ${problem}`);
        else if (!/\.(ts|js|mjs)$/.test(script as string)) errors.push(`${manifest.name}: ui.workers['${name}'] must be a .ts or .js script: ${script}`);
      }
    }
  }
  const open = (manifest.ui as { open?: unknown } | undefined)?.open;
  if (open !== undefined) {
    if (typeof open !== 'object' || open === null || Array.isArray(open)) {
      errors.push(`${manifest.name}: ui.open must map node types to routes`);
    } else {
      for (const [key, value] of Object.entries(open)) {
        const folder = key.startsWith('/');
        if (folder && (!key.endsWith('/') || key === '/')) errors.push(`${manifest.name}: ui.open['${key}'] names a folder, so it ends with /`);
        if (value === false && folder) continue;
        const typed = folder && typeof value === 'object' && value !== null;
        const { route, types, depth, extension } = (typed ? value : { route: value }) as { route?: unknown; types?: unknown; depth?: unknown; extension?: unknown };
        // An object says more than the route alone would: which types, how deep, or which extension.
        if (typed && (types !== undefined || (depth === undefined && extension === undefined)) && !isTypeList(types)) {
          errors.push(`${manifest.name}: ui.open['${key}'].types must list node types`);
        }
        if (depth !== undefined && !(Number.isInteger(depth) && (depth as number) >= 1)) {
          errors.push(`${manifest.name}: ui.open['${key}'].depth must be a whole number of levels, 1 or more`);
        }
        if (extension !== undefined && !isExtension(extension)) errors.push(`${manifest.name}: ui.open['${key}'].extension must be an extension, such as .yaml`);
        const placeholders = folder ? /\{(?!path\}|name\}|parent\}|rest\})/ : /\{(?!path\}|name\}|parent\})/;
        if (typeof route !== 'string' || !route.startsWith('/') || placeholders.test(route)) {
          errors.push(
            `${manifest.name}: ui.open['${key}'] must be a route, with {path}, {name}${folder ? ', {parent} or {rest}' : ' or {parent}'} as its only placeholders`,
          );
        }
      }
    }
  }
  const shareLinks = (manifest.ui as { shareLinks?: unknown } | undefined)?.shareLinks;
  if (shareLinks !== undefined) {
    if (typeof shareLinks !== 'object' || shareLinks === null || Array.isArray(shareLinks)) {
      errors.push(`${manifest.name}: ui.shareLinks must map node types or folders to how a link opens them`);
    } else {
      for (const [key, kind] of Object.entries(shareLinks)) {
        if (key.startsWith('/') && (!key.endsWith('/') || key === '/')) errors.push(`${manifest.name}: ui.shareLinks['${key}'] names a folder, so it ends with /`);
        if (kind === false && key.startsWith('/')) continue;
        const { shows, noun, types, extension } = (typeof kind === 'object' && kind !== null ? kind : {}) as {
          shows?: unknown;
          noun?: unknown;
          types?: unknown;
          extension?: unknown;
        };
        if (shows !== 'node' && shows !== 'account') errors.push(`${manifest.name}: ui.shareLinks['${key}'].shows must be 'node' or 'account'`);
        if (noun !== undefined && (typeof noun !== 'string' || noun === '')) errors.push(`${manifest.name}: ui.shareLinks['${key}'].noun must be a word`);
        if (types !== undefined && !isTypeList(types)) {
          errors.push(`${manifest.name}: ui.shareLinks['${key}'].types must list node types`);
        }
        if (extension !== undefined && !isExtension(extension)) errors.push(`${manifest.name}: ui.shareLinks['${key}'].extension must be an extension, such as .yaml`);
      }
    }
  }

  return { errors, warnings: [] };
};

/**
 * Check `exports` and `imports`: both stay inside the module, and every export exists.
 *
 * An error, not a warning: a dependent resolves an export the moment it runs, so a dangling one
 * is a failure deferred to somebody else's pipeline step.
 */
export const checkExports = async (
  vfs: NodeVFS,
  access: Access,
  modulePath: string,
  manifest: ModuleManifest,
): Promise<ValidationResult> => {
  const errors = checkModuleMaps(manifest);
  if (errors.length > 0) return { errors, warnings: [] };

  for (const [key, target] of Object.entries(manifest.exports ?? {})) {
    if (!(await vfs.exists(access, join(modulePath, target)))) {
      errors.push(`${manifest.name}: export '${key}' points at a missing file: ${target}`);
    }
  }

  return { errors, warnings: [] };
};

/**
 * Check the settings a module declares.
 *
 * Warnings rather than errors: a malformed option is dropped by the registry and
 * costs the module one knob, which is not a reason to refuse an install that would
 * otherwise put working bins, services and pipelines in place.
 */
const checkConfigOptions = (manifest: ModuleManifest): ValidationResult => {
  const errors: string[] = [];
  const warnings: string[] = [];

  const declared = manifest.config?.options;
  if (declared !== undefined && !Array.isArray(declared)) {
    errors.push(`${manifest.name}: config.options must be an array`);
    return { errors, warnings };
  }

  for (const option of manifestConfigOptions(manifest)) {
    const invalid = validateConfigOption(option);
    if (invalid) warnings.push(`${manifest.name}: ${invalid}`);
  }

  return { errors, warnings };
};

const ENV_KINDS = new Set(['deployment', 'session', 'path', 'system', 'option', 'pipeline']);
const NODE_TYPE_CATEGORIES = new Set(['content', 'structure', 'system']);
/** Mantine's palette, which the shell draws a kind's colour from. */
const NODE_TYPE_COLORS = new Set(['gray', 'red', 'pink', 'grape', 'violet', 'indigo', 'blue', 'cyan', 'teal', 'green', 'lime', 'yellow', 'orange']);

/** What a fact is said by (`NodeTypeFact`), and the second attr it may name. */
const FACT_ATTRS: Record<string, string | undefined> = { when: 'until', born: 'died', minutes: undefined, text: undefined };

/** Whether `fact` names one way to say something of a node, and attrs to read it off. */
const isNodeTypeFact = (fact: unknown): boolean => {
  if (typeof fact !== 'object' || fact === null) return false;
  const [said, ...others] = Object.keys(fact);
  if (!Object.hasOwn(FACT_ATTRS, said) || others.some((key) => key !== FACT_ATTRS[said])) return false;
  return Object.values(fact).every((attr) => typeof attr === 'string' && /^\w+(\.\w+)*$/.test(attr));
};

/**
 * Check the node types and environment variables a module describes, and what it contributes.
 *
 * Warnings, as for settings: a malformed description is left out of the documentation, which
 * is no reason to refuse the module.
 */
export const checkReference = (manifest: ModuleManifest): ValidationResult => {
  const errors: string[] = [];
  const warnings: string[] = [];

  for (const field of ['nodeTypes', 'environment'] as const) {
    if (manifest[field] !== undefined && !Array.isArray(manifest[field])) errors.push(`${manifest.name}: ${field} must be an array`);
  }
  if (errors.length) return { errors, warnings };

  for (const field of ['indexes', 'roots'] as const) {
    if (manifest[field] !== undefined && !Array.isArray(manifest[field])) errors.push(`${manifest.name}: ${field} must be an array`);
  }
  if (errors.length) return { errors, warnings };
  for (const problem of validateRepairs(manifest.repairs)) warnings.push(`${manifest.name}: ${problem}`);
  for (const problem of validateContributions(contributionsOf(manifest))) warnings.push(`${manifest.name}: ${problem}`);

  for (const doc of manifest.nodeTypes ?? []) {
    if (!doc?.type || typeof doc.type !== 'string') warnings.push(`${manifest.name}: a node type needs a type`);
    else if (!doc.label || !doc.description) warnings.push(`${manifest.name}: node type '${doc.type}' needs a label and a description`);
    else if (!NODE_TYPE_CATEGORIES.has(doc.category)) warnings.push(`${manifest.name}: node type '${doc.type}': category must be content, structure or system`);
    else if (doc.searchable !== undefined && typeof doc.searchable !== 'boolean') warnings.push(`${manifest.name}: node type '${doc.type}': searchable must be true or false`);
    else if (doc.searchable && doc.root === undefined) warnings.push(`${manifest.name}: node type '${doc.type}': a searchable type needs a root`);
    else if (doc.plural !== undefined && (typeof doc.plural !== 'string' || !doc.plural)) warnings.push(`${manifest.name}: node type '${doc.type}': plural must be a name`);
    else if (doc.noun !== undefined && (typeof doc.noun !== 'string' || !doc.noun)) warnings.push(`${manifest.name}: node type '${doc.type}': noun must be a word`);
    else if (doc.pattern !== undefined && (typeof doc.pattern !== 'string' || !doc.pattern)) {
      warnings.push(`${manifest.name}: node type '${doc.type}': pattern must be a pattern's name`);
    } else if (doc.icon !== undefined && (typeof doc.icon !== 'string' || !doc.icon)) warnings.push(`${manifest.name}: node type '${doc.type}': icon must be an icon's name`);
    else if (doc.color !== undefined && !NODE_TYPE_COLORS.has(doc.color)) {
      warnings.push(`${manifest.name}: node type '${doc.type}': color must be one of ${[...NODE_TYPE_COLORS].join(', ')}`);
    } else if (doc.facts !== undefined && !(Array.isArray(doc.facts) && doc.facts.every(isNodeTypeFact))) {
      warnings.push(`${manifest.name}: node type '${doc.type}': each of facts must name an attr, as when (until), born (died), minutes or text`);
    } else if (doc.coverWhole !== undefined && typeof doc.coverWhole !== 'boolean') {
      warnings.push(`${manifest.name}: node type '${doc.type}': coverWhole must be true or false`);
    }
  }
  for (const doc of manifest.environment ?? []) {
    if (!doc?.key || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(doc.key)) warnings.push(`${manifest.name}: invalid environment key '${doc?.key}'`);
    else if (!doc.description) warnings.push(`${manifest.name}: environment '${doc.key}' needs a description`);
    else if (!ENV_KINDS.has(doc.kind)) warnings.push(`${manifest.name}: environment '${doc.key}': kind must be one of ${[...ENV_KINDS].join(', ')}`);
  }

  return { errors, warnings };
};

/**
 * Check that every declared dependency is installed and version-compatible.
 *
 * Reads the dependency's own mod.json rather than trusting a registry, because there is no
 * registry — `/modules` is the source of truth for what is installed.
 */
export const checkDependencies = async (
  vfs: NodeVFS,
  access: Access,
  modulesPath: string,
  manifest: ModuleManifest,
): Promise<SetupValidation> => {
  const errors: SetupProblem[] = [];
  const warnings: string[] = [];

  for (const [depName, depRange] of Object.entries(manifest.dependencies ?? {})) {
    const about = { modules: [depName], kept: `${manifest.name}: requires '${depName}' ${depRange}, which is kept to groups you are not in` };
    const depManifest = await readModJson(vfs, access, join(modulesPath, depName));

    if (!depManifest) {
      const away = await awayFolder(vfs, depName);
      const why = away === undefined ? 'which is not installed' : `and there is no module in its folder ${away}`;
      errors.push({ text: `${manifest.name}: requires module '${depName}' (${depRange}), ${why}`, about });
      continue;
    }

    let range;
    try {
      range = parseRange(depRange);
    } catch {
      errors.push({ text: `${manifest.name}: dependency '${depName}' has an invalid semver range: ${depRange}`, about });
      continue;
    }

    // An unparseable version on the *dependency* is the dependency's problem, not a reason to
    // refuse this install — warn and accept rather than blocking on someone else's typo.
    if (!canParse(depManifest.version)) {
      warnings.push(`${manifest.name}: dependency '${depName}' has an unparseable version '${depManifest.version}', not checked`);
      continue;
    }

    // A prerelease counts as the release it leads to: 0.6.0-dev.3 meets ^0.6.0.
    if (!inRange(parse(depManifest.version), range)) {
      errors.push({ text: `${manifest.name}: requires '${depName}' ${depRange}, but ${depManifest.version} is installed`, about });
    }
  }

  return { errors, warnings };
};

/** Run every manifest check. */
export const validateManifest = async (
  vfs: NodeVFS,
  access: Access,
  modulesPath: string,
  manifest: ModuleManifest,
): Promise<SetupValidation> => {
  // Dependencies and `@<module>/…` specifiers are both found by directory name, so a module
  // installed under another name could be depended on by neither.
  if (!(await vfs.exists(access, join(modulesPath, manifest.name, 'mod.json')))) {
    return { errors: [{ text: `${manifest.name}: must be installed as ${join(modulesPath, manifest.name)}, the directory named after it` }], warnings: [] };
  }

  const results = [
    checkCoreApi(manifest),
    checkServices(manifest),
    await checkDependencies(vfs, access, modulesPath, manifest),
    await checkExports(vfs, access, join(modulesPath, manifest.name), manifest),
    checkEtcVersions(manifest),
    checkUi(manifest),
    checkConfigOptions(manifest),
    checkReference(manifest),
  ];

  return {
    errors: results.flatMap((result) => result.errors.map((error) => typeof error === 'string' ? { text: error } : error)),
    warnings: results.flatMap((result) => result.warnings),
  };
};
