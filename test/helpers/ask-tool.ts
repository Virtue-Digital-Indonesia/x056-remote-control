/**
 * Test stand-in for the model calling the x056 `ask_user` tool during its
 * turn. Fixtures used to put an `<<<ASK>>>` block in the reply and let the
 * gateway parse it; that text fallback was removed on 2026-11-25, so a scripted
 * reply's block is turned into the tool call the model would make instead.
 */
type Asker = {
  askQuestions(pid: string, sid: string, q: { question: string; options: string[] }[], replace: boolean): unknown;
  listProjects(): { projects: { id: string; conversations?: { sessionId: string }[] }[] };
};

export function askBlocks(text: string | undefined): { question: string; options: string[] }[] {
  const out: { question: string; options: string[] }[] = [];
  if (typeof text !== 'string') return out;
  for (const block of text.matchAll(/<<<ASK\s*([\s\S]*?)>>>/g)) {
    let current: { question: string; options: string[] } | undefined;
    for (const line of block[1].split('\n')) {
      const q = /^\s*question:[ \t]*(.+)/i.exec(line);
      const o = /^\s*options:[ \t]*(.*)/i.exec(line);
      if (q) { current = { question: q[1].trim(), options: [] }; out.push(current); }
      else if (o && current) current.options = o[1].split('|').map((s) => s.trim()).filter(Boolean);
    }
  }
  return out;
}

/** Call ask_user for the reply's ASK block(s), as the model would mid-turn. Refusals (a Bot turn the owner did not start) are swallowed like a tool error. */
export function askFromText(manager: unknown, sid: string, text: string | undefined, pid?: string): void {
  const qs = askBlocks(text);
  if (!qs.length) return;
  const m = manager as Asker;
  const project = pid ?? m.listProjects().projects.find((p) => p.conversations?.some((c) => c.sessionId === sid))?.id ?? sid;
  try { m.askQuestions(project, sid, qs, false); } catch { /* the tool answered with an error */ }
}

/** For fixtures whose turns come from a fake CLI or a hand-resolved promise:
 *  a finished turn whose result carries an ASK block calls ask_user, while its
 *  run is still registered (session_done is emitted before the run is dropped). */
export function askOnDone(manager: unknown): void {
  (manager as { subscribe(fn: (e: { kind: string; data: Record<string, unknown> }) => void): unknown }).subscribe((e) => {
    if (e.kind !== 'session_done' || e.data.status !== 'completed') return;
    const sid = typeof e.data.sessionId === 'string' ? e.data.sessionId : '';
    if (sid) askFromText(manager, sid, typeof e.data.resultText === 'string' ? e.data.resultText : undefined, typeof e.data.projectId === 'string' ? e.data.projectId : undefined);
  });
}
