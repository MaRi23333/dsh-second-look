import type { Context } from '@deepseek-ai/cordis';
import type { ToolDeclaration } from '../review-types.js';
import type { ReviewTier } from '../tier.js';
import type { ExecLike, ToolsSeam } from './index.js';
export interface ToolRegistrationRecord {
    readonly definition: ToolDeclaration;
    readonly moduleName?: string | undefined;
    readonly fiber?: object | undefined;
    readonly scopeKey?: object | undefined;
}
/**
 * Compare the dispatched object to its inherited registration, independently of the agent overlay.
 * When the host exposes per-registration provenance, both tiers verify it strictly. Without it,
 * the strict tier fails closed while the daily tier allows a documented fallback limited to
 * an active preset scope (or an active global loader provider on older hosts).
 */
export declare function nativeExemption(ctx: Context, tools: ToolsSeam, exec: ExecLike, definition: ToolDeclaration | undefined, tier?: ReviewTier): Promise<boolean>;
//# sourceMappingURL=native.d.ts.map