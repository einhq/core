import { assertEquals } from '@std/assert';
import { eventTypeMatches, pathIsUnder, textMatches, unmatchedField } from '../event-match.ts';

Deno.test('event type: matched word by word, * one word and # any number', () => {
  const cases: [string, string, boolean][] = [
    ['pipeline.instance.completed', 'pipeline.instance.completed', true],
    ['pipeline.instance.completed', 'pipeline.instance.failed', false],
    ['pipeline.instance.*', 'pipeline.instance.failed', true],
    ['pipeline.*', 'pipeline.instance.failed', false],
    ['pipeline.#', 'pipeline.instance.failed', true],
    ['pipeline.#', 'pipeline', true],
    ['#.failed', 'pipeline.step.failed', true],
    ['#', 'media.metadata.extracted', true],
    ['media.*.extracted', 'media.metadata.extracted', true],
    ['media.*.extracted', 'media.extracted', false],
  ];
  for (const [pattern, type, want] of cases) assertEquals(eventTypeMatches(pattern, type), want, `${pattern} ${type}`);
});

Deno.test('folder: itself and what lies in it, by whole names', () => {
  const cases: [string, string, boolean][] = [
    ['/home/anna/Photos', '/home/anna/Photos', true],
    ['/home/anna/Photos', '/home/anna/Photos/2019/a.jpg', true],
    ['/home/anna/Photos/', '/home/anna/Photos/a.jpg', true],
    ['/home/anna/Photos', '/home/anna/Photosynthesis/a.jpg', false],
    ['/home/anna/Photos', '/home/anna', false],
    ['/', '/home/anna', true],
  ];
  for (const [folder, path, want] of cases) assertEquals(pathIsUnder(folder, path), want, `${folder} ${path}`);
});

Deno.test('text: a glob, or a text spelled exactly like it', () => {
  assertEquals(textMatches('image/*', 'image/jpeg'), true);
  assertEquals(textMatches('image/*', 'video/mp4'), false);
  assertEquals(textMatches('IMG[1].jpg', 'IMG[1].jpg'), true, 'its own spelling');
  assertEquals(textMatches('IMG[1].jpg', 'IMG1.jpg'), true, 'and as a glob');
  assertEquals(textMatches('a[z-a]', 'a[z-a]'), true);
  assertEquals(textMatches('a[z-a]', 'az'), false, 'no valid glob matches nothing else');
  assertEquals(textMatches('*.PDF', 'scan.pdf'), false);
  assertEquals(textMatches('*.PDF', 'scan.pdf', { ignoreCase: true }), true);
  assertEquals(textMatches('Å?[1].jpg', 'å\u{1F600}[1].JPG', { ignoreCase: true }), false);
  assertEquals(textMatches('Å?.jpg', 'å\u{1F600}.JPG', { ignoreCase: true }), true, 'a character is one, however it is stored');
  assertEquals(textMatches('*].pdf', 'scan].PDF', { ignoreCase: true }), true, 'a lone closing bracket is itself');
  assertEquals([textMatches('/a/*', '/a/b/c', { pathname: true }), textMatches('/a/**', '/a/b/c', { pathname: true })], [false, true]);
});

Deno.test('fields: the first whose value matches none of its globs', () => {
  const event: Record<string, string> = { mimetype: 'image/png', nodePath: '/home/anna/a.png', note: '' };
  const unmatched = (fields: Record<string, string | string[]>) => unmatchedField(fields, (field) => event[field]);
  assertEquals(unmatched({}), undefined);
  assertEquals(unmatched({ mimetype: ['video/*', 'image/*'] }), undefined);
  assertEquals(unmatched({ mimetype: 'image/*', nodePath: '/home/*' }), 'nodePath', 'a field named for a path is matched as one');
  assertEquals(unmatched({ note: '*' }), undefined);
  assertEquals(unmatched({ note: '?*' }), 'note');
  assertEquals(unmatched({ missing: '*' }), 'missing', 'what the event lacks matches nothing');
});
