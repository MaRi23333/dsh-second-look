import type { ExecLike } from './index.js';
export interface ExecutionTarget {
    readonly key: string;
    readonly cwd: string | undefined;
    readonly gap?: string;
}
/** Never use the invoking session's local files as evidence for another machine or a terminal of unknown location. */
export declare function executionTarget(exec: ExecLike, root: string | undefined, selectedHost: unknown, terminals: unknown, definition?: Readonly<Pick<import("@deepseek-ai/dsh-llm").ToolSchema, "description" | "parameters">> | undefined): ExecutionTarget;
//# sourceMappingURL=target.d.ts.map