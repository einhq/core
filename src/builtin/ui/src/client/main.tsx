/**
 * The shell's entry, which `index.html` loads: the stylesheets, the runtime module bundles read
 * (`lend.ts`, before any of them can load), the page's router over `routes.tsx`, and the service
 * worker that lets it open without a connection.
 */
import '@mantine/core/styles.css';
import '@mantine/dropzone/styles.css';
import '@mantine/dates/styles.css';
import '@xterm/xterm/css/xterm.css';
import './lend.ts';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter, RouterProvider } from 'react-router-dom';
import { crossfadePages } from './lib/page-crossfade.ts';
import { routes } from './routes.tsx';
import { caughtError } from './signals/caught-error.ts';
import { modulePatcher, registerShellRouting } from './signals/module-ui.ts';
import { watchNav } from './signals/nav-watch.ts';
import { registerServiceWorker, watchReconnect } from './signals/offline.ts';
import { takeHandoverAgain } from './signals/session-handover.ts';
import { holdShellClient } from './signals/shell-hold.ts';
import { watchUiUpdates } from './signals/ui-update.ts';

// Before the router, which may read who is signed in to find a module's page: the socket is of the
// session the cookie names as it opens.
holdShellClient(takeHandoverAgain());

const router = createBrowserRouter(routes, {
  // A path none of the shell's routes match may be a module's: its routes are added
  // under the root then, from the manifest ui-build writes (signals/module-ui.ts).
  patchRoutesOnNavigation: modulePatcher(),
});

crossfadePages(router);

// The dialog, the drawer and the full-screen surface render routes from the same table, and hand
// the page what leaves them.
registerShellRouting(routes, router);

// A page left open across an update of EiN or of a module reloads to run what EiN now serves.
watchUiUpdates();

// A sidebar or top bar changed in its file is drawn as the file says now.
watchNav();

// The Web UI opens without a connection, and a page that showed what this device saved offers to
// reload once EiN answers again.
registerServiceWorker();
watchReconnect();

addEventListener('DOMContentLoaded', () => {
  createRoot(document.getElementById('app')!, {
    onCaughtError: (error: unknown, info: { componentStack?: string }) => {
      console.error(error, info.componentStack);
      caughtError.value = { error, componentStack: info.componentStack ?? '' };
    },
  }).render(<RouterProvider router={router} />);
});
