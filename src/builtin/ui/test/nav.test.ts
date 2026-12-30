import { assertEquals } from '@std/assert';
import { type NamedLayer, resolveNav, withoutAppEntries } from '@ui/nav';

const sections = [{ id: 'main', order: 10 }, { id: 'browse', label: 'Browse', order: 20 }];

const ui: NamedLayer = {
  source: 'ui',
  layer: {
    sections,
    sidebar: [
      { id: 'ui.home', section: 'main', label: 'Home', icon: 'home', to: '/', order: 10 },
      { id: 'ui.albums', section: 'browse', label: 'Albums', icon: 'photo', to: '/albums', order: 10 },
      { id: 'ui.system', section: 'browse', label: 'System', icon: 'dashboard', to: '/system', order: 90, admin: true },
    ],
    topbar: [
      { id: 'ui.create', title: 'Create', icon: 'plus', order: 20 },
      { id: 'ui.create.album', parent: 'ui.create', title: 'Album', icon: 'photo', order: 10, action: { dialog: '/albums/new' } },
      { id: 'ui.chat', title: 'Chat', icon: 'message-circle', action: { drawer: '/chat' }, order: 10 },
    ],
  },
};

const device: NamedLayer = {
  source: 'device',
  layer: {
    sidebar: [{ id: 'archive.devices', section: 'browse', label: 'Devices', icon: 'device-camera-phone', to: '/devices', order: 20 }],
    topbar: [{ id: 'archive.create-device', parent: 'ui.create', title: 'Device', icon: 'device-camera-phone', order: 20, action: { navigate: '/devices?new' } }],
  },
};

const user = { admin: false, guest: false };
const admin = { admin: true, guest: false };
const guest = { admin: false, guest: true };
const ids = (nav: ReturnType<typeof resolveNav>) => nav.sections.map((s) => [s.id, s.items.map((i) => i.id)]);

Deno.test('ui-nav: modules contribute entries, ordered by order then arrival', () => {
  const nav = resolveNav([ui, device], [], admin);
  assertEquals(ids(nav), [['main', ['ui.home']], ['browse', ['ui.albums', 'archive.devices', 'ui.system']]]);
  assertEquals(nav.topbar.map((e) => e.id), ['ui.chat', 'ui.create']);
  assertEquals(nav.topbar[1].menu?.map((e) => e.id), ['ui.create.album', 'archive.create-device']);
  assertEquals(nav.warnings, []);
});

Deno.test('ui-nav: fragment order does not depend on the listing', () => {
  assertEquals(resolveNav([device, ui], [], admin), resolveNav([ui, device], [], admin));
});

Deno.test('ui-nav: administrator-only entries', () => {
  assertEquals(ids(resolveNav([ui], [], user)), [['main', ['ui.home']], ['browse', ['ui.albums']]]);
});

Deno.test("ui-nav: the guest gets no signed-in entries, and a withheld dropdown's rows go quietly with it", () => {
  const own: NamedLayer = {
    source: 'own',
    layer: {
      sidebar: [{ id: 'own.favourites', section: 'main', label: 'Favourites', icon: 'heart', to: '/favourites', order: 20, signedIn: true }],
      panels: [{ id: 'own.tasks', slot: 'stats.sections', label: 'Tasks', route: '/tasks', signedIn: true }],
    },
  };
  const signedInCreate: NamedLayer = { source: '/etc/ui/nav.json', layer: { topbar: [{ id: 'ui.create', signedIn: true }] } };

  const nav = resolveNav([ui, device, own], [signedInCreate], guest);
  assertEquals(ids(nav), [['main', ['ui.home']], ['browse', ['ui.albums', 'archive.devices']]]);
  assertEquals(nav.topbar.map((e) => e.id), ['ui.chat']);
  assertEquals(nav.panels, []);
  assertEquals(nav.warnings, []);

  const signedIn = resolveNav([ui, device, own], [signedInCreate], user);
  assertEquals(ids(signedIn), [['main', ['ui.home', 'own.favourites']], ['browse', ['ui.albums', 'archive.devices']]]);
  assertEquals(signedIn.topbar.map((e) => e.id), ['ui.chat', 'ui.create']);
  assertEquals(signedIn.panels.map((panel) => panel.id), ['own.tasks']);
});

Deno.test('ui-nav: what writes is left out for the guest and for a sign-in shown as a group, with its rows', () => {
  const writes: NamedLayer = {
    source: '/etc/ui/nav.json',
    layer: { topbar: [{ id: 'ui.create', writes: true }, { id: 'ui.chat', writes: true }] },
  };
  const panels: NamedLayer = { source: 'own', layer: { panels: [{ id: 'own.upload', slot: 'home.start', label: 'Upload', route: '/start/upload', writes: true }] } };

  for (const reader of [guest, { ...user, shownAs: true }]) {
    const nav = resolveNav([ui, device, panels], [writes], reader);
    assertEquals(nav.topbar, []);
    assertEquals(nav.panels, []);
    assertEquals(nav.warnings, []);
  }
  const signedIn = resolveNav([ui, device, panels], [writes], user);
  assertEquals(signedIn.topbar.map((e) => e.id), ['ui.chat', 'ui.create']);
  assertEquals(signedIn.panels.map((panel) => panel.id), ['own.upload']);
});

Deno.test('ui-nav: an overlay changes fields, adds entries and hides them; the user comes last', () => {
  const site: NamedLayer = {
    source: '/etc/ui/nav.json',
    layer: {
      sidebar: [{ id: 'ui.albums', label: 'Photo albums' }, { id: 'site.wiki', section: 'main', label: 'Wiki', icon: 'book', to: '/docs', order: 20 }],
      hide: ['archive.devices'],
    },
  };
  const mine: NamedLayer = { source: '/home/anna/.ui/nav.json', layer: { sidebar: [{ id: 'ui.albums', label: 'Album', order: 50 }] } };
  const nav = resolveNav([ui, device], [site, mine], user);
  assertEquals(ids(nav), [['main', ['ui.home', 'site.wiki']], ['browse', ['ui.albums']]]);
  const albums = nav.sections[1].items[0];
  assertEquals([albums.label, albums.icon, albums.to], ['Album', 'photo', '/albums']);
});

Deno.test("ui-nav: one module may not take another one's id", () => {
  const thief: NamedLayer = { source: 'zzz', layer: { sidebar: [{ id: 'ui.home', label: 'Mine' }] } };
  const nav = resolveNav([ui, thief], [], user);
  assertEquals(nav.sections[0].items[0].label, 'Home');
  assertEquals(nav.warnings, ['zzz: ui.home is already given by ui']);
});

Deno.test('ui-nav: incomplete and misplaced entries are left out with a warning', () => {
  const broken: NamedLayer = {
    source: 'broken',
    layer: {
      sidebar: [{ id: 'b.nolabel', section: 'main', icon: 'x', to: '/x' }, { id: 'b.nosection', section: 'nowhere', label: 'X', icon: 'x', to: '/x' }],
      topbar: [{ id: 'b.orphan', parent: 'b.none', title: 'X', icon: 'x', action: { navigate: '/' } }, { id: 'b.bad', title: 'X', icon: 'x', action: {} as never }],
    },
  };
  const nav = resolveNav([ui, broken], [], user);
  assertEquals(nav.warnings.sort(), [
    'b.bad: action is none of navigate, dialog, drawer, fullscreen or run',
    'b.nolabel: no label',
    'b.nosection: no section nowhere',
    'b.orphan: no top-bar entry b.none',
  ]);
});

Deno.test('ui-nav: hiding every row of a dropdown hides the dropdown; an empty section stays, empty', () => {
  const nav = resolveNav([ui], [{ source: 'o', layer: { hide: ['ui.create.album', 'ui.albums'] } }], user);
  assertEquals(nav.topbar.map((e) => e.id), ['ui.chat']);
  assertEquals(ids(nav), [['main', ['ui.home']], ['browse', []]]);
  assertEquals(nav.warnings, []);
});

Deno.test('ui-nav: an overlay moves a page to the top bar, beside the search box or into a dropdown', () => {
  const mine: NamedLayer = {
    source: '/home/anna/.ui/nav.json',
    layer: {
      sidebar: [
        { id: 'ui.albums', place: 'topbar', order: 15 },
        { id: 'archive.devices', place: 'search' },
        { id: 'ui.home', parent: 'ui.create', order: 5 },
      ],
    },
  };
  const nav = resolveNav([ui, device], [mine], user);
  assertEquals(ids(nav), [['main', []], ['browse', []]]);
  assertEquals(nav.topbar.map((e) => [e.list, e.id, e.title, e.action ?? e.menu?.map((row) => [row.list, row.id, row.action]), e.place]), [
    ['topbar', 'ui.chat', 'Chat', { drawer: '/chat' }, undefined],
    ['sidebar', 'ui.albums', 'Albums', { navigate: '/albums' }, undefined],
    // Devices keeps its order, 20, and comes before the Create menu's 20: the sidebar's arrive first.
    ['sidebar', 'archive.devices', 'Devices', { navigate: '/devices' }, 'search'],
    ['topbar', 'ui.create', 'Create', [['sidebar', 'ui.home', { navigate: '/' }], ['topbar', 'ui.create.album', { dialog: '/albums/new' }], [
      'topbar',
      'archive.create-device',
      { navigate: '/devices?new' },
    ]], undefined],
  ]);
  assertEquals(nav.warnings, []);
});

Deno.test('ui-nav: an overlay moves a top-bar entry that opens a route to a section, and takes it out of a dropdown with null', () => {
  const mine: NamedLayer = {
    source: '/home/anna/.ui/nav.json',
    layer: {
      topbar: [
        { id: 'ui.chat', place: 'sidebar', section: 'main', order: 20 },
        { id: 'archive.create-device', parent: null, place: 'sidebar', section: 'browse', order: 5 },
      ],
    },
  };
  const nav = resolveNav([ui, device], [mine], user);
  assertEquals(ids(nav), [['main', ['ui.home', 'ui.chat']], ['browse', ['archive.create-device', 'ui.albums', 'archive.devices']]]);
  const [chat, create] = [nav.sections[0].items[1], nav.sections[1].items[0]];
  assertEquals([chat.list, chat.label, chat.to, chat.action], ['topbar', 'Chat', '/chat', { drawer: '/chat' }]);
  // A page opened as the page needs no action of its own: the link's route is it.
  assertEquals([create.label, create.to, create.action], ['Device', '/devices?new', undefined]);
  assertEquals(nav.topbar.map((e) => e.id), ['ui.create']);
  assertEquals(nav.warnings, []);
});

Deno.test('ui-nav: a dropdown, a command, or an entry with no known section stays in the top bar with a warning', () => {
  const layer: NamedLayer = {
    source: 'm',
    layer: { topbar: [{ id: 'm.random', title: 'Random', icon: 'x', action: { run: 'thing-random', navigate: '/things/{path}' } }] },
  };
  const mine: NamedLayer = {
    source: '/home/anna/.ui/nav.json',
    layer: {
      topbar: [
        { id: 'ui.create', place: 'sidebar', section: 'main' },
        { id: 'm.random', place: 'sidebar', section: 'main' },
        { id: 'ui.chat', place: 'sidebar', section: 'nowhere' },
      ],
    },
  };
  const nav = resolveNav([ui, layer], [mine], user);
  assertEquals(ids(nav), [['main', ['ui.home']], ['browse', ['ui.albums']]]);
  assertEquals(nav.topbar.map((e) => e.id), ['ui.chat', 'ui.create', 'm.random']);
  assertEquals(nav.warnings, [
    'm.random: only an entry that opens a route goes in the sidebar',
    'ui.create: only an entry that opens a route goes in the sidebar',
    'ui.chat: no section nowhere',
  ]);
});

Deno.test('ui-nav: an entry opens a route as the page, in the dialog, in the drawer or full screen', () => {
  const layer: NamedLayer = {
    source: 'm',
    layer: {
      topbar: [
        { id: 'm.chat', title: 'Chat', icon: 'message-circle', action: { drawer: '/chat' } },
        { id: 'ui.create', title: 'Create', icon: 'plus' },
        { id: 'm.create', parent: 'ui.create', title: 'Thing', icon: 'plus', action: { dialog: '/things/new' } },
        { id: 'm.show', title: 'Slides', icon: 'presentation', action: { fullscreen: '/slides' } },
      ],
    },
  };
  const nav = resolveNav([layer], [], user);
  assertEquals(nav.warnings, []);
  assertEquals(nav.topbar.map((entry) => [entry.id, entry.action ?? entry.menu?.map((row) => row.action)]), [
    ['m.chat', { drawer: '/chat' }],
    ['ui.create', [{ dialog: '/things/new' }]],
    ['m.show', { fullscreen: '/slides' }],
  ]);
});

Deno.test("ui-nav: a key belongs to the first entry to name it; a malformed one, the shell's own, or one on a dropdown is dropped with a warning", () => {
  const layer: NamedLayer = {
    source: 'm',
    layer: {
      topbar: [
        { id: 'ui.create', title: 'Create', icon: 'plus', shortcut: 'alt+D' },
        { id: 'm.create', parent: 'ui.create', title: 'Thing', icon: 'plus', action: { dialog: '/things/new' }, shortcut: 'alt+C' },
        { id: 'm.random', title: 'Random', icon: 'arrows-shuffle', action: { run: 'thing-random' }, shortcut: 'alt+R', order: 10 },
        { id: 'm.again', title: 'Again', icon: 'x', action: { navigate: '/' }, shortcut: 'R+Alt', order: 20 },
        { id: 'm.odd', title: 'Odd', icon: 'x', action: { navigate: '/' }, shortcut: 'alt+shift' },
        { id: 'm.terminal', title: 'Terminal', icon: 'x', action: { navigate: '/' }, shortcut: 'alt+t' },
      ],
    },
  };
  const keys = (nav: ReturnType<typeof resolveNav>) => nav.topbar.flatMap((entry) => [entry, ...(entry.menu ?? [])]).map((entry) => [entry.id, entry.shortcut]);

  const nav = resolveNav([layer], [], user);
  assertEquals(keys(nav), [['m.random', 'alt+R'], ['m.again', undefined], ['ui.create', undefined], ['m.create', 'alt+C'], ['m.odd', undefined], ['m.terminal', undefined]]);
  assertEquals(nav.warnings, [
    "m.again: shortcut R+Alt is already m.random's",
    'ui.create: a dropdown has no shortcut, its rows may',
    'm.odd: shortcut "alt+shift" is not modifiers and one key joined by +',
    "m.terminal: shortcut alt+t is already the shell's",
  ]);

  // An overlay's null takes a key away, and the next entry to name it gets it.
  const freed = resolveNav([layer], [{ source: 'o', layer: { topbar: [{ id: 'm.random', shortcut: null }] } }], user);
  assertEquals(keys(freed).slice(0, 2), [['m.random', undefined], ['m.again', 'R+Alt']]);
});

Deno.test('ui-nav: a sidebar page takes a key before the top bar, under the same rules', () => {
  const layer: NamedLayer = {
    source: 'm',
    layer: {
      sections,
      sidebar: [
        { id: 'm.people', section: 'browse', label: 'People', icon: 'users', to: '/people', shortcut: 'alt+P', order: 10 },
        { id: 'm.places', section: 'browse', label: 'Places', icon: 'map-pin', to: '/places', shortcut: 'alt+p', order: 20 },
        { id: 'm.shell', section: 'browse', label: 'Shell', icon: 'x', to: '/shell', shortcut: 'mod+K', order: 30 },
        { id: 'm.home', section: 'main', label: 'Home', icon: 'home', to: '/' },
      ],
      topbar: [{ id: 'm.pick', title: 'Pick', icon: 'x', action: { navigate: '/' }, shortcut: 'P+alt' }],
    },
  };
  const nav = resolveNav([layer], [], user);
  assertEquals(nav.sections.flatMap((section) => section.items).map((link) => [link.id, link.shortcut]), [
    ['m.home', undefined],
    ['m.people', 'alt+P'],
    ['m.places', undefined],
    ['m.shell', undefined],
  ]);
  assertEquals(nav.topbar.map((entry) => entry.shortcut), [undefined]);
  assertEquals(nav.warnings, [
    "m.places: shortcut alt+p is already m.people's",
    "m.shell: shortcut mod+K is already the shell's",
    "m.pick: shortcut P+alt is already m.people's",
  ]);
});

Deno.test("ui-nav: a key is the shell's, or another entry's, in any spelling that answers to the same press", () => {
  const taken = (shortcuts: string[]) => {
    const layer = { topbar: shortcuts.map((shortcut, index) => ({ id: `m.${index}`, title: 'X', icon: 'x', action: { navigate: '/' }, shortcut })) };
    return resolveNav([{ source: 'm', layer }], [], user).topbar.map((entry) => entry.shortcut);
  };
  for (const shortcut of ['ctrl+K', 'meta+k', 'K + Mod', 'mod+KeyK', 'ctrl+meta+K', 'mod+ctrl+K', '?', 'shift+?', 'alt+KeyT', 'arrowleft+alt']) {
    assertEquals(taken([shortcut]), [undefined], shortcut);
  }
  for (const shortcut of ['mod+shift+K', 'alt+K', 'ctrl+alt+T', 'alt+shift+T', 'K']) assertEquals(taken([shortcut]), [shortcut], shortcut);
  assertEquals(taken(['ctrl+J', 'mod+J', 'meta+J']), ['ctrl+J', undefined, 'meta+J']);
  assertEquals(taken(['alt+esc', 'alt+Escape', 'alt+/', 'alt+slash']), ['alt+esc', undefined, 'alt+/', undefined]);
});

Deno.test('ui-nav: a color that is no palette is dropped with a warning, the entry kept', () => {
  const topbar = [
    { id: 'm.good', title: 'Good', icon: 'x', action: { navigate: '/' }, color: 'grape' },
    { id: 'm.bad', title: 'Bad', icon: 'x', action: { navigate: '/' }, color: 'purple' },
    { id: 'm.odd', title: 'Odd', icon: 'x', action: { navigate: '/' }, color: 7 as never },
  ];
  const nav = resolveNav([{ source: 'm', layer: { topbar } }], [], user);
  assertEquals(nav.topbar.map((entry) => entry.color), ['grape', undefined, undefined]);
  assertEquals(nav.warnings.map((warning) => warning.split(' is none of ')[0]), ['m.bad: color "purple"', 'm.odd: color 7']);
});

Deno.test('ui-nav: a section kept from the reader takes its entries with it, quietly', () => {
  const moved: NamedLayer = {
    source: 'm',
    layer: { topbar: [{ id: 'm.moved', title: 'Moved', icon: 'x', action: { navigate: '/moved' }, place: 'sidebar', section: 'browse' }] },
  };
  const overlay = (fields: Record<string, unknown>): NamedLayer => ({ source: '/etc/ui/nav.json', layer: { sections: [{ id: 'browse', ...fields }] } });
  const forAdmins = resolveNav([ui, moved], [overlay({ admin: true })], user);
  assertEquals(ids(forAdmins), [['main', ['ui.home']]]);
  assertEquals(forAdmins.topbar.some((entry) => entry.id === 'm.moved'), false);
  assertEquals(forAdmins.warnings, []);
  assertEquals(resolveNav([ui, moved], [overlay({ signedIn: true })], guest).warnings, []);
  assertEquals(ids(resolveNav([ui, moved], [overlay({ admin: true })], admin))[1][0], 'browse');
});

Deno.test('ui-nav: a file that is not a navigation object is a warning', () => {
  const nav = resolveNav([ui, { source: 'odd', layer: [] as never }, { source: 'odd2', layer: { sidebar: 'x' as never } }], [], user);
  assertEquals(nav.warnings, ['odd: not a navigation object', 'odd2: sidebar is not a list']);
});

Deno.test('ui-nav: panels put a module route in a shell page, by slot and order', () => {
  const archive: NamedLayer = {
    source: 'archive',
    layer: {
      panels: [
        { id: 'archive.life-events', slot: 'stats.sections', label: 'Events', route: '/stats/life-events', order: 20 },
        { id: 'archive.duplicates', slot: 'nodes.tools', label: 'Duplicates', icon: 'copy', route: '/duplicates?path={path}' },
        { id: 'archive.half', slot: 'nodes.tools', label: 'No route' },
      ],
    },
  };
  const ems: NamedLayer = { source: 'ems', layer: { panels: [{ id: 'ems.status', slot: 'stats.sections', label: 'Media service', route: '/ems', order: 10 }] } };
  const nav = resolveNav([archive, ems], [{ source: '/etc/ui/nav.json', layer: { hide: ['archive.duplicates'] } }], admin);
  assertEquals(nav.panels.map((panel) => panel.id), ['ems.status', 'archive.life-events']);
  assertEquals(nav.warnings, ['archive.half: no route']);
});

Deno.test('ui-nav: a panel keeps its when, an overlay may take it away, and one that is not { has, live, driver } is left out', () => {
  const archive: NamedLayer = {
    source: 'archive',
    layer: {
      panels: [
        { id: 'archive.trips', slot: 'device.tabs', label: 'Trips', route: '/trips?device={path}', when: { has: 'track' } },
        { id: 'archive.watch', slot: 'device.tabs', label: 'Watch', route: '/watch?device={path}', when: { has: 'stream', live: true } },
        { id: 'archive.screen', slot: 'device.tabs', label: 'Screen', route: '/screen?device={path}', when: { driver: 'browser' } },
        { id: 'archive.odd', slot: 'device.tabs', label: 'Odd', route: '/odd', when: { kind: 'track' } as never },
        { id: 'archive.list', slot: 'device.tabs', label: 'List', route: '/list', when: 'track' as never },
        { id: 'archive.maybe', slot: 'device.tabs', label: 'Maybe', route: '/maybe', when: { has: 'stream', live: 'yes' } as never },
      ],
    },
  };
  assertEquals(resolveNav([archive], [], user).panels.map((panel) => [panel.id, panel.when]), [
    ['archive.trips', { has: 'track' }],
    ['archive.watch', { has: 'stream', live: true }],
    ['archive.screen', { driver: 'browser' }],
  ]);
  const refused = (id: string) => `${id}: when is not { has: <node type>, live: <true or false>, driver: <driver> }`;
  assertEquals(resolveNav([archive], [], user).warnings, [refused('archive.odd'), refused('archive.list'), refused('archive.maybe')]);
  const everywhere = resolveNav([archive], [{ source: '/etc/ui/nav.json', layer: { panels: [{ id: 'archive.trips', when: null }] } }], user);
  assertEquals(everywhere.panels.find((panel) => panel.id === 'archive.trips')?.when, undefined);
});

Deno.test('ui-nav: a panel keeps its count and choices, and one where either is not text is left out', () => {
  const tab = { slot: 'devices.tabs', label: 'Found', route: '/found' };
  const devices: NamedLayer = {
    source: 'devices',
    layer: {
      panels: [
        { id: 'devices.found', ...tab, count: 'devices-found', choices: '/found-choices' },
        { id: 'devices.odd', ...tab, count: 3 as never },
        { id: 'devices.empty', ...tab, choices: '' },
      ],
    },
  };
  const nav = resolveNav([devices], [], user);
  assertEquals(nav.panels.map((panel) => [panel.id, panel.count, panel.choices]), [['devices.found', 'devices-found', '/found-choices']]);
  assertEquals(nav.warnings, ['devices.odd: count is not text', 'devices.empty: choices is not text']);
});

Deno.test('ui-nav: a panel says whose fragment gives it, never an overlay, and keeps its description', () => {
  const assistant: NamedLayer = {
    source: 'assistant',
    layer: { panels: [{ id: 'assistant.model', slot: 'settings.views', label: 'Language model', description: 'Who answers the chat', route: '/settings/language-model' }] },
  };
  const shell: NamedLayer = { source: 'ui', layer: { panels: [{ id: 'ui.language', slot: 'settings.views', label: 'Language and time', route: '/settings/language' }] } };
  const overlay: NamedLayer = {
    source: '/etc/ui/nav.json',
    layer: { panels: [{ id: 'assistant.model', label: 'Chat model' }, { id: 'site.own', slot: 'settings.views', label: 'Own', route: '/own', source: 'archive' }] },
  };
  const nav = resolveNav([assistant, shell], [overlay], admin);
  assertEquals(nav.panels.map((panel) => [panel.id, panel.label, panel.description, panel.source]), [
    ['assistant.model', 'Chat model', 'Who answers the chat', 'assistant'],
    ['ui.language', 'Language and time', undefined, 'ui'],
    ['site.own', 'Own', undefined, undefined],
  ]);
});

Deno.test('ui-nav: map styles come in order, and one without tiles is left out', () => {
  const shell: NamedLayer = {
    source: 'ui',
    layer: {
      styles: [
        { id: 'ui.map', label: 'Map', order: 10, tiles: [{ url: 'https://tiles.example/{z}/{x}/{y}.png', options: { maxZoom: 19 } }] },
        { id: 'ui.satellite', label: 'Satellite', order: 30, tiles: [{ url: 'https://imagery.example/{z}/{y}/{x}' }] },
      ],
    },
  };
  const charts: NamedLayer = {
    source: 'charts',
    layer: {
      styles: [
        { id: 'charts.sea', label: 'Sea charts', order: 20, tiles: [{ url: '/file/usr/modules/charts/{z}/{x}/{y}.png', options: { minZoom: 8 } }] },
        { id: 'charts.empty', label: 'Nothing', tiles: [] },
        { id: 'charts.odd', label: 'Odd', tiles: [{ url: 'x', options: [] as never }] },
      ],
    },
  };
  const nav = resolveNav([shell, charts], [{ source: '/etc/ui/nav.json', layer: { hide: ['ui.satellite'] } }], user);
  assertEquals(nav.styles.map((style) => style.id), ['ui.map', 'charts.sea']);
  assertEquals(nav.warnings, ['charts.empty: tiles is not a list of { url, options }', 'charts.odd: tiles is not a list of { url, options }']);
});

Deno.test('ui-nav: a map layer is tiles or a route, its settings a schema, and an overlay may turn it on', () => {
  const shell: NamedLayer = {
    source: 'ui',
    layer: { layers: [{ id: 'ui.marks', label: 'Marks', order: 10, tiles: [{ url: 'https://marks.example/{z}/{x}/{y}.png' }] }] },
  };
  const buses: NamedLayer = {
    source: 'buses',
    layer: {
      layers: [
        {
          id: 'buses.vehicles',
          label: 'Buses',
          icon: 'bus',
          route: '/map-layers/buses/vehicles',
          params: { type: 'object', properties: { lines: { type: 'array', items: { type: 'string' } } } },
        },
        { id: 'buses.both', label: 'Both', route: '/x', tiles: [{ url: 'https://x.example/{z}/{x}/{y}.png' }] },
        { id: 'buses.neither', label: 'Neither' },
        { id: 'buses.query', label: 'Query', route: '/map-layers/buses/x?y=1' },
        { id: 'buses.params', label: 'Params', route: '/map-layers/buses/p', params: { type: 'array' } as never },
      ],
    },
  };
  const nav = resolveNav([shell, buses], [{ source: '/home/anna/.ui/nav.json', layer: { layers: [{ id: 'buses.vehicles', on: true }] } }], user);
  assertEquals(nav.layers.map((layer) => [layer.id, layer.on]), [['ui.marks', undefined], ['buses.vehicles', true]]);
  assertEquals(nav.layers[1].params?.properties.lines, { type: 'array', items: { type: 'string' } });
  assertEquals(nav.warnings, [
    'buses.both: a layer has tiles or a route, one of them',
    'buses.neither: a layer has tiles or a route, one of them',
    'buses.query: route is a path, without a query',
    'buses.params: params is a JSON Schema of an object',
  ]);
});

Deno.test('ui-nav: entries kept to the EiN app are given to everyone, and a page outside the app leaves them out', () => {
  const app: NamedLayer = {
    source: 'ui',
    layer: {
      sections,
      sidebar: [
        { id: 'ui.home', section: 'main', label: 'Home', icon: 'home', to: '/', order: 10 },
        { id: 'ui.app', section: 'main', label: 'App', icon: 'device-mobile', to: '/app', order: 20, app: true },
      ],
      topbar: [
        { id: 'ui.phone', title: 'Phone', icon: 'device-mobile', order: 10 },
        { id: 'ui.phone.backup', parent: 'ui.phone', title: 'Backup', icon: 'cloud-upload', action: { navigate: '/app' }, app: true },
        { id: 'ui.create', title: 'Create', icon: 'plus', order: 20 },
        { id: 'ui.create.album', parent: 'ui.create', title: 'Album', icon: 'photo', action: { dialog: '/albums/new' } },
        { id: 'ui.create.photo', parent: 'ui.create', title: 'Photo', icon: 'camera', action: { navigate: '/app' }, app: true },
      ],
      panels: [
        { id: 'ui.sign-in', slot: 'settings.views', label: 'Sign-in', route: '/settings/sign-in' },
        { id: 'ui.app-settings', slot: 'settings.views', label: 'App', route: '/app', app: true },
      ],
    },
  };
  const nav = resolveNav([app], [], user);
  assertEquals(ids(nav), [['main', ['ui.home', 'ui.app']], ['browse', []]]);
  assertEquals(nav.topbar.map((e) => [e.id, e.menu?.map((row) => row.id)]), [['ui.phone', ['ui.phone.backup']], ['ui.create', ['ui.create.album', 'ui.create.photo']]]);

  const outside = withoutAppEntries(nav);
  assertEquals(ids(outside), [['main', ['ui.home']], ['browse', []]]);
  // The dropdown whose only row was the app's goes with it.
  assertEquals(outside.topbar.map((e) => [e.id, e.menu?.map((row) => row.id)]), [['ui.create', ['ui.create.album']]]);
  assertEquals(outside.panels.map((panel) => panel.id), ['ui.sign-in']);
});
