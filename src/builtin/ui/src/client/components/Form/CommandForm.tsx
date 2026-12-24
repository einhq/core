import { useState } from 'react';
import { execCommand } from '@ein/ui/signals';
import { tellSetUp, useNewAccess } from '../../hooks/useNewAccess.ts';
import { useNodeAccess } from '../../hooks/useNodeAccess.ts';
import { useSurface } from '../../hooks/useSurface.ts';
import { NewAccessFields } from '../Access/NewAccessFields.tsx';
import { NodeAccessFields } from '../Access/NodeAccessFields.tsx';
import { replacePageBeneath } from '../Surface/dialog-entry.ts';
import { type FormField, FormFields, type FormValues } from './FormFields.tsx';
import { RouteForm } from './RouteForm.tsx';

/** The access of what a form is about: of the node at `path`, or of one of `type` it makes in `folder` (`useNewAccess`). */
export type CommandFormAccess = { path: string } | { type: string; folder: string; inherits?: boolean };

/** What the values of a form come to. */
export type CommandFormBuilt = {
  command: string;
  /** The route to open once it has run, or for a command whose JSON answer names what it made, the route that answer leads to; none, and the dialog closes on the page it was opened over. */
  navigateTo?: string | ((answer: unknown) => string);
  /** Where what `access` is about is once the command has run; left out, where it was. A form that makes something says it. */
  path?: string | ((answer: unknown) => string);
};

export type CommandFormProps = {
  fields: FormField[];
  /** Values to start with, such as what a link already knew (a scanned camera's make and model). */
  initial?: FormValues;
  /**
   * The command line the values make. Throw to show an error. `chosen` says that an access other than
   * what a new thing gets by itself is set after it, so the command can make it its maker's alone
   * until then.
   */
  build: (values: FormValues, chosen: boolean) => CommandFormBuilt;
  submitLabel?: string;
  /** Who has access to it, chosen on a tab of its own and written after the command. */
  access?: CommandFormAccess;
};

const resolved = (value: string | ((answer: unknown) => string) | undefined, answer: unknown): string | undefined => typeof value === 'function' ? value(answer) : value;

/**
 * A `RouteForm` that runs one command, and then gives what it made or changed the access chosen. On
 * success it opens the new thing as the page, closing the dialog, or only closes it. What it changed
 * and thereby moved is opened in place of the page the dialog is over.
 */
export function CommandForm({ fields, initial, build, submitLabel, access }: CommandFormProps) {
  const surface = useSurface();
  const [values, setValues] = useState<FormValues>(initial ?? {});
  const made = access && 'type' in access ? access : undefined;
  const kept = access && 'path' in access ? access : undefined;
  const newAccess = useNewAccess(made?.type ?? '', made?.folder ?? '', { enabled: made !== undefined, inherits: made?.inherits });
  const nodeAccess = useNodeAccess(kept?.path ?? '', { enabled: kept !== undefined });

  const submit = async () => {
    const chosen = made !== undefined && newAccess.changed;
    const { command, navigateTo, path } = build(values, chosen);
    const answer = await execCommand(command);
    const at = resolved(path, answer);
    let gone = false;
    if (kept && nodeAccess.changed) gone = (await nodeAccess.saveAndClose(at)).gone;
    if (chosen && at) {
      // It is there now: what fails after is told beside it, rather than kept in a form that would make it again.
      const outcome = await newAccess.apply(at).catch((reason) => ({ error: reason instanceof Error ? reason.message : String(reason), gone: false }));
      tellSetUp(values.title?.trim() || values.name?.trim() || at, outcome);
      gone = outcome.gone;
    }
    const to = resolved(navigateTo, answer);
    if (to === undefined || gone) surface.close();
    else if (surface.kind === 'dialog' && kept && at !== undefined && at !== kept.path) {
      // The page beneath shows it where it was: that page goes on at the new address, and Back does not lead to the old one.
      replacePageBeneath(to, surface.close);
    } else surface.openPage(to);
  };

  return (
    <RouteForm
      submit={submit}
      disabled={fields.some((field) => field.required && !values[field.key]?.trim())}
      submitLabel={submitLabel}
      access={made ? <NewAccessFields access={newAccess} /> : kept ? <NodeAccessFields access={nodeAccess} /> : undefined}
    >
      <FormFields fields={fields} values={values} onChange={setValues} />
    </RouteForm>
  );
}
