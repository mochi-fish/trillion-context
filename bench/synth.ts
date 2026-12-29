// 造假会话。全部由固定种子生成，没有真人名、真聊天。
import { createHash } from "node:crypto";

/** 固定种子的随机数（mulberry32）。 */
export function seeded(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const HAN = "天地山水风云雨雪花草树木鸟鱼虫石火光声色明暗远近高低长短快慢早晚春夏秋冬东西南北上下左右前后里外开关来去走跑坐站看听说写读想记忘做用给拿放找等买送吃喝睡醒笑哭唱画玩学教修洗切煮烤种养喂抱推拉提扔接打碰摸擦扫铺盖穿脱戴挂贴剪缝折叠卷绑拆装填挖埋搬运";
const SYL = ["ba", "ko", "ri", "ten", "mu", "sel", "dor", "pix", "lan", "vek", "ost", "qui", "zor", "fen", "hap", "jin"];

/** 约三千个词，按长尾分布取用：真聊天里少数词天天说、多数词很少说，检索和分词都吃这个形状。 */
function vocabulary(rnd: () => number): string[] {
    const words = new Set<string>();
    while (words.size < 2200) words.add(HAN[Math.floor(rnd() * HAN.length)]! + HAN[Math.floor(rnd() * HAN.length)]!);
    while (words.size < 3000) words.add(Array.from({ length: 2 + Math.floor(rnd() * 2) }, () => SYL[Math.floor(rnd() * SYL.length)]).join(""));
    return [...words];
}

/** 埋在会话里、只说过一次的事，用来查「折叠以后还找不找得到」：answer 是东西收在哪，问的时候不会提到。 */
export interface Needle { thing: string; question: string; answer: string }

/** 与线路格式无关的一条消息。mark 是这条消息独有的记号，用来在发出去的请求里认它。 */
export type Item =
    | { kind: "user"; mark: string; text: string; image?: string }
    | { kind: "say"; mark: string; text: string }
    | { kind: "call"; id: string; name: string; args: unknown; think?: string; mark: string; text: string; result: string };

export class Story {
    readonly items: Item[] = [];
    readonly needles: Needle[] = [];
    private readonly rnd: () => number;
    private readonly words: string[];
    private n = 0;

    constructor(seed: number) {
        this.rnd = seeded(seed);
        this.words = vocabulary(this.rnd);
        this.items.push(this.ask());
    }

    text(chars: number): string {
        let out = "";
        while (out.length < chars) {
            // 立方压低下标：前面的词被取到得多
            const word = this.words[Math.floor(this.rnd() ** 3 * this.words.length)]!;
            out += word;
            const r = this.rnd();
            if (r < 0.08) out += "。\n";
            else if (r < 0.25) out += "，";
            else if (/[a-z]$/.test(word)) out += " ";
        }
        return out.trimEnd();
    }

    private ask(image?: string): Item {
        const k = String(++this.n).padStart(6, "0");
        return { kind: "user", mark: `[u${k}]`, text: `[u${k}] ${this.text(130)}`, ...(image ? { image } : {}) };
    }

    /** 一次来回：助手想一想、调一次工具、答一句，用户再说下一句。线上是 4 条消息，平均每条约 0.9 KB；
     *  会话总是停在用户的话上，和真请求一样。 */
    turn(image?: string): void {
        const k = String(this.n).padStart(6, "0");
        this.items.push(
            { kind: "call", id: `call_${k}`, name: "run", args: { cmd: this.text(80).replaceAll("\n", "") }, think: this.text(160), mark: `[t${k}]`, text: `[t${k}] ${this.text(60)}`, result: `[t${k}] ${this.text(800)}` },
            { kind: "say", mark: `[a${k}]`, text: `[a${k}] ${this.text(130)}` },
            this.ask(image),
        );
    }

    /** 把一件只说过一次的事埋进用户最近说的那句话里。 */
    plant(): void {
        const i = this.needles.length;
        const pick = (): string => HAN[Math.floor(this.rnd() * HAN.length)]!;
        const thing = `${pick()}${pick()}${pick()}盒`;
        const answer = `${pick()}${pick()}${pick()}柜第${i + 1}格`;
        const item = this.items.findLast((x) => x.kind === "user")!;
        item.text += ` 对了，${thing}收在${answer}。`;
        this.needles.push({ thing, question: `${thing}收在哪里`, answer });
    }
}

/** 压不动的假图片：服务端只看大小和字节，不解码。 */
export function fakeImage(seed: number, chars: number): string {
    let out = "";
    for (let i = 0; out.length < chars; i++) out += createHash("sha512").update(`${seed}:${i}`).digest("base64").replace(/=/g, "");
    return out.slice(0, chars);
}
