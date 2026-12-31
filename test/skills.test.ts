// The skills under skills/ against the code they describe: the lens copies
// match, decisions.md defines exactly the labels the harness accepts, and
// every ptal command and flag a SKILL.md names exists in the CLI.
import { describe, expect, test } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { DECISION_KINDS } from '../src/index.ts';
import { main } from '../src/cli/run.ts';

const SKILLS = new URL('../skills/', import.meta.url).pathname;
const REVIEW_SKILLS = ['self-review', 'code-review'];
const ALL_SKILLS = [...REVIEW_SKILLS, 'address-review-comments'];
const LENSES = [
  'api-compat',
  'correctness',
  'data',
  'docs',
  'security',
  'spec-fit',
  'taste',
  'tests',
];

/**
 * The CLI's commands, such as review start, each with every option it takes.
 */
type CommandTable = Record<string, string[]>;

const byText = (a: string, b: string): number => a.localeCompare(b);

/**
 * Runs the CLI in this process and returns what it printed on stdout.
 * @param cliArguments The arguments after the program name.
 * @returns The output.
 */
function help(cliArguments: string[]): string {
  let out = '';
  const code = main(cliArguments, {
    stdout: { write: (text: string) => (out += text) },
    stderr: { write: () => true },
  });
  if (code !== 0) throw new Error(`ptal ${cliArguments.join(' ')} exited ${code}`);
  return out;
}

/**
 * The long options named in a text, such as --repo.
 * @param text The text.
 * @returns Each option, with its dashes.
 */
const flagsIn = (text: string): string[] => text.match(/--[a-z][a-z-]*/g) ?? [];

/**
 * Every command the CLI defines, with its own options and the common ones,
 * read from its help, so the table cannot drift from the CLI.
 * @returns The commands by name.
 */
function commandTable(): CommandTable {
  const usage = help(['--help']).split('\n');
  const common = [
    '--help',
    '-h',
    ...flagsIn(usage.filter((line) => /^(Common options|Output)/.test(line)).join(' ')),
  ];
  const names = usage
    .slice(usage.indexOf('Commands:') + 1)
    .filter((line) => line.startsWith('  '))
    .map((line) => line.slice(2, 20).trim());
  const ownOptions = (name: string): string[] => {
    const text = help([...name.split(' '), '--help']);
    return flagsIn(/^Options: (.*)$/m.exec(text)?.[1] ?? '');
  };
  return Object.fromEntries(names.map((name) => [name, [...common, ...ownOptions(name)]]));
}

/**
 * The inline code spans in one line of Markdown.
 * @param line The line.
 * @returns The code in each span, trimmed.
 */
const inlineSpans = (line: string): string[] =>
  Array.from(line.matchAll(/(`+)(?!`)(.+?)(?<!`)\1(?!`)/g), (match) => (match[2] ?? '').trim());

/**
 * The code in a Markdown file, by line: each line of a fenced block, and each
 * inline code span.
 * @param text The Markdown.
 * @returns Each piece of code with its 1-based line number.
 */
function codeSpans(text: string): { line: number; code: string }[] {
  const spans: { line: number; code: string }[] = [];
  let fence: string | null = null;
  for (const [index, line] of text.split('\n').entries()) {
    const opener = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    const isClosing =
      fence !== null &&
      opener !== undefined &&
      opener[0] === fence[0] &&
      opener.length >= fence.length;
    if (isClosing) fence = null;
    else if (fence !== null) spans.push({ line: index + 1, code: line });
    else if (opener) fence = opener;
    else spans.push(...inlineSpans(line).map((code) => ({ line: index + 1, code })));
  }
  return spans;
}

// Shell words that end one command, so the words after them are not its flags.
const ENDS = new Set(['|', '||', '&&', ';', '>', '<', '2>', '2>&1', ')', '--', 'ptal']);

const flagName = (word: string): string => word.split('=', 1)[0] ?? word;

/**
 * The groups of two-word commands, such as review and threads.
 * @param table The CLI's commands.
 * @returns The group names.
 */
const groupsOf = (table: CommandTable): Set<string> =>
  new Set(
    Object.keys(table)
      .filter((name) => name.includes(' '))
      .map((name) => name.split(' ', 1)[0] ?? name)
  );

/**
 * Checks the ptal command that starts at one word of a span.
 * @param words The span's words.
 * @param start The index of the word after ptal, or of a command group.
 * @param table The CLI's commands.
 * @returns A problem for the command, or for each flag it does not take.
 */
function checkCommand(words: string[], start: number, table: CommandTable): string[] {
  const first = words[start];
  if (first === undefined || ENDS.has(first)) return [];
  if (first.startsWith('-'))
    return ['--help', '-h'].includes(first) ? [] : [`ptal does not take ${first}`];
  const isGroup = groupsOf(table).has(first);
  const name = isGroup ? `${first} ${words[start + 1] ?? ''}` : first;
  const options = table[name];
  if (!options) return [`ptal has no command ${name}`];
  const rest = words.slice(start + (isGroup ? 2 : 1));
  const end = rest.findIndex((word) => ENDS.has(word));
  return (end === -1 ? rest : rest.slice(0, end))
    .filter((word) => /^--?[a-zA-Z]/.test(word))
    .map((word) => flagName(word))
    .filter((flag) => !options.includes(flag))
    .map((flag) => `ptal ${name} does not take ${flag}`);
}

/**
 * Checks one code span: each ptal command in it, a command named without
 * ptal in prose such as `review run`, or a span that starts with a flag,
 * which must be a flag some command takes.
 * @param code The span.
 * @param table The CLI's commands.
 * @returns The problems in it.
 */
function checkSpan(code: string, table: CommandTable): string[] {
  const words = code.split(/\s+/).filter(Boolean);
  const starts = words.flatMap((word, index) => (word === 'ptal' ? index + 1 : []));
  if (starts.length > 0) return starts.flatMap((start) => checkCommand(words, start, table));
  const first = words[0] ?? '';
  if (groupsOf(table).has(first) && /^[a-z][a-z-]*$/.test(words[1] ?? ''))
    return checkCommand(words, 0, table);
  if (!first.startsWith('--')) return [];
  const anyFlag = new Set(Object.values(table).flat());
  return words
    .filter((word) => word.startsWith('--'))
    .map((word) => flagName(word))
    .filter((flag) => !anyFlag.has(flag))
    .map((flag) => `no ptal command takes ${flag}`);
}

/**
 * Every ptal command and flag a SKILL.md names that the CLI does not define.
 * @param text The SKILL.md.
 * @param table The CLI's commands.
 * @returns One problem each, with its line number.
 */
const unknownCommands = (text: string, table: CommandTable): string[] =>
  codeSpans(text).flatMap(({ line, code }) =>
    checkSpan(code, table).map((problem) => `line ${line}: ${problem}`)
  );

/**
 * The labels decisions.md defines under each kind's heading, sorted.
 * @param text decisions.md.
 * @returns The labels by kind.
 */
function decisionLabels(text: string): Record<string, string[]> {
  const labels: Record<string, string[]> = {};
  let kind: string | null = null;
  for (const line of text.split('\n')) {
    const heading = /^##\s+(\S+)\s*$/.exec(line)?.[1];
    const label = /^-\s+`([^`]+)`:/.exec(line)?.[1];
    if (heading) labels[(kind = heading)] = [];
    else if (kind && label) labels[kind]?.push(label);
  }
  return sorted(labels);
}

/**
 * Each list of labels, sorted.
 * @param labels Labels by kind.
 * @returns The same, sorted.
 */
const sorted = (labels: Record<string, readonly string[]>): Record<string, string[]> =>
  Object.fromEntries(Object.entries(labels).map(([kind, list]) => [kind, list.toSorted(byText)]));

const read = (...parts: string[]): string => readFileSync(path.join(SKILLS, ...parts), 'utf8');
const lensFiles = (skill: string): string[] =>
  readdirSync(path.join(SKILLS, skill, 'lenses')).toSorted(byText);
const lensBytes = (skill: string, file: string): Buffer =>
  readFileSync(path.join(SKILLS, skill, 'lenses', file));

describe('the skills', () => {
  test.each(ALL_SKILLS)('%s ships with its name in its front matter', (skill) => {
    expect(read(skill, 'SKILL.md')).toMatch(new RegExp(String.raw`^---\nname: ${skill}\n`));
  });

  test('each review skill carries the eight lenses, and the two copies match byte for byte', () => {
    const [first = '', second = ''] = REVIEW_SKILLS;
    expect(lensFiles(first)).toEqual(LENSES.map((lens) => `${lens}.md`));
    expect(lensFiles(second)).toEqual(lensFiles(first));
    const differ = lensFiles(first).filter(
      (file) => !lensBytes(first, file).equals(lensBytes(second, file))
    );
    expect(differ, `lens copies differ: ${differ.join(', ')}`).toEqual([]);
  });

  test.each(REVIEW_SKILLS)(
    "%s/decisions.md defines exactly the harness's decision labels",
    (skill) => {
      expect(decisionLabels(read(skill, 'decisions.md'))).toEqual(sorted(DECISION_KINDS));
    }
  );

  test.each(ALL_SKILLS)(
    '%s/SKILL.md names only ptal commands and flags the CLI defines',
    (skill) => {
      const problems = unknownCommands(read(skill, 'SKILL.md'), commandTable());
      expect(problems.map((problem) => `skills/${skill}/SKILL.md ${problem}`)).toEqual([]);
    }
  );

  test.each(REVIEW_SKILLS)('%s/SKILL.md drives the review with review next', (skill) => {
    const text = read(skill, 'SKILL.md');
    for (const phrase of [
      'ptal review next',
      'ptal inbox',
      'codex exec',
      'decisions.md',
      'lenses/',
    ])
      expect(text).toContain(phrase);
  });

  test('address-review-comments answers through ptal threads', () => {
    const text = read('address-review-comments', 'SKILL.md');
    for (const command of ['ptal threads list', 'ptal threads reply', 'ptal threads resolve'])
      expect(text).toContain(command);
  });
});

describe('the SKILL.md check', () => {
  const table = commandTable();

  test('reads the commands and options from the CLI', () => {
    expect(table['threads reply']).toContain('--body-file');
    expect(table['review start']).toContain('--repo');
    expect(table.inbox).toBeDefined();
  });

  test('names the line and the flag a command does not take', () => {
    const text = ['# Skill', '', '```sh', 'ptal review start --since abc --head HEAD', '```'].join(
      '\n'
    );
    expect(unknownCommands(text, table)).toEqual([
      'line 4: ptal review start does not take --since',
    ]);
  });

  test('names a command the CLI does not have, in code or in prose', () => {
    const text = 'Run `npx ptal review frobnicate --repo o/r`, then `threads close`.';
    expect(unknownCommands(text, table)).toEqual([
      'line 1: ptal has no command review frobnicate',
      'line 1: ptal has no command threads close',
    ]);
  });

  test('names a flag in prose that no command takes', () => {
    expect(unknownCommands('Pass `--since <sha>`.', table)).toEqual([
      'line 1: no ptal command takes --since',
    ]);
  });

  test('accepts real commands, and stops at the end of each command', () => {
    const text = [
      '`ptal threads reply --thread T --body-file - --expect-comments 2 < reply.md`',
      '```sh',
      'ptal review next --repo o/r --key 1 --json | jq .action',
      'ptal policy check -- gh pr merge --squash',
      '```',
      'Not code: ptal review start --since, and `ptal.json`.',
    ].join('\n');
    expect(unknownCommands(text, table)).toEqual([]);
  });
});
