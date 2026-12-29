// 流式回答经过代理要晚多少：假模型每隔固定时间吐一块，量每块到客户端晚了几毫秒。
// 会话很短，量的是转发本身，不掺会话处理的时间。
import { FakeModel, Proxy, dshClient, plainClient, type Format } from "./host.ts";
import { emit } from "./job.ts";
import { Story } from "./synth.ts";
import { render } from "./wire.ts";

export interface StreamParams { replies: number; chunks: number; gapMs: number }
const { replies, chunks, gapMs } = JSON.parse(process.argv[2]!) as StreamParams;

const model = new FakeModel();
await model.listen();
const proxy = new Proxy(model);
await proxy.start();

const story = new Story(20260102);
const lanes = [
    { lane: "dsh", format: "anthropic", client: await dshClient(proxy, model, "bench-stream-dsh") },
    { lane: "proxy", format: "openai", client: plainClient(proxy, model, "bench-stream-proxy") },
] satisfies Array<{ lane: string; format: Format; client: unknown }>;
for (const { lane, format, client } of lanes) {
    const params = { lane, format, chunks, gapMs };
    const chat = new Story(20260103);
    const first: number[] = [];
    const each: number[] = [];
    let intact = 0;
    // 头两次不算：连接和编译都是冷的
    for (let i = -2; i < replies; i++) {
        chat.turn();
        const said = Array.from({ length: chunks }, () => story.text(6));
        model.plan = [{ chunks: said, gapMs }];
        model.sentAt.length = 0;
        const got = await client.send(format, render(format, chat.items, client.tools));
        if (i < 0) continue;
        if (got.text === said.join("")) intact++;
        // 代理可能把几块并成一块，按到手的字数找每一块是什么时候到的
        let sent = 0;
        said.forEach((text, k) => {
            sent += text.length;
            const late = got.arrivals.find((a) => a.length >= sent)!.at - model.sentAt[k]!;
            if (k === 0) first.push(late);
            else each.push(late);
        });
    }
    emit("stream.first", params, { samples: first });
    emit("stream.chunk", params, { samples: each });
    emit("stream.text", params, { value: (100 * intact) / replies, n: replies });
}
await proxy.stop();
process.exit(0);
