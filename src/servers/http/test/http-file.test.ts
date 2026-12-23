/**
 * HTTP file upload/download: PUT /file/<path> and GET/HEAD /file/<path>,
 * mimetype sniffing, sha256/size, ETag caching and permission mapping.
 */

import { assertEquals, assertStringIncludes } from '@std/assert';
import { encodeHex } from '@std/encoding';
import { ADMIN_ACCESS, GUEST_GID, GUEST_UID } from '../../../lib/access/mod.ts';
import { SystemTestHarness } from '../../../testing/mod.ts';
import { storeBody } from '../handlers/store-body.ts';
import type { HttpServerConfig } from '../types.ts';

/** `data`'s SHA-256, in hex. */
const sha256Hex = async (data: Uint8Array) => encodeHex(new Uint8Array(await crypto.subtle.digest('SHA-256', data as Uint8Array<ArrayBuffer>)));

const harness = new SystemTestHarness({ ssh: false });

// Tiny valid PNG (1x1 transparent pixel)
const PNG_BYTES = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  ),
  (c) => c.charCodeAt(0),
);

Deno.test({
  name: 'HTTP file endpoints',
  sanitizeResources: false,
  sanitizeOps: false,
}, async (t) => {
  const { baseUrl, vfs, cem, shell } = await harness.start();
  const { cookie } = await harness.createHttpSession();
  void cem;
  void shell;

  try {
    await t.step('PUT creates a file node with size, sha256 and mimetype', async () => {
      const body = new TextEncoder().encode('hello upload\n');
      const res = await fetch(`${baseUrl}/file/tmp/hello.txt`, {
        method: 'PUT',
        headers: { cookie },
        body,
      });

      assertEquals(res.status, 201);
      const attrs = await res.json();
      assertEquals(attrs.size, body.length);
      assertEquals(attrs.sha256, await sha256Hex(body));
      assertEquals(attrs.mimetype.startsWith('text/'), true);
    });

    await t.step('PUT sniffs binary mimetypes from content', async () => {
      const res = await fetch(`${baseUrl}/file/tmp/pixel.png`, {
        method: 'PUT',
        headers: { cookie },
        body: PNG_BYTES,
      });

      assertEquals(res.status, 201);
      const attrs = await res.json();
      assertEquals(attrs.mimetype, 'image/png');
      assertEquals(attrs.size, PNG_BYTES.length);
    });

    await t.step('an upload of a type /etc/frozen-uploads lists is frozen, and a PUT over it refused', async () => {
      // The seed boot copies to /etc, which this instance does not boot to
      const seed = await Deno.readFile(new URL('../../../builtin/core/etc/frozen-uploads', import.meta.url));
      await vfs.create(ADMIN_ACCESS, 'file', '/etc', 'frozen-uploads', { attrs: { name: 'frozen-uploads' } });
      const handle = await vfs.open(ADMIN_ACCESS, '/etc/frozen-uploads', { mode: 'w' });
      await handle.write(seed);
      await handle.close();

      try {
        for (const [name, body] of [['frozen.png', PNG_BYTES], ['notes.txt', new TextEncoder().encode('a note\n')]] as const) {
          assertEquals((await fetch(`${baseUrl}/file/tmp/?name=${name}`, { method: 'POST', headers: { cookie }, body })).status, 201);
        }
        assertEquals((await vfs.get(ADMIN_ACCESS, '/tmp/frozen.png')).attrs.frozen, true);
        assertEquals((await vfs.get(ADMIN_ACCESS, '/tmp/notes.txt')).attrs.frozen, undefined);

        const res = await fetch(`${baseUrl}/file/tmp/frozen.png`, { method: 'PUT', headers: { cookie }, body: 'replaced' });
        assertEquals(res.status, 403);
        assertStringIncludes(await res.text(), 'frozen');
        assertEquals((await vfs.get(ADMIN_ACCESS, '/tmp/frozen.png')).attrs.size, PNG_BYTES.length);
      } finally {
        await vfs.unlink(ADMIN_ACCESS, '/etc/frozen-uploads', '/etc');
      }
    });

    await t.step('a camera RAW name decides over a sniff of text or TIFF', async () => {
      // A RAF opens with an ASCII header, an uncompressed NEF is a plain TIFF
      const raf = new Uint8Array(256);
      raf.set(new TextEncoder().encode('FUJIFILMCCD-RAW 0201FF116501X-Pr'));
      const tiff = new Uint8Array(64);
      tiff.set([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]);

      const uploads = [['DSCF0001.RAF', raf, 'image/x-fujifilm-raf'], ['DSC_0001.NEF', tiff, 'image/x-nikon-nef'], ['scan.tif', tiff, 'image/tiff']] as const;
      for (const [name, body, mimetype] of uploads) {
        const res = await fetch(`${baseUrl}/file/tmp/?name=${name}`, { method: 'POST', headers: { cookie }, body });
        assertEquals(res.status, 201);
        assertEquals((await res.json()).mimetype, mimetype, name);
        assertEquals((await vfs.get(ADMIN_ACCESS, `/tmp/${name}`)).attrs.mimetype, mimetype, name);
      }
    });

    await t.step('GET returns byte-exact content with ETag', async () => {
      const res = await fetch(`${baseUrl}/file/tmp/pixel.png`, { headers: { cookie } });

      assertEquals(res.status, 200);
      assertEquals(res.headers.get('content-type'), 'image/png');

      const body = new Uint8Array(await res.arrayBuffer());
      assertEquals(body, PNG_BYTES);

      const etag = res.headers.get('etag');
      assertEquals(etag !== null, true);
    });

    await t.step("a visitor who has not signed in reads the modules' pages under /var/cache/ui, and nothing else", async () => {
      for (const [parent, name] of [['/', 'var'], ['/var', 'cache'], ['/var/cache', 'ui']]) {
        await vfs.ensure(ADMIN_ACCESS, 'directory', parent, name, { props: { mode: 0o755 } });
      }
      await vfs.create(ADMIN_ACCESS, 'file', '/var/cache/ui', 'visitor-test.js', { props: { mode: 0o644 }, attrs: { mimetype: 'text/javascript' } });
      const handle = await vfs.open(ADMIN_ACCESS, '/var/cache/ui/visitor-test.js', { mode: 'w' });
      await handle.write(new TextEncoder().encode('export default 1;'));
      await handle.close();
      const page = await fetch(`${baseUrl}/file/var/cache/ui/visitor-test.js`);
      assertEquals([page.status, await page.text()], [200, 'export default 1;']);
      const other = await fetch(`${baseUrl}/file/tmp/pixel.png`);
      await other.body?.cancel();
      assertEquals(other.status, 401);
    });

    await t.step("a script of the UI build goes out with the page's policy, so a worker made from it may load and fetch from EiN", async () => {
      const res = await fetch(`${baseUrl}/file/var/cache/ui/visitor-test.js`, { headers: { cookie } });
      await res.body?.cancel();
      assertEquals(res.headers.get('content-type'), 'text/javascript');
      const policy = res.headers.get('content-security-policy') ?? '';
      assertEquals(policy.includes('sandbox'), false, policy);
      assertStringIncludes(policy, "script-src 'self' 'wasm-unsafe-eval'");
      assertStringIncludes(policy, "connect-src 'self'");
      // Its stylesheets and the rest stay sandboxed, as any file opened on its own.
      await vfs.create(ADMIN_ACCESS, 'file', '/var/cache/ui', 'visitor-test.html', { props: { mode: 0o644 }, attrs: { mimetype: 'text/html', size: 0 } });
      const page = await fetch(`${baseUrl}/file/var/cache/ui/visitor-test.html`, { headers: { cookie } });
      await page.body?.cancel();
      assertEquals(page.headers.get('content-type'), 'text/plain; charset=utf-8');
      assertStringIncludes(page.headers.get('content-security-policy') ?? '', 'sandbox');
    });

    await t.step('HEAD returns the GET headers without a body', async () => {
      const res = await fetch(`${baseUrl}/file/tmp/pixel.png`, {
        method: 'HEAD',
        headers: { cookie },
      });

      assertEquals(res.status, 200);
      assertEquals(res.headers.get('content-type'), 'image/png');
      assertEquals(res.headers.get('content-length'), PNG_BYTES.length.toString());
      assertEquals(res.headers.get('accept-ranges'), 'bytes');
      assertEquals(res.headers.get('etag') !== null, true);
      assertEquals((await res.arrayBuffer()).byteLength, 0);
    });

    await t.step('a file opened on its own runs nothing: page types are text, nothing is sniffed, all is sandboxed', async () => {
      const put = async (name: string, body: string, mimetype: string) => {
        assertEquals((await fetch(`${baseUrl}/file/tmp/${name}`, { method: 'PUT', headers: { cookie }, body })).status, 201);
        await vfs.update(ADMIN_ACCESS, `/tmp/${name}`, { attrs: { mimetype } });
      };
      const served = [
        ['p.html', '<script>1</script>', 'text/html', 'text/plain; charset=utf-8'],
        ['p.xml', '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"/>', 'application/xml', 'text/plain; charset=utf-8'],
        ['p.xhtml', '<html/>', 'Application/XHTML+XML; charset=utf-8', 'text/plain; charset=utf-8'],
        ['q.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>', 'image/svg+xml', 'image/svg+xml'],
        ['n.txt', 'a note', 'text/plain', 'text/plain'],
      ] as const;
      for (const [name, body, mimetype, sent] of served) {
        await put(name, body, mimetype);
        const res = await fetch(`${baseUrl}/file/tmp/${name}`, { headers: { cookie } });
        assertEquals(await res.text(), body, name);
        assertEquals(res.headers.get('content-type'), sent, name);
        assertEquals(res.headers.get('x-content-type-options'), 'nosniff', name);
        assertStringIncludes(res.headers.get('content-security-policy') ?? '', 'sandbox', name);
      }
      const png = await fetch(`${baseUrl}/file/tmp/pixel.png`, { headers: { cookie } });
      await png.body?.cancel();
      assertEquals(png.headers.get('content-type'), 'image/png');
      assertStringIncludes(png.headers.get('content-security-policy') ?? '', 'sandbox');
    });

    await t.step('a PDF is not sandboxed, so the browser shows it, and is never sniffed', async () => {
      assertEquals((await fetch(`${baseUrl}/file/tmp/d.pdf`, { method: 'PUT', headers: { cookie }, body: '%PDF-1.4\n' })).status, 201);
      await vfs.update(ADMIN_ACCESS, '/tmp/d.pdf', { attrs: { mimetype: 'application/pdf' } });
      const res = await fetch(`${baseUrl}/file/tmp/d.pdf`, { headers: { cookie } });
      await res.body?.cancel();
      assertEquals(res.headers.get('content-type'), 'application/pdf');
      assertEquals(res.headers.get('x-content-type-options'), 'nosniff');
      assertEquals(res.headers.get('content-security-policy'), null);
    });

    await t.step('GET with If-None-Match returns 304', async () => {
      const first = await fetch(`${baseUrl}/file/tmp/hello.txt`, { headers: { cookie } });
      await first.arrayBuffer();
      const etag = first.headers.get('etag')!;

      const second = await fetch(`${baseUrl}/file/tmp/hello.txt`, {
        headers: { cookie, 'if-none-match': etag },
      });
      assertEquals(second.status, 304);
      await second.body?.cancel();
    });

    await t.step('PUT overwrite updates size and sha256', async () => {
      const body = new TextEncoder().encode('v2');
      const res = await fetch(`${baseUrl}/file/tmp/hello.txt`, {
        method: 'PUT',
        headers: { cookie },
        body,
      });

      assertEquals(res.status, 201);
      const attrs = await res.json();
      assertEquals(attrs.size, 2);

      const back = await fetch(`${baseUrl}/file/tmp/hello.txt`, { headers: { cookie } });
      assertEquals(await back.text(), 'v2');
    });

    await t.step('a PUT that breaks off leaves a file as it was, and none it made itself', async () => {
      for (const path of ['/tmp/hello.txt', '/tmp/never.txt']) {
        const { hostname, port } = new URL(baseUrl);
        const conn = await Deno.connect({ hostname, port: Number(port) });
        const spooled = async () => (await vfs.exists(ADMIN_ACCESS, '/var/spool/uploads/0')) ? (await vfs.children(ADMIN_ACCESS, '/var/spool/uploads/0')).length : 0;
        const waitFor = async (check: () => Promise<boolean>) => {
          for (let i = 0; i < 100; i++) {
            if (await check()) return true;
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          return false;
        };
        const under = path === '/tmp/hello.txt' ? async () => await spooled() === 1 : () => vfs.exists(ADMIN_ACCESS, path);
        await conn.write(new TextEncoder().encode(`PUT /file${path} HTTP/1.1\r\nHost: ${hostname}:${port}\r\nCookie: ${cookie}\r\nContent-Length: 1000000\r\n\r\n`));
        await conn.write(new Uint8Array(64 * 1024));
        assertEquals(await waitFor(under), true, `the upload to ${path} is under way`);
        conn.close();
        assertEquals(await waitFor(async () => !await under()), true, `nothing is left of the upload to ${path}`);
      }

      const back = await fetch(`${baseUrl}/file/tmp/hello.txt`, { headers: { cookie } });
      assertEquals(await back.text(), 'v2');
      assertEquals((await vfs.get(ADMIN_ACCESS, '/tmp/hello.txt')).attrs.size, 2);
    });

    await t.step('while a body is put in the place of a file, the file is as it was', async () => {
      const content = async () => {
        const handle = await vfs.open(ADMIN_ACCESS, '/tmp/swapped.txt', { mode: 'r' });
        try {
          return new TextDecoder().decode(await handle.read(100));
        } finally {
          await handle.close();
        }
      };
      await (await fetch(`${baseUrl}/file/tmp/swapped.txt`, { method: 'PUT', headers: { cookie }, body: 'old text' })).body?.cancel();
      // The held body is read as it is put in place; the file is looked at before each read of it.
      const during: string[] = [];
      const open: typeof vfs.open = async (access, ref, opts) => {
        const handle = await vfs.open(access, ref, opts);
        if (typeof ref === 'string' && ref.startsWith('/var/spool/uploads/') && opts?.mode === 'r') {
          const read = handle.read.bind(handle);
          handle.read = async (size, signal) => {
            during.push(await content());
            return await read(size, signal);
          };
        }
        return handle;
      };
      const watched = new Proxy(vfs, {
        get: (target, name) => {
          const member = name === 'open' ? open : Reflect.get(target, name);
          return typeof member === 'function' ? member.bind(target) : member;
        },
      });
      const attrs = await storeBody({ vfs: watched } as unknown as HttpServerConfig, ADMIN_ACCESS, '/tmp/swapped.txt', new Response('new').body);
      assertEquals([during.length > 0, [...new Set(during)], await content(), attrs.size], [true, ['old text'], 'new', 3]);
    });

    await t.step('a file its writer may not read is replaced', async () => {
      await vfs.create(ADMIN_ACCESS, 'file', '/tmp', 'dropbox.txt', { attrs: { name: 'dropbox.txt' }, props: { mode: 0o622 } });
      const first = await fetch(`${baseUrl}/file/tmp/dropbox.txt`, { method: 'PUT', headers: { cookie }, body: 'an old line' });
      await first.body?.cancel();
      const config = { vfs } as unknown as HttpServerConfig;
      await storeBody(config, { uid: 4321, gid: 4321, gids: [] }, '/tmp/dropbox.txt', new Response('new').body);
      const handle = await vfs.open(ADMIN_ACCESS, '/tmp/dropbox.txt', { mode: 'r' });
      assertEquals(new TextDecoder().decode(await handle.read(100)), 'new');
      await handle.close();
    });

    await t.step('POST stores an upload under the name asked for', async () => {
      const res = await fetch(`${baseUrl}/file/tmp/?name=IMG_0001.jpg`, { method: 'POST', headers: { cookie }, body: 'first camera' });

      assertEquals(res.status, 201);
      const answer = await res.json();
      assertEquals(answer.path, '/tmp/IMG_0001.jpg');
      assertEquals(answer.renamed, false);
      assertEquals(answer.size, 'first camera'.length);
      assertEquals(res.headers.get('location'), '/file/tmp/IMG_0001.jpg');
    });

    await t.step('POST of a taken name stores a numbered file and keeps the first', async () => {
      const res = await fetch(`${baseUrl}/file/tmp?name=IMG_0001.jpg`, { method: 'POST', headers: { cookie }, body: 'second camera' });

      assertEquals(res.status, 201);
      const answer = await res.json();
      assertEquals(answer.path, '/tmp/IMG_0001 (2).jpg');
      assertEquals(answer.renamed, true);
      assertEquals(res.headers.get('location'), '/file/tmp/IMG_0001%20(2).jpg');

      assertEquals(await (await fetch(`${baseUrl}/file/tmp/IMG_0001.jpg`, { headers: { cookie } })).text(), 'first camera');
      assertEquals(await (await fetch(`${baseUrl}/file/tmp/IMG_0001%20(2).jpg`, { headers: { cookie } })).text(), 'second camera');
    });

    await t.step('concurrent POSTs of one name each get a file of their own', async () => {
      const bodies = ['one', 'two', 'three', 'four', 'five'];
      const answers = await Promise.all(
        bodies.map(async (body) => {
          const res = await fetch(`${baseUrl}/file/tmp/?name=same.txt`, { method: 'POST', headers: { cookie }, body });
          assertEquals(res.status, 201);
          return await res.json() as { path: string };
        }),
      );

      const paths = answers.map((a) => a.path);
      assertEquals(new Set(paths).size, bodies.length);
      const stored = await Promise.all(paths.map(async (p) => await (await fetch(`${baseUrl}/file${encodeURI(p)}`, { headers: { cookie } })).text()));
      assertEquals(stored.sort(), [...bodies].sort());
    });

    await t.step('POST without a name is 400, into a missing directory 404', async () => {
      for (const query of ['', '?name=', '?name=a/b.txt', '?name=..']) {
        const res = await fetch(`${baseUrl}/file/tmp/${query}`, { method: 'POST', headers: { cookie }, body: 'x' });
        await res.body?.cancel();
        assertEquals(res.status, 400, query);
      }

      const missing = await fetch(`${baseUrl}/file/no/such/dir/?name=file.txt`, { method: 'POST', headers: { cookie }, body: 'x' });
      await missing.body?.cancel();
      assertEquals(missing.status, 404);
    });

    // Range support is what lets <video> seek: without it the browser has to buffer the
    // whole transcode before a scrub works.
    await t.step('GET advertises Accept-Ranges and serves a closed range as 206', async () => {
      const body = new TextEncoder().encode('0123456789abcdef');
      await (await fetch(`${baseUrl}/file/tmp/ranged.bin`, { method: 'PUT', headers: { cookie }, body })).json();

      const full = await fetch(`${baseUrl}/file/tmp/ranged.bin`, { headers: { cookie } });
      assertEquals(full.status, 200);
      assertEquals(full.headers.get('accept-ranges'), 'bytes');
      assertEquals(full.headers.get('content-length'), '16');
      assertEquals(await full.text(), '0123456789abcdef');

      const res = await fetch(`${baseUrl}/file/tmp/ranged.bin`, {
        headers: { cookie, range: 'bytes=4-9' },
      });
      assertEquals(res.status, 206);
      assertEquals(res.headers.get('content-range'), 'bytes 4-9/16');
      assertEquals(res.headers.get('content-length'), '6');
      assertEquals(await res.text(), '456789');
    });

    await t.step('open-ended and suffix ranges resolve against the size', async () => {
      const openEnded = await fetch(`${baseUrl}/file/tmp/ranged.bin`, {
        headers: { cookie, range: 'bytes=10-' },
      });
      assertEquals(openEnded.status, 206);
      assertEquals(openEnded.headers.get('content-range'), 'bytes 10-15/16');
      assertEquals(await openEnded.text(), 'abcdef');

      const suffix = await fetch(`${baseUrl}/file/tmp/ranged.bin`, {
        headers: { cookie, range: 'bytes=-4' },
      });
      assertEquals(suffix.status, 206);
      assertEquals(suffix.headers.get('content-range'), 'bytes 12-15/16');
      assertEquals(await suffix.text(), 'cdef');

      // An end past the last byte is clamped, not rejected
      const clamped = await fetch(`${baseUrl}/file/tmp/ranged.bin`, {
        headers: { cookie, range: 'bytes=14-999' },
      });
      assertEquals(clamped.status, 206);
      assertEquals(clamped.headers.get('content-range'), 'bytes 14-15/16');
      assertEquals(await clamped.text(), 'ef');
    });

    await t.step('HEAD with a range returns partial GET headers without a body', async () => {
      const res = await fetch(`${baseUrl}/file/tmp/ranged.bin`, {
        method: 'HEAD',
        headers: { cookie, range: 'bytes=4-9' },
      });

      assertEquals(res.status, 206);
      assertEquals(res.headers.get('content-range'), 'bytes 4-9/16');
      assertEquals(res.headers.get('content-length'), '6');
      assertEquals((await res.arrayBuffer()).byteLength, 0);
    });

    await t.step('a start past the end is 416, an unparseable range is ignored', async () => {
      const past = await fetch(`${baseUrl}/file/tmp/ranged.bin`, {
        headers: { cookie, range: 'bytes=16-20' },
      });
      assertEquals(past.status, 416);
      assertEquals(past.headers.get('content-range'), 'bytes */16');
      await past.body?.cancel();

      // Multi-range and other units fall through to a plain 200 rather than failing
      for (const range of ['bytes=0-1,4-5', 'items=0-1', 'bytes=abc']) {
        const res = await fetch(`${baseUrl}/file/tmp/ranged.bin`, { headers: { cookie, range } });
        assertEquals(res.status, 200, range);
        assertEquals(await res.text(), '0123456789abcdef', range);
      }
    });

    await t.step('If-None-Match still wins over Range', async () => {
      const first = await fetch(`${baseUrl}/file/tmp/ranged.bin`, { headers: { cookie } });
      await first.arrayBuffer();
      const etag = first.headers.get('etag')!;

      const res = await fetch(`${baseUrl}/file/tmp/ranged.bin`, {
        headers: { cookie, 'if-none-match': etag, range: 'bytes=0-3' },
      });
      assertEquals(res.status, 304);
      await res.body?.cancel();
    });

    /**
     * A rendition (anything carrying `sourceId`) is regenerable and lives at a stable URL,
     * so it gets a freshness lifetime. An original does not: it is the thing being kept,
     * and a wrong lifetime there cannot be fixed by regenerating.
     */
    await t.step('a rendition is cacheable, an original is not', async () => {
      await fetch(`${baseUrl}/file/tmp/rendition.txt`, {
        method: 'PUT',
        headers: { cookie },
        body: new TextEncoder().encode('a derivative\n'),
      });
      await vfs.update(ADMIN_ACCESS, '/tmp/rendition.txt', { attrs: { sourceId: 'some-node-id' } });

      const rendition = await fetch(`${baseUrl}/file/tmp/rendition.txt`, { headers: { cookie } });
      await rendition.body?.cancel();
      assertEquals(rendition.headers.get('cache-control'), 'private, max-age=3600, stale-while-revalidate=86400');

      const original = await fetch(`${baseUrl}/file/tmp/hello.txt`, { headers: { cookie } });
      await original.body?.cancel();
      assertEquals(original.headers.get('cache-control'), null);
    });

    await t.step('a file named by its content is cached for good', async () => {
      await fetch(`${baseUrl}/file/tmp/0123abcd.js`, { method: 'PUT', headers: { cookie }, body: new TextEncoder().encode('export {};\n') });
      await vfs.update(ADMIN_ACCESS, '/tmp/0123abcd.js', { attrs: { immutable: true } });
      const res = await fetch(`${baseUrl}/file/tmp/0123abcd.js`, { headers: { cookie } });
      await res.body?.cancel();
      assertEquals(res.headers.get('cache-control'), 'private, max-age=31536000, immutable');
    });

    /**
     * A 304 that carries no Cache-Control leaves the entry stale the instant it lands, so
     * the next request revalidates again and the lifetime never applies to the requests it
     * exists for. The ETag has to come back too, or the browser has nothing to store.
     */
    await t.step('a 304 still carries the caching headers', async () => {
      const first = await fetch(`${baseUrl}/file/tmp/rendition.txt`, { headers: { cookie } });
      await first.body?.cancel();
      const etag = first.headers.get('etag');

      const revalidated = await fetch(`${baseUrl}/file/tmp/rendition.txt`, {
        headers: { cookie, 'if-none-match': etag ?? '' },
      });
      await revalidated.body?.cancel();

      assertEquals(revalidated.status, 304);
      assertEquals(revalidated.headers.get('etag'), etag);
      assertEquals(revalidated.headers.get('cache-control'), 'private, max-age=3600, stale-while-revalidate=86400');
    });

    /**
     * A rendition of exactly 0 bytes is a converter that produced nothing, and `file-sync`
     * recording that faithfully makes the node self-consistent — so nothing else flags it.
     * Served as a 200 it is worse than a 404: the UI's fallback chain only steps down a level
     * on a 404, so an empty `application/octet-stream` gets mounted over the poster and the
     * browser reports a decode error instead.
     *
     * An empty ORIGINAL is not the same thing — someone may upload a 0-byte file, and that
     * is the file, so it keeps its honest 200.
     */
    await t.step('an empty rendition is 404, an empty original is 200', async () => {
      for (const name of ['empty-rendition.bin', 'empty-original.bin']) {
        const put = await fetch(`${baseUrl}/file/tmp/${name}`, {
          method: 'PUT',
          headers: { cookie },
          body: new Uint8Array(0),
        });
        await put.body?.cancel();
      }
      await vfs.update(ADMIN_ACCESS, '/tmp/empty-rendition.bin', { attrs: { sourceId: 'some-node-id' } });

      const attrs = (await vfs.get(ADMIN_ACCESS, '/tmp/empty-rendition.bin')).attrs as { size: number };
      assertEquals(attrs.size, 0, 'the node must really be 0 bytes for this to test anything');

      const rendition = await fetch(`${baseUrl}/file/tmp/empty-rendition.bin`, { headers: { cookie } });
      await rendition.body?.cancel();
      assertEquals(rendition.status, 404);

      const original = await fetch(`${baseUrl}/file/tmp/empty-original.bin`, { headers: { cookie } });
      await original.body?.cancel();
      assertEquals(original.status, 200);
      assertEquals(original.headers.get('content-length'), '0');
    });

    /**
     * The absent check runs before the conditional, so a browser that cached the bad 200
     * cannot revalidate its way back to it. Answering `if-none-match` first would hand it a
     * 304 forever — the empty body would outlive the backfill that fixes the rendition.
     */
    await t.step('an empty rendition 404s a revalidation rather than answering 304', async () => {
      const emptySha = await sha256Hex(new Uint8Array(0));
      const res = await fetch(`${baseUrl}/file/tmp/empty-rendition.bin`, {
        headers: { cookie, 'if-none-match': `"${emptySha}"` },
      });
      await res.body?.cancel();
      assertEquals(res.status, 404);
    });

    await t.step("a file's `shown` picture stands in for its renditions, unless the original is asked for", async () => {
      const put = async (path: string, body: string) => {
        const res = await fetch(`${baseUrl}/file${path}`, { method: 'PUT', headers: { cookie }, body: new TextEncoder().encode(body) });
        await res.body?.cancel();
      };
      const get = async (path: string) => {
        const res = await fetch(`${baseUrl}/file${path}`, { headers: { cookie } });
        return res.ok ? await res.text() : res.status;
      };
      await put('/tmp/print.png', 'the original');
      const file = await vfs.get(ADMIN_ACCESS, '/tmp/print.png');
      await vfs.ensure(ADMIN_ACCESS, 'directory', '/tmp/print.png', 'thumbnails');
      for (const name of ['grid.webp', 'thumb.webp']) {
        await put(`/tmp/print.png/thumbnails/${name}`, `original ${name}`);
        await vfs.update(ADMIN_ACCESS, `/tmp/print.png/thumbnails/${name}`, { attrs: { sourceId: file.id } });
      }
      await vfs.ensure(ADMIN_ACCESS, 'directory', '/tmp/print.png', 'versions');
      await put('/tmp/print.png/versions/restored-1.png', 'the copy');
      const copy = await vfs.update(ADMIN_ACCESS, '/tmp/print.png/versions/restored-1.png', { attrs: { sourceId: file.id } });
      await vfs.ensure(ADMIN_ACCESS, 'directory', '/tmp/print.png/versions/restored-1.png', 'thumbnails');
      await put('/tmp/print.png/versions/restored-1.png/thumbnails/grid.webp', 'copy grid.webp');
      await vfs.update(ADMIN_ACCESS, '/tmp/print.png/versions/restored-1.png/thumbnails/grid.webp', { attrs: { sourceId: copy.id } });

      assertEquals(await get('/tmp/print.png/thumbnails/grid.webp'), 'original grid.webp');
      await vfs.update(ADMIN_ACCESS, '/tmp/print.png', { attrs: { shown: 'versions/restored-1.png' } });
      assertEquals(await get('/tmp/print.png/thumbnails/grid.webp'), 'copy grid.webp');
      assertEquals(await get('/tmp/print.png/thumbnails/grid.webp?original'), 'original grid.webp');
      assertEquals(await get('/tmp/print.png/thumbnails/thumb.webp'), 'original thumb.webp', "a size the copy lacks is the file's own");
      assertEquals(await get('/tmp/print.png'), 'the original', 'the file itself is its own bytes');

      await vfs.update(ADMIN_ACCESS, '/tmp/print.png', { attrs: { shown: '../hello.txt' } });
      assertEquals(await get('/tmp/print.png/thumbnails/grid.webp'), 'original grid.webp', 'only a picture under the file is shown');
      await vfs.update(ADMIN_ACCESS, '/tmp/print.png', { attrs: { shown: 'versions/restored-2.png' } });
      assertEquals(await get('/tmp/print.png/thumbnails/grid.webp'), 'original grid.webp', 'a copy since deleted shows the file');
    });

    await t.step('GET of missing file returns 404', async () => {
      const res = await fetch(`${baseUrl}/file/tmp/does-not-exist.txt`, { headers: { cookie } });
      assertEquals(res.status, 404);
      await res.body?.cancel();
    });

    await t.step('PUT into missing parent returns 404', async () => {
      const res = await fetch(`${baseUrl}/file/no/such/dir/file.txt`, {
        method: 'PUT',
        headers: { cookie },
        body: 'x',
      });
      assertEquals(res.status, 404);
      await res.body?.cancel();
    });

    await t.step('guest PUT into admin-only directory returns 403', async () => {
      const { cookie: guestCookie } = await harness.createHttpSession({
        uid: GUEST_UID,
        gid: GUEST_GID,
        gids: [GUEST_GID],
      });

      // /home is admin-owned 0o755 — guests cannot create files there
      const res = await fetch(`${baseUrl}/file/home/intruder.txt`, {
        method: 'PUT',
        headers: { cookie: guestCookie },
        body: 'nope',
      });
      assertEquals(res.status, 403);
      await res.body?.cancel();
    });

    await t.step('a request without a cookie stores nothing, not even in the guest home', async () => {
      // The guest owns its home, as the boot's auth script creates it
      const client = await harness.createShellClient();
      await client.exec(`user-exists guest || user-create guest --uid ${GUEST_UID}`);

      const post = await fetch(`${baseUrl}/file/home/guest/?name=anon.txt`, { method: 'POST', body: 'x' });
      assertEquals(post.status, 403);
      await post.body?.cancel();

      const put = await fetch(`${baseUrl}/file/tmp/anon.txt`, { method: 'PUT', body: 'x' });
      assertEquals(put.status, 403);
      await put.body?.cancel();

      assertEquals(await vfs.exists(ADMIN_ACCESS, '/home/guest/anon.txt'), false);
      assertEquals(await vfs.exists(ADMIN_ACCESS, '/tmp/anon.txt'), false);
    });

    await t.step('request without cookie is served as a guest, without minting a session', async () => {
      // Visitors are asked to sign in here, so the guest is refused `/file`.
      const res = await fetch(`${baseUrl}/file/tmp/hello.txt`);
      assertEquals(res.status, 401);
      await res.arrayBuffer();

      // An asset fetch only needs to know who is asking, and without a cookie
      // the answer is "a guest" either way. The cookie comes from the SPA
      // document instead.
      assertEquals(res.headers.get('set-cookie'), null);
    });
  } finally {
    await harness.stop();
  }
});
