import { BadRequestException, Body, Controller, ForbiddenException, Get, HttpCode, HttpException, Inject, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { SessionManager } from './manager.js';
import { STATE_DIR } from './api.controller.js';
import { trustedMcpVia } from './mcp-via.js';
import { QuestionAskRefused } from './manager.js';
import {
  TASKS_CROSS_CHAT_ADD, TaskError, addTask, listTasks, removeTask, updateTask,
  type TaskActor, type TaskMutation, type UpdateInput,
} from './tasks.js';
import { taskUsage } from './tasks-usage.js';

type Caller = { callerProjectId?: unknown; callerSessionId?: unknown; delegate?: unknown; from?: unknown };
type Target = { projectId?: unknown; sessionId?: unknown };

/**
 * /api/tasks: a conversation's task list (docs/task-list-contract.md). Who may
 * write follows the state store's writerFor: no marker is the operator (the
 * panel); the conversation's own agent (signed or not) and a delegate (on its
 * orchestrator's list) write; any other conversation, the Bot and the HTTP
 * /mcp endpoint read only.
 */
@Controller('api/tasks')
export class TasksController {
  constructor(
    @Inject(SessionManager) private manager: SessionManager,
    @Inject(STATE_DIR) private state: string,
  ) {}

  private fail(e: unknown): never {
    if (e instanceof HttpException) throw e;
    if (e instanceof TaskError) {
      throw new HttpException({ error: e.code, message: e.message, ...(e.task ? { task: e.task } : {}) }, e.status);
    }
    throw new BadRequestException({ error: 'invalid', message: (e as Error).message });
  }
  private call<T>(fn: () => T): T {
    try { return fn(); } catch (e) { return this.fail(e); }
  }

  private target(q: Target): { pid: string; sid: string } {
    if (typeof q?.projectId !== 'string' || !q.projectId || typeof q?.sessionId !== 'string' || !q.sessionId)
      throw new BadRequestException({ error: 'invalid', message: 'projectId and sessionId are required' });
    if (!this.manager.listProjects().projects.some((p) => p.id === q.projectId)) throw new BadRequestException({ error: 'invalid', message: 'Project not found' });
    if (!this.manager.listConversations(q.projectId).some((c) => c.sessionId === q.sessionId)) throw new BadRequestException({ error: 'invalid', message: 'Conversation not found' });
    return { pid: q.projectId, sid: q.sessionId };
  }

  private titleOf(pid: string, sid: string): string {
    try { return this.manager.listConversations(pid).find((c) => c.sessionId === sid)?.title || 'another conversation'; } catch { return 'another conversation'; }
  }
  private isBot(pid: string): boolean {
    try { return (this.manager.listProjects().projects.find((p) => p.id === pid) as { bot?: boolean } | undefined)?.bot === true; } catch { return false; }
  }

  /** Who is writing to the list of (pid, sid). Throws 403 tasks_read_only. */
  private writer(req: Request | undefined, body: Caller, pid: string, sid: string, adding: boolean): TaskActor {
    const readOnly = (why: string): never => { throw new ForbiddenException({ error: 'tasks_read_only', message: why }); };
    if (req && trustedMcpVia(req)) return readOnly('The external MCP endpoint can read task lists but not change them.');
    if (body.delegate != null) {
      const d = body.delegate as { of?: unknown; id?: unknown };
      const of = typeof d?.of === 'string' ? d.of : '';
      const slash = of.indexOf('/');
      const opid = slash > 0 ? of.slice(0, slash) : '';
      const osid = slash > 0 ? of.slice(slash + 1) : typeof body.from === 'string' ? body.from : '';
      const id = typeof d?.id === 'string' ? d.id : '';
      if (!opid || !osid || !id) throw new BadRequestException({ error: 'invalid', message: 'A delegate caller needs its orchestrator (of: <projectId>/<sessionId>) and its id' });
      if (opid !== pid || osid !== sid) return readOnly('A delegate changes only its orchestrator\'s task list.');
      return { kind: 'delegate', label: `delegate ${id}`.slice(0, 80) };
    }
    if (body.callerProjectId !== undefined || body.callerSessionId !== undefined) {
      const cp = body.callerProjectId, cs = body.callerSessionId;
      if (typeof cp !== 'string' || !cp || typeof cs !== 'string' || !cs) throw new BadRequestException({ error: 'invalid', message: 'Both caller project and conversation are required' });
      if (cp === pid && cs === sid) return { kind: 'agent', label: 'the agent' };
      if (adding && TASKS_CROSS_CHAT_ADD) return this.isBot(cp) ? { kind: 'bot', label: 'the Bot' } : { kind: 'conversation', label: this.titleOf(cp, cs).slice(0, 80) };
      return readOnly('You can read another conversation\'s task list but not change it. Message that conversation instead.');
    }
    return { kind: 'owner', label: 'you' };
  }

  private publish(pid: string, sid: string, m: TaskMutation): void {
    try { this.manager.broadcastTransient('tasks_changed', { projectId: pid, sessionId: sid, action: m.action, task: m.task, counts: m.counts }); } catch { /* live events are best effort */ }
    if (m.line) {
      try { this.manager.taskNotice(pid, sid, `task:${m.task.id}:${m.action}:${Date.now()}`, m.line); } catch { /* a chat line must never fail a write */ }
    }
    if (m.needsFlag) {
      const reason = `Task blocked: ${m.task.title}: ${m.task.blockedReason ?? ''}`.slice(0, 500);
      try { this.manager.flagNeedsMe(pid, sid, { reason, action: 'unblock' }); }
      catch (e) { if (!(e instanceof QuestionAskRefused)) console.warn('[tasks] could not raise the needs-you flag', e); }
    }
  }

  /** Is the list used? Turns, turns with task activity, nudges, per conversation
   *  (operator measurement; reads the events.jsonl tail and the task tables). */
  @Get('usage') usage(@Query() q: { sinceHours?: string }) {
    return this.call(() => {
      const hours = q?.sinceHours === undefined ? 24 : Number(q.sinceHours);
      if (!Number.isFinite(hours) || hours <= 0) throw new TaskError('invalid', 'sinceHours must be a positive number');
      const convs = this.manager.listProjects().projects.flatMap((p) => {
        try { return this.manager.listConversations(p.id).map((c) => ({ projectId: p.id, sessionId: c.sessionId, title: c.title })); } catch { return []; }
      });
      return taskUsage(this.state, convs, hours);
    });
  }

  @Get() list(@Query() q: Target) {
    return this.call(() => {
      const { pid, sid } = this.target(q);
      return listTasks(this.state, pid, sid);
    });
  }

  @Post('add') @HttpCode(200) add(@Body() body: Target & Caller & { title?: unknown; details?: unknown; status?: unknown; assignee?: unknown }, @Req() req?: Request) {
    return this.call(() => {
      const { pid, sid } = this.target(body ?? {});
      const actor = this.writer(req, body, pid, sid, true);
      const m = addTask(this.state, pid, sid, body, actor);
      this.publish(pid, sid, m);
      return { task: m.task };
    });
  }

  @Post('update') @HttpCode(200) update(@Body() body: Target & Caller & Record<string, unknown>, @Req() req?: Request) {
    return this.call(() => {
      const { pid, sid } = this.target(body ?? {});
      const actor = this.writer(req, body, pid, sid, false);
      const m = updateTask(this.state, pid, sid, body as UpdateInput, actor);
      this.publish(pid, sid, m);
      return { task: m.task };
    });
  }

  @Post('remove') @HttpCode(200) remove(@Body() body: Target & Caller & { id?: unknown; reason?: unknown }, @Req() req?: Request) {
    return this.call(() => {
      const { pid, sid } = this.target(body ?? {});
      const actor = this.writer(req, body, pid, sid, false);
      const m = removeTask(this.state, pid, sid, body.id, actor, body.reason);
      this.publish(pid, sid, m);
      return { ok: true };
    });
  }
}
