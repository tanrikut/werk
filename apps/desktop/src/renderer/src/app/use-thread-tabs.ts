import type {Placement} from '@n8n-werk/protocol/host-api/types';
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';

import {
  type Artifacts,
  type CommandCall,
  isArtifactTabId,
  isCommandTabId,
  isFileTabId,
  useArtifactTabs,
  useCommandTabs,
  useFileTabs,
} from '@/features/artifacts';
import {agentAsk, browsingNow} from '@/features/browser/agent-ask';
import {isBrowserTabId, useBrowserTabs} from '@/features/browser/browser-tabs';
import {usePlaceTabs} from '@/features/tabs';
import {commandInput, commandState, type Item} from '@/features/transcript';
import {terminals} from '@/lib/host';
import {useKeptByKey} from '@/lib/kept-tabs';
import {telemetry} from '@/lib/telemetry';

const isString = (v: unknown): v is string => typeof v === 'string';

/**
 * The tabs in the order they were opened: `kept` as last seen, then any new ones. A file picked in the file tree takes
 * the place of the file tab it replaced, so it stays where that tab was. Other tabs missing from `ids` keep their
 * place, since terminals and artifacts arrive a moment after the thread does; closing a tab forgets it.
 */
function arrange(kept: readonly string[], ids: readonly string[]) {
  const now = new Set(ids);
  const fresh = ids.filter(id => !kept.includes(id));
  const placed = kept.flatMap(id => {
    if (now.has(id) || !isFileTabId(id)) return [id];
    const at = fresh.findIndex(isFileTabId);

    return at === -1 ? [] : fresh.splice(at, 1);
  });

  return [...placed, ...fresh];
}

interface Options {
  threadId: string | null;
  /** What the file tree, file tabs and terminals are kept by: the thread, or the project on a new thread's page. */
  explorerKey: string | null;
  /** The checkout its terminals open in: this computer's, or the project's cloud machine. */
  place: {
    projectId: string;
    worktreeId: string | null;
    placement?: Placement;
  } | null;
  /** Whether the checkout is the thread's for sure: before the workspace lists the thread it's taken for Local. */
  placeKnown: boolean;
  projectId: string | null;
  worktreeId: string | null;
  artifacts: Artifacts;
  items: Item[];
  running: boolean;
  /** Brings a tab to the front, or the thread's page with null. */
  setActiveTabId(id: string | null): void;
}

/**
 * The tabs over the thread: its artifacts, project files, commands' output and browser pages, and the tool tabs
 * (terminals) it opened in its checkout. Which one is in front lives with the rest of the view, and which pane each
 * is in with the panes.
 */
export function useThreadTabs({
  threadId,
  explorerKey,
  place,
  placeKnown,
  projectId,
  worktreeId,
  artifacts,
  items,
  running,
  setActiveTabId,
}: Options) {
  const artifactTabs = useArtifactTabs(threadId, artifacts);
  // Project files the user opened, from the transcript, the file tree or the palette.
  const fileTabs = useFileTabs(explorerKey);
  const openFileTab = fileTabs.open;
  // Commands' output the user opened full size from the transcript.
  const commandTabs = useCommandTabs(threadId);
  // The tool tab last in front, which Ctrl+` returns to.
  const lastToolTab = useRef<string | null>(null);
  // The checkout's tabs are kept by the host for every thread there; this thread shows the ones it opened.
  const placement = place?.placement ?? 'local';
  const {tabs: placeTabs, loaded: placeLoaded} = usePlaceTabs(
    projectId,
    worktreeId,
    placement,
  );

  // Undefined where no terminal can open: this computer, seen from the web app.
  const shells = terminals(placement);
  const toolTabs = useMemo(
    () => placeTabs.filter(t => t.owner === explorerKey),
    [placeTabs, explorerKey],
  );

  // What each open command tab shows: its call as the transcript has it now, live while it runs.
  const commandCalls = useMemo(() => {
    const calls = new Map<string, CommandCall>();
    if (commandTabs.tabs.length === 0) return calls;
    const wanted = new Set(commandTabs.tabs.map(t => t.callId));

    for (const item of items) {
      if (item.kind !== 'tool' || !wanted.has(item.id)) continue;
      const input = commandInput(item.input);

      if (input) {
        const {output, streamed, status, job} = commandState(item);
        calls.set(item.id, {
          ...input,
          output,
          ...(streamed !== undefined && {streamed}),
          status,
          ...(job?.state === 'running' && {jobId: job.id}),
        });
      }
    }

    return calls;
  }, [commandTabs.tabs, items]);

  // A file or folder the file tree was asked to show, for the tree it was asked in; a folder shown open, with `open`.
  const [reveal, setReveal] = useState<{
    key: string | null;
    path: string;
    open?: boolean;
    n: number;
  } | null>(null);

  /** Shows a project path ("folder-name/rest") in the file tree; with `open`, a folder with its contents listed. */
  const revealPath = useCallback(
    (path: string, open?: boolean) =>
      setReveal(prev => ({
        key: explorerKey,
        path,
        ...(open && {open}),
        n: (prev?.n ?? 0) + 1,
      })),
    [explorerKey],
  );

  /** Opens a project file ("folder-name/rest") in its tab and shows it in the file tree; returns the tab's id. */
  const openProjectFile = useCallback(
    (path: string): string => {
      revealPath(path);

      return openFileTab(path);
    },
    [revealPath, openFileTab],
  );

  // Built-in browser tabs, opened by the user or when the agent opens a page. The agent's pages don't take the
  // front: the chat stays put and its peek shows what the agent is doing, opening the tab when the user clicks it.
  // The browser tab the agent last acted in, which the chat's peek opens.
  const [agentBrowserId, setAgentBrowserId] = useState<string | null>(null);
  // A page is a view of its own over the window, so a press in it never reaches the tab it's drawn in: it comes to
  // the front here instead, and its pane takes the focus as the keyboard goes to the page.
  const browserTabs = useBrowserTabs(
    threadId,
    setAgentBrowserId,
    setActiveTabId,
  );

  // What the agent needs from the user, shown beside a browser page so they can act without leaving it.
  const browserAsk = useMemo(() => agentAsk(items, running), [items, running]);

  // While the agent works in the browser and the chat is in front, a peek over the chat opens its page.
  const browsing = browsingNow(items, running);
  const peekTab = browsing
    ? (browserTabs.tabs.find(t => t.id === agentBrowserId) ??
      browserTabs.tabs.at(-1))
    : undefined;

  // The page whose peek the user closed: it stays a tab, just not over the chat, until the agent stops browsing or
  // moves to another page.
  const [peekClosedId, setPeekClosedId] = useState<string | null>(null);
  if (!browsing && peekClosedId !== null) setPeekClosedId(null);
  const peekBrowser =
    peekTab && peekTab.id !== peekClosedId ? peekTab : undefined;

  const closePeek = useCallback(() => {
    if (peekTab) setPeekClosedId(peekTab.id);
  }, [peekTab]);

  // The order the tab strip lists them in: as they were opened, kept per thread like the tabs themselves.
  const [orderBy, setOrderBy] = useKeptByKey('rokura.tabOrder', isString);
  const ids = [
    ...artifactTabs.tabs,
    ...fileTabs.tabs,
    ...commandTabs.tabs,
    ...browserTabs.tabs,
    ...toolTabs,
  ].map(t => t.id);

  const idsKey = ids.join('\n');
  const arranged = useMemo(
    () => arrange(explorerKey ? (orderBy.get(explorerKey) ?? []) : [], ids),
    // ids is read through its key, so a new array of the same tabs doesn't re-arrange.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [orderBy, explorerKey, idsKey],
  );

  const order = useMemo(() => {
    const now = new Set(idsKey.split('\n'));

    return arranged.filter(id => now.has(id));
  }, [arranged, idsKey]);

  useEffect(() => {
    if (!explorerKey) return;
    setOrderBy(prev =>
      (prev.get(explorerKey) ?? []).join('\n') === arranged.join('\n')
        ? prev
        : new Map(prev).set(explorerKey, arranged),
    );
  }, [explorerKey, arranged, setOrderBy]);

  /** Drops a closed tab from the kept order, so opening it again puts it at the end. */
  const forget = (id: string) => {
    if (!explorerKey) return;
    setOrderBy(prev => {
      const kept = prev.get(explorerKey);

      return kept?.includes(id)
        ? new Map(prev).set(
            explorerKey,
            kept.filter(k => k !== id),
          )
        : prev;
    });
  };

  const hasArtifactTab = artifactTabs.has;
  const browserLoaded = browserTabs.loaded;

  /**
   * Whether a tab that isn't open won't be again, rather than being on its way: every tab of its kind is here and it
   * isn't one of them. A terminal ended with the app, the agent closed its page. Until the checkout's terminals and
   * the browser's pages have been listed a missing one may still come, as may a terminal another thread is handing
   * over (`adopt`) and an artifact's tab waiting for its artifact. Nor is a terminal missing from a checkout that
   * may not be the thread's: the list read before the workspace placed the thread is Local's.
   */
  const gone = useCallback(
    (id: string) => {
      if (isFileTabId(id) || isCommandTabId(id)) return true;
      if (isArtifactTabId(id)) return !hasArtifactTab(id);
      if (isBrowserTabId(id)) return browserLoaded;

      return placeKnown && placeLoaded && !placeTabs.some(t => t.id === id);
    },
    [hasArtifactTab, browserLoaded, placeKnown, placeLoaded, placeTabs],
  );

  /** Whether a tab of the current thread is still open; another thread's tabs are checked once it's shown. */
  const tabOpen = (tab: string) =>
    browserTabs.tabs.some(t => t.id === tab) ||
    artifactTabs.tabs.some(t => t.id === tab) ||
    fileTabs.tabs.some(t => t.id === tab) ||
    commandTabs.tabs.some(t => t.id === tab) ||
    toolTabs.some(t => t.id === tab);

  // With one identity: the right panel's memoized contents are made with handlers that depend on it.
  const selectTab = useCallback(
    (id: string | null) => {
      if (id) lastToolTab.current = id;
      setActiveTabId(id);
    },
    [setActiveTabId],
  );

  /** Opens a terminal in a tab, in front; resolves to the tab's id, or nothing when none could open. */
  const openTerminalTab = async (
    folderIndex?: number,
    program?: 'codex',
  ): Promise<string | undefined> => {
    if (!place || !shells || !explorerKey) return undefined;

    try {
      const {id} = await shells.openTerminalTab(
        place,
        explorerKey,
        folderIndex,
        program,
      );

      selectTab(id);

      telemetry.track('terminal_opened', {
        kind: place.placement === 'cloud' ? 'cloud' : 'local',
        source: 'user',
      });

      return id;
    } catch (err) {
      console.error(err);

      return undefined;
    }
  };

  /** The terminal last in front, or the first one, or a new one when the checkout has none. */
  const showTerminal = () => {
    const terminals = toolTabs.filter(t => t.kind === 'terminal');
    const tab =
      terminals.find(t => t.id === lastToolTab.current) ?? terminals[0];

    if (tab) selectTab(tab.id);
    else void openTerminalTab();
  };

  /** Closes a tab. What takes its place in front is its pane's to say. */
  const closeTab = (id: string) => {
    forget(id);

    if (isBrowserTabId(id)) browserTabs.close(id);
    else if (isArtifactTabId(id)) artifactTabs.close(id);
    else if (isFileTabId(id)) fileTabs.close(id);
    else if (isCommandTabId(id)) commandTabs.close(id);
    else if (place && shells)
      void shells
        .closeTab(place, id)
        .catch((err: unknown) => console.error(err));
  };

  /** Hands what was open under one key (a new thread's page) to another (the thread it started): files and terminals. */
  const adopt = (from: string, to: string) => {
    fileTabs.adopt(from, to);
    setOrderBy(prev => {
      const moving = prev.get(from);
      if (!moving?.length) return prev;
      const next = new Map(prev);
      next.delete(from);
      const kept = prev.get(to) ?? [];

      return next.set(to, [
        ...moving.filter(id => !kept.includes(id)),
        ...kept,
      ]);
    });

    if (place && shells)
      void shells
        .adoptTabs(place, from, to)
        .catch((err: unknown) => console.error(err));
  };

  return {
    adopt,
    artifactTabs,
    fileTabs,
    commandTabs,
    browserTabs,
    toolTabs,
    commandCalls,
    browserAsk,
    peekBrowser,
    closePeek,
    reveal,
    revealPath,
    openProjectFile,
    tabOpen,
    gone,
    selectTab,
    openTerminalTab,
    showTerminal,
    closeTab,
    /** Every open tab's id, in the order the tab strip lists them. */
    order,
    /** A tab by what it shows, e.g. the one in front. */
    tabOf: (id: string | null) => ({
      tool: toolTabs.find(t => t.id === id),
      artifact: artifactTabs.tabs.find(t => t.id === id),
      file: fileTabs.tabs.find(t => t.id === id),
      command: commandTabs.tabs.find(t => t.id === id),
      browser: browserTabs.tabs.find(t => t.id === id),
    }),
  };
}

export type ThreadTabs = ReturnType<typeof useThreadTabs>;
