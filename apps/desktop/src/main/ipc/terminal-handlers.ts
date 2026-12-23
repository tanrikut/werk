import type {Place, TerminalHandlers} from '@n8n-werk/host';
import {hostTerminalCall} from '@n8n-werk/protocol/host-api/capabilities';

import type {Tabs} from '../tabs';
import type {Terminals} from '../terminals';

/**
 * The tabs beside threads, and the shells of their terminal tabs. This computer's are main's own; a cloud machine's are
 * the host's, so with the host in main those calls go to it (`cloud`). With the host in the server process the window
 * sends those straight to the server and they never reach here. `folders` asks the host for a checkout's folders
 * (`AppContext.placeFolders`), asked for rather than read so the host can run in another process.
 */
export function terminalHandlers(
  folders: (place: Place) => Promise<{name: string; path: string}[]>,
  tabs: Tabs,
  terminals: Terminals,
  cloud: () => TerminalHandlers | undefined,
): TerminalHandlers {
  const local: TerminalHandlers = {
    getTabs(place) {
      return tabs.list(place);
    },

    async openTerminalTab(place, owner, index = 0, program) {
      const folder = (await folders(place))[index];
      if (!folder)
        throw new Error("That folder isn't in this workspace anymore.");

      return tabs.openTerminal(place, folder, owner, program);
    },

    restartTab(place, id) {
      return tabs.restart(place, id);
    },

    renameTab(place, id, title) {
      tabs.rename(place, id, title);
    },

    closeTab(place, id) {
      tabs.close(place, id);
    },

    adoptTabs(place, from, to) {
      tabs.adopt(place, from, to);
    },

    terminalSnapshot(id) {
      return terminals.snapshot(id);
    },

    terminalWrite(id, data) {
      terminals.write(id, data);
    },

    terminalResize(id, cols, rows) {
      terminals.resize(id, cols, rows);
    },

    terminalClear(id) {
      terminals.clear(id);
    },
  };

  const routed = {} as Record<string, (...args: unknown[]) => unknown>;

  for (const [name, handler] of Object.entries(local))
    routed[name] = (...args: unknown[]) => {
      if (!hostTerminalCall(name, args))
        return (handler as (...a: unknown[]) => unknown)(...args);
      const host = cloud()?.[name as keyof TerminalHandlers];
      if (!host) throw new Error('Cloud terminals need the host running.');

      return (host as (...a: unknown[]) => unknown)(...args);
    };

  return routed as unknown as TerminalHandlers;
}
