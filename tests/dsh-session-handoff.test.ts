import assert from "node:assert/strict";
import test from "node:test";
import { dshHandoffAvailable, registerDshSessionHandoff } from "../src/agent/dsh-session-handoff.ts";
import { makeDshPlugin } from "./dsh-native-harness.ts";
import {
    _resetDshCompactionVerdictForTest, declareDshCompactionActive, disableRuntimePresetCompaction, registerCompactionDisable,
} from "../src/agent/dsh-compaction-disable.ts";

test("会话接管仅保留被动的原生引擎，预设再次注册时不再把它关掉", () => {
    const name = "@deepseek-ai/dsh-compaction-basic";
    const preset = { id: "standard", plugins: [{ group: true, config: [
        { name, config: { thresholdRatio: 0.7 } },
        { name: "@deepseek-ai/dsh-command-compact" },
        { name, disabled: true },
        { name, config: { auto: false } },
    ] }] };
    let transform!: (fiber: unknown, next: () => unknown) => unknown;
    registerCompactionDisable({ on: (_, listener) => { transform = listener; } });
    declareDshCompactionActive(true);
    try {
        const loaded = transform({}, () => preset);
        for (const value of [loaded, disableRuntimePresetCompaction(loaded), disableRuntimePresetCompaction(preset)]) {
            const rows = (value as typeof preset).plugins[0].config;
            assert.deepEqual(rows[0], { name, config: { thresholdRatio: 0.7, auto: false } });
            assert.deepEqual(rows.slice(1).map(r => r.disabled), [true, true, true]);
        }
        assert.deepEqual(preset.plugins[0].config[0].config, { thresholdRatio: 0.7 });
    } finally {
        _resetDshCompactionVerdictForTest();
    }
});

test("同一预设只委托已授权的会话，保留换模型、超限重试、成功和空闲回调", async () => {
    const { ctx, events } = makeDshPlugin();
    const a = { session: { id: "a" } };
    const b = { session: { id: "b" } };
    const calls: string[] = [];
    const retry = { kind: "retry", beforeResend: () => calls.push("resend") };
    const engine = {
        config: { auto: false },
        ctx: {
            on: (_: string, _fn: unknown) => assert.fail("不能注册在原预设上"),
            extend(overrides: object) { return Object.assign(Object.create(this), overrides); },
        },
        _registerAutomaticCompaction() {
            calls.push("capture");
            this.ctx.on("agent/pre-step", ({ modelSelection }: { modelSelection: string }, next: () => unknown) => {
                calls.push(modelSelection);
                return next();
            });
            this.ctx.on("agent/request-finish", () => retry);
            this.ctx.on("session/event", (_: object, event: { type: string }) => calls.push(event.type));
            this.ctx.on("agent/status", () => calls.push("idle"));
        },
    };
    const missing = {};
    ctx.get = name => name === "agentPresets" ? { serviceFor: (agent: object, service: string) =>
        agent !== missing && service === "compaction" ? { [Symbol.for("cordis.original")]: engine } : undefined } : undefined;
    const preStep = (agent: typeof a) => events.get("agent/pre-step")![0]({ agent, modelSelection: "next model" }, () => "enter");
    const finish = (agent: typeof a) => events.get("agent/request-finish")![0]({ agent }, () => "stop");
    assert.equal(dshHandoffAvailable(ctx, missing), false);
    engine.config.auto = true;
    assert.equal(dshHandoffAvailable(ctx, a), false, "已经自行注册的引擎不能二次接管");
    engine.config.auto = false;
    assert.equal(dshHandoffAvailable(ctx, a), true);
    let allowed = "a";
    registerDshSessionHandoff(ctx, async sid => sid === allowed);
    assert.equal(await preStep(a), "enter");
    assert.equal(await preStep(b), "enter");
    assert.equal(finish(b), "stop");
    assert.equal(finish(a), retry);
    retry.beforeResend();
    const event = events.get("session/event")![0] as (session: object, event: object) => void;
    for (const agent of [a, b]) {
        event(agent.session, { type: "assistant/message" });
        events.get("agent/status")![0]({ agent, status: "idle" }, () => undefined);
    }
    event(a.session, { type: "late" });
    assert.equal(finish(a), "stop");
    allowed = "b";
    assert.equal(await preStep(a), "enter");
    assert.equal(finish(a), "stop");
    assert.deepEqual(calls, ["capture", "next model", "resend", "assistant/message", "idle"]);
});
