import { Alert, List, Text } from '@mantine/core';
import { IconAlertTriangle, IconCheck } from '@tabler/icons-react';
import type { CoreFit, CoreOutdated, LeftOutModule, ModuleBuild, OutdatedModule } from '@ein/api';

/** Why this EiN cannot run a build that asks for `coreApi`, and what cures it. */
export const misfitText = (coreApi: string, core: CoreFit | undefined): string =>
  `needs core API ${coreApi}, which this EiN does not provide: ${core === 'too-new' ? 'EiN is too new for it' : 'EiN is too old for it'}`;

const named = (name: string, build: ModuleBuild): string => `${name} ${build.version ?? build.ref}`;

/** What `mod outdated` says of a module besides what it can be updated to: a newest release this EiN cannot run, and a newer build not released. */
export const moduleNotes = (module: OutdatedModule): string[] => {
  const notes: string[] = [];
  if (module.unmet) notes.push(`${module.name} ${module.version ?? module.ref} ${misfitText(module.unmet.coreApi, module.unmet.core)}, so it does not work.`);
  if (module.passed) {
    notes.push(
      `${named(module.name, module.passed)} ${misfitText(module.passed.coreApi!, module.passed.core)}${module.passed.core === 'too-old' ? '. Update EiN first.' : '.'}`,
    );
  }
  if (module.unreleased) {
    const { coreApi, core } = module.unreleased;
    notes.push(`${named(module.name, module.unreleased)} is a newer build, not released${core && core !== 'fits' ? `, and ${misfitText(coreApi!, core)}` : ''}.`);
  }
  return notes;
};

/** What becomes of a module a core update leaves out. */
const outcome = (module: LeftOutModule): string => {
  if (module.fix) return `EiN installs ${module.fix.version}, which runs on it, as it starts`;
  if (module.problem) return `It will not work: its releases could not be read (${module.problem})`;
  if (module.unreleased) return `It will not work: ${module.unreleased.version}, which runs on it, is not released yet`;
  return 'It will not work: it has no release that runs on it';
};

/**
 * What EiN's newer release does to the installed modules, said where EiN is updated: each module
 * whose range leaves its module API out, with the release that EiN replaces it with, or that it will
 * not work. Nothing while EiN runs its newest release.
 */
export function CoreUpdateNotice({ core }: { core: CoreOutdated | undefined }) {
  if (core?.problem) {
    return <Text size='xs' c='dimmed' style={{ overflowWrap: 'anywhere' }}>What an update of EiN does to the modules could not be checked: {core.problem}</Text>;
  }
  if (!core?.latest) return null;
  const to = `EiN ${core.latest.version ?? core.latest.ref}`;
  if (core.leaves.length === 0) {
    return (
      <Text size='sm' c='dimmed'>
        <IconCheck size={14} style={{ verticalAlign: '-2px' }} /> Every installed module runs on {to}.
      </Text>
    );
  }
  const stops = core.leaves.some((module) => !module.fix);
  return (
    <Alert
      color={stops ? 'red' : 'blue'}
      variant='light'
      icon={<IconAlertTriangle size={16} />}
      title={stops ? `Some modules will not work with ${to}` : `${to} brings newer releases of some modules`}
    >
      <List size='sm' spacing={4}>
        {core.leaves.toSorted((a, b) => Number(!!a.fix) - Number(!!b.fix)).map((module) => (
          <List.Item key={module.name} style={{ overflowWrap: 'anywhere' }}>
            {module.name} {module.version} needs core API {module.coreApi}, which {to} does not provide. {outcome(module)}.
          </List.Item>
        ))}
      </List>
    </Alert>
  );
}
