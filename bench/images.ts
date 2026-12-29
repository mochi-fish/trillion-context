// 大图发给模型前要缩小重编码。每张图只该编一次，以后每轮都用存着的结果。
import v8 from "node:v8";
import vm from "node:vm";
import { Jimp } from "jimp";
import { applyImageRescalePass, clearRescaleEncodeCache } from "../src/image-rescale.ts";
import { emit } from "./job.ts";
import { seeded } from "./synth.ts";

export interface ImagesParams { width: number; height: number; count: number }
const { count, ...params } = JSON.parse(process.argv[2]!) as ImagesParams;

v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc") as () => void;

const image = new Jimp(params);
const rnd = seeded(20260105);
for (let i = 0; i < image.bitmap.data.length; i += 4) image.bitmap.data.writeUInt32BE(Math.floor(rnd() * 0x1000000) * 256 + 255, i);
const context = { session: { state: { messageRefs: { byRaw: {} } } }, sessionId: "bench", maxDim: params.width / 1.5, toolArmed: false, log: () => {} } as unknown as Parameters<typeof applyImageRescalePass>[1];

type Message = Parameters<typeof applyImageRescalePass>[0][number];
async function picture(i: number): Promise<Message> {
    image.bitmap.data[0] = i;
    return { id: `image-${i}`, role: "user", contentType: "text", imageBase64: (await image.getBuffer("image/png")).toString("base64"), imageMediaType: "image/png" };
}
async function rescale(message: Message): Promise<number> {
    const t = performance.now();
    const [out] = await applyImageRescalePass([message], context);
    const ms = performance.now() - t;
    if (!out || out.imageBase64 === message.imageBase64) throw new Error("图片没有被缩小");
    return ms;
}
async function memoryMb(): Promise<number> {
    // 图片编解码用的外部内存，回收一次常常不够，多给几轮
    for (let i = 0; i < 3; i++) {
        gc();
        await new Promise((r) => setImmediate(r));
    }
    const { heapUsed, external } = process.memoryUsage();
    return (heapUsed + external) / 2 ** 20;
}

await rescale(await picture(255)); // 编码器先加载好
clearRescaleEncodeCache();
const first: number[] = [];
const again: number[] = [];
for (let i = 0; i < count; i++) {
    const message = await picture(i);
    first.push(await rescale(message));
    again.push(await rescale(message));
}
const kept = await memoryMb();
clearRescaleEncodeCache();
emit("image.first", params, { samples: first });
emit("image.again", params, { samples: again });
emit("image.memory", { ...params, count }, { value: kept - (await memoryMb()), n: 1 });
process.exit(0);
