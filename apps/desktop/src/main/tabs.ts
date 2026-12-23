import {randomUUID} from 'node:crypto';

import type {Place} from '@n8n-werk/host';
import type {
  PlaceTabs,
  TerminalTab,
  ToolTab,
} from '@n8n-werk/protocol/host-api/types';

import type {Terminals} from './terminals';

interface Folder {
  name: string;
  path: string;
}

const key = (p: Place) => `${p.projectId}\0${p.worktreeId ?? ''}`;

/**
 * The tabs beside threads, kept per checkout; each belongs to the thread it was opened in, which alone shows it. They
 * live in memory: a shell can't outlast the app, so its tab doesn't either. Every change is pushed with `onChange`.
 */
export class Tabs {
  private readonly places = new Map<string, {place: Place; tabs: ToolTab[]}>();

  constructor(
    private readonly terminals: Terminals,
    private readonly onChange: (tabs: PlaceTabs) => void,
  ) {}

  list(place: Place): ToolTab[] {
    return this.places.get(key(place))?.tabs ?? [];
  }

  /** A new terminal tab for `owner`'s thread, with a shell started in `folder`. */
  openTerminal(
    place: Place,
    folder: Folder,
    owner: string,
    program?: 'codex',
  ): TerminalTab {
    const tabs = this.list(place);
    const same = tabs.filter(
      t =>
        t.kind === 'terminal' &&
        t.owner === owner &&
        t.folder.path === folder.path,
    ).length;

    const tab: TerminalTab = {
      kind: 'terminal',
      id: randomUUID(),
      owner,
      title: program
        ? `Codex · ${folder.name}`
        : same
          ? `${folder.name} ${same + 1}`
          : folder.name,
      program,
      folder,
      terminalId: this.terminals.start(folder.path, program),
      exited: false,
    };

    this.set(place, [...tabs, tab]);

    return tab;
  }

  /** Starts a fresh shell for a terminal tab, in the same folder, replacing its old one. */
  restart(place: Place, id: string): ToolTab {
    const tab = this.find(place, id);
    if (tab.kind !== 'terminal') return tab;
    const next: TerminalTab = {
      ...tab,
      terminalId: this.terminals.start(tab.folder.path, tab.program),
      exited: false,
    };

    this.terminals.close(tab.terminalId);
    this.set(
      place,
      this.list(place).map(t => (t.id === id ? next : t)),
    );

    return next;
  }

  rename(place: Place, id: string, title: string): void {
    this.find(place, id);
    this.set(
      place,
      this.list(place).map(t => (t.id === id ? {...t, title} : t)),
    );
  }

  close(place: Place, id: string): void {
    const tab = this.list(place).find(t => t.id === id);
    if (!tab) return;
    this.dispose(tab);
    this.set(
      place,
      this.list(place).filter(t => t.id !== id),
    );
  }

  /** Gives `from`'s tabs to `to`, e.g. those opened on a new thread's page to the thread its first message started. */
  adopt(place: Place, from: string, to: string): void {
    const tabs = this.list(place);
    if (!tabs.some(t => t.owner === from)) return;
    this.set(
      place,
      tabs.map(t => (t.owner === from ? {...t, owner: to} : t)),
    );
  }

  /** Closes every tab of a checkout, e.g. a worktree that was removed. */
  closePlace(place: Place): void {
    for (const t of this.list(place)) this.dispose(t);
    if (this.places.delete(key(place))) this.onChange({...place, tabs: []});
  }

  /** Closes every tab of a project's checkouts, e.g. a project that was deleted. */
  closeProject(projectId: string): void {
    // closePlace deletes from the map, so iterate a copy
    for (const {place} of Array.from(this.places.values()))
      if (place.projectId === projectId) this.closePlace(place);
  }

  /** Marks the tab whose shell ended by itself. */
  terminalExited(terminalId: string): void {
    for (const {place, tabs} of this.places.values()) {
      if (!tabs.some(t => t.kind === 'terminal' && t.terminalId === terminalId))
        continue;
      this.set(
        place,
        tabs.map(t =>
          t.kind === 'terminal' && t.terminalId === terminalId
            ? {...t, exited: true}
            : t,
        ),
      );

      return;
    }
  }

  private find(place: Place, id: string): ToolTab {
    const tab = this.list(place).find(t => t.id === id);
    if (!tab) throw new Error('Tab not found.');

    return tab;
  }

  private dispose(tab: ToolTab): void {
    if (tab.kind === 'terminal') this.terminals.close(tab.terminalId);
  }

  private set(place: Place, tabs: ToolTab[]): void {
    if (tabs.length) this.places.set(key(place), {place, tabs});
    else this.places.delete(key(place));
    this.onChange({...place, tabs});
  }
}
