import type { PluginContext } from "./dsh-native.js";

type Handler = (first: unknown, second?: unknown) => unknown;
type Hooks = Record<string, Handler>;
type Engine = {
    config: { auto: boolean };
    ctx: { extend: (overrides: { on: (event: string, handler: Handler) => void }) => object };
    _registerAutomaticCompaction: () => void;
};
const original = Symbol.for("cordis.original");
type Presets = { serviceFor?: (agent: object, name: string) => (Engine & { [original]?: Engine }) | undefined };
const captured = new WeakMap<Engine, Hooks>();
const active = new WeakMap<object, Hooks>();

// DSH 0.4.0-rc.2 的引擎属于预设隔离域。同一预设的会话共用引擎，不能改它的
// auto 或把监听器挂到原 ctx。只在派生上下文收集宿主自己的四个回调，保留换模型、
// 溢出重试和 beforeResend 策略。若宿主未暴露这套接口，不能承诺按会话接管。
function hooksFor(ctx: PluginContext, agent: object): Hooks | undefined {
    const presets = ctx.get?.("agentPresets") as Presets | undefined;
    const service = presets?.serviceFor?.(agent, "compaction");
    // Cordis 的服务代理会把 ctx 换成调用方，必须在引擎本身的注入范围里计量和写摘要。
    const engine = service?.[original] ?? service;
    if (engine?.config?.auto !== false || !engine._registerAutomaticCompaction || !engine.ctx?.extend) return;
    const existing = captured.get(engine);
    if (existing) return existing;
    const hooks: Hooks = {};
    const scope = engine.ctx.extend({ on(event, handler) { hooks[event] = handler; } });
    engine._registerAutomaticCompaction.call(Object.create(engine, { ctx: { value: scope } }));
    if (!hooks["agent/pre-step"] || !hooks["agent/request-finish"] || !hooks["agent/status"] || !hooks["session/event"]) return;
    captured.set(engine, hooks);
    return hooks;
}

export function dshHandoffAvailable(ctx: PluginContext, agent: object): boolean {
    return hooksFor(ctx, agent) !== undefined;
}

export function dshOwnsStep(ctx: PluginContext, sid: string): boolean {
    const session = ctx.agents.get?.(sid)?.session;
    return !!session && active.has(session);
}

export function registerDshSessionHandoff(ctx: PluginContext, canHandoff: (sid: string) => boolean | Promise<boolean>): void {
    // 同一步的请求结束和重试沿用 pre-step 的决定。宿主在运行中不允许切换。
    ctx.on?.("agent/pre-step", async (payload: unknown, next: () => unknown) => {
        const { agent } = payload as { agent: { session: { id: string } } };
        const { session } = agent;
        active.delete(session);
        if (!await canHandoff(session.id)) return next();
        const hooks = hooksFor(ctx, agent);
        if (!hooks) return next();
        active.set(session, hooks);
        return hooks["agent/pre-step"](payload, next);
    });
    ctx.on?.("agent/request-finish", (payload: unknown, next: () => unknown) => {
        const { agent } = payload as { agent: { session: object } };
        const hooks = active.get(agent.session);
        return hooks ? hooks["agent/request-finish"](payload, next) : next();
    });
    ctx.on?.("session/event", (session: object, event: object) => {
        active.get(session)?.["session/event"](session, event);
    });
    ctx.on?.("agent/status", (payload: { agent?: unknown; status?: unknown }) => {
        if (payload.status !== "idle") return;
        const { session } = payload.agent as { session: object };
        active.get(session)?.["agent/status"](payload);
        active.delete(session);
    });
}
