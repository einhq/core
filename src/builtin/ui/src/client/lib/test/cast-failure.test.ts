import { assertEquals } from '@std/assert';
import { describeCastFailure } from '../cast-failure.ts';

const path = '/archive/albums/Summer/files/Boat: at sea.jpg';
const boat = { title: 'Boat', paths: [path, `${path}?slideshow=screen`] };

Deno.test('describeCastFailure says that the group may not see it, without the command and the path', () => {
  const missing = new Error(`stream-file: ${path}: no such file\n`);
  assertEquals(describeCastFailure(missing, { ...boat, group: 'Friends' }), '“Friends” may not see “Boat”, or it is no longer there. Choose another group under “Show as”.');
  assertEquals(describeCastFailure(missing, boat), 'You may not see “Boat”, or it is no longer there.');
  assertEquals(describeCastFailure(new Error("stream-page: Access denied for operation 'r' on node: 01ABC"), boat), 'You may not see “Boat”, or it is no longer there.');
});

Deno.test('describeCastFailure says that hidden things go to no screen', () => {
  assertEquals(
    describeCastFailure(new Error(`stream-file: ${path}: hidden media is not played or shown on a device`), boat),
    '“Boat” is hidden, and nothing hidden goes to a screen.',
  );
});

Deno.test('describeCastFailure keeps any other reason, without the commands and paths before it', () => {
  assertEquals(
    describeCastFailure(new Error(`stream-page: page-stream start --idle=300: page-stream: ${path}?slideshow=screen: a page is never shown as the administrator`), boat),
    'A page is never shown as the administrator',
  );
  assertEquals(
    describeCastFailure(
      new Error(`stream-page: page-stream start --idle=300: page-stream: /elsewhere: no such file, and pages are rendered by the media service, which is not there`),
      boat,
    ),
    '/elsewhere: no such file, and pages are rendered by the media service, which is not there',
  );
  assertEquals(describeCastFailure(new Error('the stream did not play here: decode error'), boat), 'the stream did not play here: decode error');
  assertEquals(describeCastFailure('The screen could not play it.', boat), 'The screen could not play it.');
});

Deno.test('describeCastFailure takes a file in a folder the group may not open for one it may not see', () => {
  const unseen = '“Friends” may not see “Boat”, or it is no longer there. Choose another group under “Show as”.';
  for (
    const said of [
      `stream-file: ${path} is not a recording, a video or a picture`,
      `stream-file: ${path}: no such file, and pages are rendered by the media service, which is not there`,
    ]
  ) assertEquals(describeCastFailure(new Error(said), { ...boat, group: 'Friends' }), unseen);
});

Deno.test('describeCastFailure blames no group for a command that did not run, and names the command', () => {
  for (
    const said of [
      "stream-page: page-stream: Access denied for operation 'x' on node: 01ABC",
      'stream-file: devices-nearby: exit 1',
      'stream-page: page-stream: command not found',
    ]
  ) {
    assertEquals(describeCastFailure(new Error(said), { ...boat, group: 'Friends' }), `“Boat” could not be made ready for the screen (${said}).`);
  }
});

Deno.test("describeCastFailure leaves the Web UI's own words as they are, a title with a colon too", () => {
  const own = 'boat: at sea.jpg cannot go to a screen near you';
  assertEquals(describeCastFailure(new Error(own), boat), own);
});
