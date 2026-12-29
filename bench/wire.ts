// 把假会话写成两种线路格式，再从发给模型的请求里把消息认回来。
import type { Format, ToolDef } from "./host.ts";
import { MODEL } from "./host.ts";
import type { Item } from "./synth.ts";

const SYSTEM = "你在一段很长的假会话里，只用来测速。";
const HOST_TOOL: ToolDef = { name: "run", description: "跑一条命令", parameters: { type: "object", properties: { cmd: { type: "string" } } } };

export function render(format: Format, items: readonly Item[], pluginTools: readonly ToolDef[]): string {
    const tools = [HOST_TOOL, ...pluginTools];
    if (format === "anthropic") {
        const messages = items.flatMap((x): unknown[] => {
            if (x.kind === "user") return [{ role: "user", content: [...(x.image ? [{ type: "image", source: { type: "base64", media_type: "image/webp", data: x.image } }] : []), { type: "text", text: x.text }] }];
            if (x.kind === "say") return [{ role: "assistant", content: [{ type: "text", text: x.text }] }];
            const think = x.think ? [{ type: "thinking", thinking: x.think, signature: `sig-${x.id}` }] : [];
            const text = x.text ? [{ type: "text", text: x.text }] : [];
            return [{ role: "assistant", content: [...think, ...text, { type: "tool_use", id: x.id, name: x.name, input: x.args }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: x.id, content: [{ type: "text", text: x.result }] }] }];
        });
        return JSON.stringify({ model: MODEL, max_tokens: 4096, stream: true, system: SYSTEM, tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters })), messages });
    }
    const messages = items.flatMap((x): unknown[] => {
        if (x.kind === "user") return [{ role: "user", content: x.image ? [{ type: "image_url", image_url: { url: `data:image/webp;base64,${x.image}` } }, { type: "text", text: x.text }] : x.text }];
        if (x.kind === "say") return [{ role: "assistant", content: x.text }];
        return [{ role: "assistant", content: x.text || null, tool_calls: [{ id: x.id, type: "function", function: { name: x.name, arguments: JSON.stringify(x.args) } }] }, { role: "tool", tool_call_id: x.id, content: x.result }];
    });
    return JSON.stringify({ model: MODEL, stream: true, tools: tools.map((t) => ({ type: "function", function: t })), messages: [{ role: "system", content: SYSTEM }, ...messages] });
}
