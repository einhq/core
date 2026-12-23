import { parseArgs } from '../../../../lib/args/mod.ts';
import { Node } from '../../../../vfs/mod.ts';
import { CommandAttrs, NODE_TYPE_COMMAND } from '../../../../vfs/types/command.ts';
import { Command } from '../../command.ts';
import { CmdFlagDef, CmdReturn, CmdSpec } from '../../types.ts';
import { commandSpec } from '../../../../lib/commands/catalogue.ts';
import { dequoteWord, findCommand, printWords, shellQuote } from './lib/utils.ts';

const isOption = (word: string): boolean => word.startsWith('-') && word.length > 1;

/** How many operands `words` hold: not the options, nor the values given to them as words of their own. */
const operandCount = (words: string[], flags: CmdFlagDef[]): number => {
  let count = 0;
  for (let i = 0; i < words.length; i++) {
    if (words[i] === '--') return count + words.length - i - 1;
    if (!isOption(words[i])) {
      count++;
      continue;
    }
    const flag = flags.find(({ name }) => words[i] === (name.length === 1 ? `-${name}` : `--${name}`));
    if (flag?.type !== undefined && flag.type !== 'bool') i++;
  }
  return count;
};

/** The words of the line come after a `--`, since options are among them. */
export const completeArg = async (cmd: Command): CmdReturn => {
  try {
    const flags = parseArgs(cmd.args, {
      string: ['word'],
    });
    // The words as typed, backslashes and quotes in them, and as the text they mean
    const typedArgs = flags._;
    const typedWord = flags.word || '';
    const words = typedArgs.map(dequoteWord);
    const word = dequoteWord(typedWord);
    // A generator, given the words as text
    const generate = (type: string, value: string) => `completion-${type} --word=${shellQuote(value)} -- ${words.map(shellQuote).join(' ')}`;

    const command = words[0];

    if (!command) {
      await cmd.writeError('completion-arg: missing command argument');
      return 1;
    }

    if (!cmd.env.PATH) {
      return 0;
    }

    const cmdNode = await findCommand(cmd, command);

    if (!cmdNode) {
      // Not a command on PATH (a shell builtin, say): paths, as bash does for an unknown.
      return cmd.executeInline(generate('path', word));
    }

    // A command node carries its spec; a script is asked for the one it declares.
    const spec: CmdSpec | undefined = cmdNode.node.type === NODE_TYPE_COMMAND ? (cmdNode.node as Node<CommandAttrs>).attrs : await commandSpec(cmd, cmdNode);
    const script = cmdNode.node.type !== NODE_TYPE_COMMAND;

    if (!spec) {
      // A script that declares no spec: paths, as for an unknown.
      return cmd.executeInline(generate('path', word));
    }

    const specArgs = spec.args || [];
    const specFlags = spec.flags || [];

    // A group's subcommand completes as the routed command. A script says it is a group
    // (`arg --group`) rather than typing its first argument.
    const subcommandAt = words.findIndex((each, i) => i > 0 && !isOption(each));
    if ((spec.group || specArgs[0]?.type === 'subcommand') && subcommandAt !== -1) {
      // Asked again with the words as typed, as completion-arg takes them
      const strArgs = [
        `${command}-${words[subcommandAt]}`,
        ...typedArgs.slice(subcommandAt + 1),
      ].map(shellQuote).join(' ');
      return cmd.executeInline(`completion-arg --word=${shellQuote(typedWord)} -- ${strArgs}`);
    }

    if (word.startsWith('-')) {
      if (specFlags.length === 0) {
        return 0;
      }

      if (word.includes('=')) {
        // Only typed (double dash) flags can have values
        if (!word.startsWith('--')) {
          return 0;
        }

        const [flagName, value] = word.split('=');
        const flagSpec = specFlags.find((d) => d.name === flagName.replaceAll('--', ''));

        if (!flagSpec || !flagSpec.type) {
          return 0;
        }

        const res = await cmd.execute(generate(flagSpec.type, value));

        if (res.code !== 0) {
          await cmd.writeError(res.stderr);
          return res.code;
        }

        await printWords(cmd, res.stdout.split('\n').filter(Boolean).map((s) => `--${flagSpec.name}=${s}`));

        return 0;
      }

      const flagNames: string[] = [];
      for (const flag of specFlags) {
        if (flag.type) { // Typed flags always begin with --
          flagNames.push('-' + flag.name);
        } else { // Boolean flags always begin with -
          flagNames.push(flag.name);
        }
      }

      const completions = flagNames
        .map((flag: string) => `-${flag}`)
        .filter((flag: string) => flag.startsWith(word));

      // The one typed flag left is completed ready for its value
      await printWords(cmd, completions.length === 1 && completions[0].startsWith('--') ? [`${completions[0]}=`] : completions);
    }

    const pos = operandCount(words.slice(1), specFlags);
    // Past the declared arguments, the last one carries on if it is variadic
    // (`mknode -t directory /a /b`); otherwise there is nothing to complete.
    const last = specArgs[specArgs.length - 1];
    const argSpec = specArgs[pos] ?? (last?.variadic ? last : undefined);

    if (!argSpec && script && !word.startsWith('-')) {
      // A script's spec leaves out what it hands on (`arg --rest`): paths, as for an unknown.
      return cmd.executeInline(generate('path', word));
    }

    if (!argSpec) {
      return 0;
    }

    // A group's first argument is its subcommand, whatever type a script gave it.
    const type = pos === 0 && spec.group ? 'subcommand' : argSpec.type;

    if (['string', 'number'].includes(type)) {
      return 0;
    }

    return cmd.executeInline(generate(type, word));
  } catch (error) {
    console.error(error);
    throw error;
  }
};

completeArg.spec = {
  name: 'completion-arg',
  effect: 'read' as const,
  json: false,
  description: 'Autocomplete a command argument',
  flags: [
    {
      name: 'word',
      type: 'string' as const,
      description: 'Word to autocomplete',
    },
  ],
};
