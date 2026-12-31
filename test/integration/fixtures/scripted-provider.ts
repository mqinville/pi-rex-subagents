/**
 * A local OpenAI-compatible endpoint that plays both models of the director
 * test, so real pi processes run without credentials, cost or randomness.
 *
 * - Model `parent`: a user message containing `STEP:<id>` is answered with the
 *   tool calls registered for that step. Everything else gets a short reply.
 * - Model `worker`: runs the bash command of the first worker whose marker is
 *   in its prompt, then ends with the structured report.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface ToolCall {
  name: string;
  args: Record<string, unknown>;
}

export interface WorkerScript {
  /** Text that identifies the task in the worker's prompt, such as its title. */
  marker: string;
  taskId: string;
  command: string;
  paths: string[];
  /** Used once a user message contains `marker`. */
  correction?: { marker: string; command: string };
  /** Reject the request after the command with this message, so the run fails. A corrected run succeeds. */
  fail?: string;
  /** Call ask_question with this instead of running `command`. The report then claims success. A corrected run doesn't ask. */
  ask?: string;
  /** The final response, given the command's output, instead of the usual report. */
  reply?: (output: string) => string;
}

/** The `usage` object of a chat completion. */
export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details?: { cached_tokens: number; cache_write_tokens: number };
}

export interface RecordedRequest {
  model: string;
  /** Names of the tools declared to the model. */
  tools: string[];
  messages: any[];
}

interface Reply {
  text?: string;
  /** Answer with a non-retryable HTTP error. Not a scripting problem, so not in `errors`. */
  failure?: string;
  calls?: Array<ToolCall & { id: string }>;
}

export const callId = (step: string, index: number) => `call_${step}_${index}`;

export function textOf(message: any): string {
  if (typeof message?.content === "string") return message.content;
  return (message?.content ?? []).map((part: any) => part.text ?? "").join("\n");
}

export class ScriptedProvider {
  readonly requests: RecordedRequest[] = [];
  readonly workers: WorkerScript[] = [];
  /** Requests that the scripts could not answer. Tests assert there are none. */
  readonly errors: string[] = [];
  /** Step ID → tools declared to the parent model when it took the step. */
  readonly stepTools = new Map<string, string[]>();
  private readonly steps = new Map<string, ToolCall[]>();
  private readonly reactions: Array<{ id: string; marker: string; calls: ToolCall[] }> = [];
  /** Reported for every worker reply. */
  workerUsage: Usage = { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 };
  private server: Server | undefined;

  addStep(id: string, calls: ToolCall[]): void {
    this.steps.set(id, calls);
  }

  /** Answer the first parent request whose latest message contains `marker` with `calls`, recorded as step `id`. */
  addReaction(id: string, marker: string, calls: ToolCall[]): void {
    this.reactions.push({ id, marker, calls });
  }

  /** Start listening and return the base URL for models.json. */
  async start(): Promise<string> {
    const server = createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        try {
          const parsed = JSON.parse(body);
          const request: RecordedRequest = {
            model: parsed.model,
            tools: (parsed.tools ?? []).map((tool: any) => tool.function?.name),
            messages: parsed.messages,
          };
          this.requests.push(request);
          const reply = request.model === "parent" ? this.parentReply(request) : this.workerReply(request);
          if (reply.failure) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: reply.failure } }));
            return;
          }
          const usage = request.model === "worker" ? this.workerUsage : undefined;
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(sse(request.model, reply, usage));
        } catch (error) {
          this.errors.push(error instanceof Error ? error.message : String(error));
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: this.errors.at(-1) } }));
        }
      });
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = undefined;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private parentReply(request: RecordedRequest): Reply {
    // A worker result can land next to the prompt, so look at every user message.
    for (const message of request.messages) {
      if (message.role !== "user") continue;
      for (const [, id] of textOf(message).matchAll(/STEP:(\w+)/g)) {
        const calls = this.steps.get(id);
        if (!calls || this.stepTools.has(id)) continue;
        this.stepTools.set(id, request.tools);
        return { calls: calls.map((call, i) => ({ ...call, id: callId(id, i) })) };
      }
    }
    const latest = textOf(request.messages.at(-1));
    const reaction = this.reactions.find((r) => !this.stepTools.has(r.id) && latest.includes(r.marker));
    if (reaction) {
      this.stepTools.set(reaction.id, request.tools);
      return { calls: reaction.calls.map((call, i) => ({ ...call, id: callId(reaction.id, i) })) };
    }
    return { text: "Noted." };
  }

  private workerReply({ messages }: RecordedRequest): Reply {
    const userText = messages.filter((m) => m.role === "user").map(textOf).join("\n");
    const worker = this.workers.find((w) => userText.includes(w.marker));
    if (!worker) throw new Error(`No worker script matches: ${userText.slice(0, 300)}`);

    const { correction } = worker;
    const corrected = !!correction && userText.includes(correction.marker);
    const command = corrected ? correction.command : worker.command;
    const lastUser = messages.findLastIndex((m) => m.role === "user");
    const output = messages.slice(lastUser + 1).find((m) => m.role === "tool");
    if (!output && worker.ask && !corrected) {
      return { calls: [{ id: `call_w${messages.length}`, name: "ask_question", args: { question: worker.ask } }] };
    }
    if (!output) return { calls: [{ id: `call_w${messages.length}`, name: "bash", args: { command } }] };

    if (worker.fail && !corrected) return { failure: worker.fail };

    if (worker.reply) return { text: worker.reply(textOf(output)) };

    const report = {
      taskId: worker.taskId,
      summary: `Finished ${worker.marker}`,
      paths: worker.paths,
      checks: [`bash: ${textOf(output).trim()}`.slice(0, 500)],
      blockers: [],
    };
    return { text: "Done.\n\n```json\n" + JSON.stringify(report, null, 2) + "\n```" };
  }
}

function sse(
  model: string,
  reply: Reply,
  usage: Usage = { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
): string {
  const chunk = (fields: object) =>
    `data: ${JSON.stringify({ id: "chatcmpl-scripted", object: "chat.completion.chunk", created: 0, model, ...fields })}\n\n`;
  const choice = (delta: object, finish_reason: string | null = null) =>
    chunk({ choices: [{ index: 0, delta, finish_reason }] });
  const calls = reply.calls?.map((call, index) => ({
    index,
    id: call.id,
    type: "function",
    function: { name: call.name, arguments: JSON.stringify(call.args) },
  }));
  return [
    choice({ role: "assistant", content: reply.text ?? null }),
    ...(calls ? [choice({ tool_calls: calls })] : []),
    choice({}, calls ? "tool_calls" : "stop"),
    chunk({ choices: [], usage }),
    "data: [DONE]\n\n",
  ].join("");
}
